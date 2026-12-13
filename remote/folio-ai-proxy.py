#!/usr/bin/env python3
"""Small OpenAI-compatible proxy for Folio's book agent.

The browser talks to this process through a private HTTPS gateway. The
upstream credential stays in this process's environment. The browser supplies
a separate client token (FOLIO_AI_TOKEN), never the upstream key.

Only the standard library is used so this stays comfortable on a small VM.
"""

from __future__ import annotations

import hmac
import http.client
import json
import os
import re
import sys
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

HOST = os.environ.get("FOLIO_AI_BIND", "127.0.0.1")
PORT = int(os.environ.get("FOLIO_AI_PORT", "8787"))
UPSTREAM_URL = os.environ.get("UPSTREAM_URL", "").strip()
MODELS_URL = os.environ.get("UPSTREAM_MODELS_URL", "").strip() or (
    UPSTREAM_URL[:-len("/chat/completions")] + "/models"
    if UPSTREAM_URL.endswith("/chat/completions") else UPSTREAM_URL
)
UPSTREAM_KEY = os.environ.get("UPSTREAM_API_KEY", "").strip()
SESSION_HEADER = os.environ.get("UPSTREAM_SESSION_HEADER", "").strip()
CLIENT_TOKEN = os.environ.get("FOLIO_AI_TOKEN", "").strip()
DEFAULT_ORIGINS = (
    "https://hritikbtw.github.io,"
    "http://localhost:8080,http://127.0.0.1:8080"
)
ALLOWED_ORIGINS = {
    x.strip()
    for x in os.environ.get("FOLIO_AI_ORIGINS", DEFAULT_ORIGINS).split(",")
    if x.strip()
}
MAX_BODY = int(os.environ.get("FOLIO_AI_MAX_BODY", str(4 * 1024 * 1024)))
UPSTREAM_TIMEOUT = int(os.environ.get("FOLIO_AI_UPSTREAM_TIMEOUT", "180"))
SESSION_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
HEADER_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")


def allowed_origin(origin: str | None) -> bool:
    if not origin:
        return False
    if origin in ALLOWED_ORIGINS:
        return True
    # Local development can come from any loopback port.
    return origin.startswith("http://localhost:") or origin.startswith("http://127.0.0.1:")


def sanitize(value: str) -> str:
    if UPSTREAM_KEY:
        value = value.replace(UPSTREAM_KEY, "[redacted]")
    if CLIENT_TOKEN:
        value = value.replace(CLIENT_TOKEN, "[redacted]")
    return value[:4000]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "FolioAI/1"
    sys_version = ""

    def log_message(self, fmt, *args):
        # Keep journal noise low; log failures/status only.
        if args and str(args[1]).startswith(("4", "5")):
            super().log_message(fmt, *args)

    def _cors(self, origin: str | None) -> None:
        if allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin or "")
            self.send_header("Vary", "Origin")

    def _json(self, status: int, payload: dict) -> None:
        data = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self._cors(self.headers.get("Origin"))
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors(self.headers.get("Origin"))
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "authorization, content-type, x-session-id",
        )
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            self._json(
                200,
                {"ok": True},
            )
            return
        if path != "/v1/models":
            self._json(404, {"error": {"message": "not found"}})
            return
        origin = self.headers.get("Origin")
        if origin and not allowed_origin(origin):
            self._json(403, {"error": {"message": "Origin is not allowed."}})
            return
        if not self._authorized():
            self._json(401, {"error": {"message": "Invalid or missing API token."}})
            return
        if not UPSTREAM_URL or not MODELS_URL:
            self._json(503, {"error": {"message": "Upstream URL is not configured."}})
            return
        if not UPSTREAM_KEY:
            self._json(503, {"error": {"message": "Upstream credential is not configured."}})
            return
        upstream = urlparse(MODELS_URL)
        if upstream.scheme != "https":
            self._json(500, {"error": {"message": "Upstream must be HTTPS."}})
            return
        conn = http.client.HTTPSConnection(
            upstream.hostname, upstream.port or 443, timeout=UPSTREAM_TIMEOUT
        )
        try:
            conn.request(
                "GET",
                upstream.path or "/",
                headers={
                    "Authorization": f"Bearer {UPSTREAM_KEY}",
                    "Accept": "application/json",
                    "User-Agent": "folio-ai-proxy/1",
                },
            )
            resp = conn.getresponse()
            payload = resp.read()
            self.send_response(resp.status)
            self._cors(origin)
            self.send_header("Content-Type", resp.getheader("Content-Type", "application/json"))
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
        except Exception as exc:
            self._json(502, {"error": {"message": f"Models request failed: {sanitize(str(exc))}"}})
        finally:
            conn.close()

    def _authorized(self) -> bool:
        if not CLIENT_TOKEN:
            return False
        header = self.headers.get("Authorization", "")
        prefix = "Bearer "
        if not header.startswith(prefix):
            return False
        return hmac.compare_digest(header[len(prefix):].strip(), CLIENT_TOKEN)

    def _reject_post(self, status: int, payload: dict) -> None:
        # This response is sent before the request body is consumed. Keep-alive
        # would make the unread JSON body look like the next request line and
        # BaseHTTPRequestHandler would write it to the journal. Close instead.
        self.close_connection = True
        self._json(status, payload)

    def do_POST(self):
        if urlparse(self.path).path != "/v1/chat/completions":
            self._reject_post(404, {"error": {"message": "not found"}})
            return
        if not UPSTREAM_URL:
            self._reject_post(503, {"error": {"message": "Upstream URL is not configured."}})
            return
        if not UPSTREAM_KEY:
            self._reject_post(503, {"error": {"message": "Upstream credential is not configured."}})
            return
        origin = self.headers.get("Origin")
        if origin and not allowed_origin(origin):
            self._reject_post(403, {"error": {"message": "Origin is not allowed."}})
            return
        if not self._authorized():
            self._reject_post(401, {"error": {"message": "Invalid or missing API token."}})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self._reject_post(413 if length > MAX_BODY else 400, {
                "error": {"message": "Invalid request body size."}
            })
            return

        raw = self.rfile.read(length)
        try:
            body = json.loads(raw)
        except Exception:
            self._json(400, {"error": {"message": "Request body must be JSON."}})
            return
        if not isinstance(body, dict):
            self._json(400, {"error": {"message": "Request body must be an object."}})
            return

        session = self.headers.get("X-Session-Id", "").strip()
        if not SESSION_RE.match(session):
            session = str(uuid.uuid4())

        upstream = urlparse(UPSTREAM_URL)
        if upstream.scheme != "https":
            self._json(500, {"error": {"message": "Upstream must be HTTPS."}})
            return

        upstream_headers = {
            "Authorization": f"Bearer {UPSTREAM_KEY}",
            "Content-Type": "application/json",
            "Accept": self.headers.get("Accept", "text/event-stream"),
            "User-Agent": "folio-ai-proxy/1",
        }
        if SESSION_HEADER and HEADER_RE.match(SESSION_HEADER):
            upstream_headers[SESSION_HEADER] = session
        data = json.dumps(body, separators=(",", ":")).encode()
        conn = http.client.HTTPSConnection(
            upstream.hostname, upstream.port or 443, timeout=UPSTREAM_TIMEOUT
        )
        try:
            conn.request("POST", upstream.path or "/", data, upstream_headers)
            resp = conn.getresponse()
            content_type = resp.getheader("Content-Type", "application/json")
            status = resp.status

            if status >= 400:
                error_body = resp.read()
                text = sanitize(error_body.decode("utf-8", "replace"))
                self.send_response(status)
                self._cors(origin)
                self.send_header("Content-Type", "application/json")
                payload = json.dumps(
                    {"error": {"message": f"Upstream error: {text}"}},
                    separators=(",", ":"),
                ).encode()
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(payload)
                return

            # JSON responses can be buffered; SSE must be relayed immediately.
            if "text/event-stream" not in content_type.lower():
                payload = resp.read()
                self.send_response(status)
                self._cors(origin)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(payload)
                return

            self.send_response(status)
            self._cors(origin)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Transfer-Encoding", "chunked")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            while True:
                chunk = resp.read(8192)
                if not chunk:
                    break
                self.wfile.write(f"{len(chunk):X}\r\n".encode())
                self.wfile.write(chunk)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            message = sanitize(str(exc)) or "Upstream request failed."
            if not self.wfile.closed:
                try:
                    self._json(502, {"error": {"message": f"Upstream request failed: {message}"}})
                except Exception:
                    pass
        finally:
            conn.close()


def main() -> int:
    if not UPSTREAM_URL:
        print("warning: UPSTREAM_URL is not set", file=sys.stderr)
    if not UPSTREAM_KEY:
        print("warning: UPSTREAM_API_KEY is not set", file=sys.stderr)
    if not CLIENT_TOKEN:
        print("warning: FOLIO_AI_TOKEN is not set; all chat requests will 401", file=sys.stderr)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"folio-ai proxy listening on {HOST}:{PORT}", file=sys.stderr)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
