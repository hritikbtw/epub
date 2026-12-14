// PDFium WASM worker (module worker). One document at a time: 'open'
// closes any previous document. All messages are processed through a
// FIFO promise chain so wasm calls for a single document never
// interleave; the client (pdfium-client.js) also serializes, this is
// belt-and-braces on the worker side.
//
// Dest coordinates (worker -> client): {page, top, left} in
// UNROTATED PDF user-space basis -- top = points from the top of
// the unrotated page (unrotatedPageH - y), left = points from the
// left edge (unrotated x), either null when the dest carries no
// such component (Fit, FitH-top-only, XYZ null axes, ...). The
// stack transforms by page rotation as it does for char boxes.
//
// Worker protocol (internal; client is pdfium-client.js):
//   request : {id, type, ...}  type in open|warm|close|dims|render|text|links|annotations
//   result  : {id, type:'result', result} (+ bitmap for render, transferred)
//   error   : {id, type:'error', error:{message, code?, password?,
//          code:'render-too-large'|'password'}}
// Render flags: this fork redefines the stock values -- its
// FPDF_RENDER_ANNOT is 0x01 (stock PDFium: FPDF_ANNOT=0x40,
// FPDF_LCD_TEXT=0x01) and it adds FPDF_REVERSE_BYTE_ORDER=0x10
// (buffer emitted as RGBA instead of BGRA). We keep native BGRA
// and swizzle manually, so flags = 0x01 only. Verified against
// the embedpdf engine's own render path (PageRenderReader).
//
// NOTE on this @embedpdf/pdfium 2.15.1 fork: several stock PDFium
// signatures differ from upstream and from the generated glue .d.ts
// arg names. Verified empirically in-browser against ai2027/feynman/
// yang/smoke (see notes at each call site):
// - FPDFBookmark_GetDest(doc, bookmark), FPDFBookmark_GetNextSibling
//   (doc, bookmark) and FPDFLink_GetDest(doc, link) are DOC-FIRST
//   (stock takes the handle first / a page out-param). Calling
//   GetNextSibling with the bookmark alone silently returns 0 --
//   top-level TOC siblings vanish (found round 3).
// - FPDFDest_GetDestPageIndex(doc, dest) is likewise doc-first.
// - FPDFDest_GetLocationInPage(dest, hasLeft*, hasTop*, hasZoom*,
//   left*, top*, zoom*) is the fork's null-aware XYZ form.
// - FPDFDest_GetView(dest, count*, params*) -> view code
//   (1=XYZ 2=Fit 3=FitH 4=FitV 5=FitR 6=FitB 7=FitBH 8=FitBV).
// - FPDF_GetPageSizeByIndexF(doc, index, sizePtr) takes ONE out struct
//   (stock takes separate width/height pointers; the glue wrapper
//   itself asserts the 3-arg form), and -- like GetPageWidthF --
//   returns DISPLAY (rotation-applied) dims, not stock unrotated.
// - FPDFText_GetLooseCharBox(tp, i, rectPtr) takes a single FS_RECTF
//   out-struct. The stock 6-arg FPDFText_GetCharBox writes garbage
//   floats in this build (verified), so the loose box is used for
//   char x0/y0/x1/y1. FS_RECTF order is {left, top, right, bottom}.
// - FPDFLink_GetURL(link, index, buffer, buflen) is 4-arg. It returns
//   empty for annotation links; FPDFAction_GetURIPath is a stub
//   (returns 0) and FPDFLink_LoadWebLinks/Enumerate never surface
//   detected links in this build (count always 0, Enumerate traps on
//   an empty list). URI payloads are therefore unreachable here:
//   checked exports in vendor/pdfium/index.browser.js,
//   functions.d.ts and index.d.ts -- EPDFAction_* exists ONLY as
//   CreateGoTo/CreateGoToNamed/CreateLaunch/CreateRemoteGoToByName/
//   CreateRemoteGoToDest/CreateURI (creation, no getters), and
//   EPDFAnnot_GetActionModel / EPDFAction_GetNodeURI (the model API
//   embedpdf's engine uses) occur 0 times in all three files.
//   Consequence: URI link annots yield rect (+dest when present)
//   but no url string. Link dest extraction above works.
// - Sharp clips: FPDF_RenderPageBitmapWithMatrix with a clip-sized
//   bitmap works ONLY for rotation 0 (6ms vs 591ms full render at
//   zoom2 on yang, 99.7% channels identical, AA-edge diffs only);
//   for /Rotate 90/180 pages it renders BLANK in this fork
//   (verified). Region mode therefore gates on rotation==0 and
//   falls back to the fullW/fullH crop protocol (bit-exact vs a
//   base render) for rotated pages or a blank matrix result.
import { init } from '../vendor/pdfium/index.browser.js'

const RENDER_FLAGS = 0x01 // fork FPDF_RENDER_ANNOT (see header note)
const BITMAP_BGRA = 4 // FPDFBitmap format enum: BGRA
const ANNOT_LINK = 2 // FPDF_ANNOT_LINK

const DEST_VIEW_XYZ = 1
const DEST_VIEW_FITH = 3
const DEST_VIEW_FITR = 5
const DEST_VIEW_FITBH = 7

const ANNOT_NAMES = {
  0: 'Unknown', 1: 'Text', 2: 'Link', 3: 'FreeText', 4: 'Line',
  5: 'Square', 6: 'Circle', 7: 'Polygon', 8: 'PolyLine', 9: 'Highlight',
  10: 'Underline', 11: 'Squiggly', 12: 'StrikeOut', 13: 'Stamp',
  14: 'Caret', 15: 'Ink', 16: 'Popup', 17: 'FileAttachment', 18: 'Sound',
  19: 'Widget', 20: 'Screen', 21: 'PrinterMark', 22: 'TrapNet',
  23: 'Watermark', 24: '3D', 25: 'Redact', 26: 'Projection',
  27: 'RichMedia', 28: 'XFAWidget',
}

let M = null // wrapped pdfium module (cwrap'd FPDF_* + .pdfium raw runtime)
let doc = 0
// P0-1 (rev-pdfium-core): FPDF_LoadMemDocument does NOT copy the
// input buffer -- the document keeps pointing into it and parses
// pages lazily. Freeing the malloc'd file buffer at load time
// leaves a dangling document whose later page loads corrupt
// intermittently (repro: text/render page 0 OK, LoadPage then
// fails for pages 1..3). Keep the buffer alive for the whole
// document lifetime; free ONLY after FPDF_CloseDocument (or
// immediately when the load itself failed).
let docFilePtr = 0
let pageCount = 0
const dimsCache = new Map()

async function ensureInit() {
  if (M) return M
  const wasmUrl = new URL('../vendor/pdfium/pdfium.wasm', self.location.href)
  const resp = await fetch(wasmUrl.href)
  if (!resp.ok) throw new Error(`pdfium.wasm fetch failed: ${resp.status} ${wasmUrl.href}`)
  const wasmBinary = await resp.arrayBuffer()
  M = await init({
    wasmBinary,
    locateFile: path => (path.endsWith('.wasm') ? wasmUrl.href : path),
  })
  M.FPDF_InitLibrary()
  if (typeof M.PDFiumExt_Init === 'function') M.PDFiumExt_Init()
  await primeStandardFonts()
  return M
}

// Cold-start font priming (verified in-browser): on a fresh module,
// pages using NON-embedded standard fonts (Helvetica etc.) render
// blank and FPDFText_CountChars returns 0 until some page with an
// EMBEDDED font has been text-loaded once. Embedded-font docs work
// cold; after any embedded-font doc is primed, standard-font docs
// work too (and stay primed across CloseDocument). SetSystemFontInfo
// does not prime it. Prime deterministically at init by loading a
// tiny generated PDF with an embedded TTF, text-loading its page,
// and closing everything. Best-effort: any failure leaves the
// unprimed behavior (embedded-font docs unaffected).
async function primeStandardFonts() {
  try {
    const ttfUrl = new URL(
      '../vendor/foliate-js/vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf',
      self.location.href,
    )
    const resp = await fetch(ttfUrl.href)
    if (!resp.ok) return
    const ttf = new Uint8Array(await resp.arrayBuffer())
    const pdf = buildPrimePdf(ttf)
    const ptr = malloc(pdf.byteLength)
    let primed = 0
    try {
      raw().HEAPU8.set(pdf, ptr)
      primed = M.FPDF_LoadMemDocument(ptr, pdf.byteLength, '')
      if (!primed) return
      try {
        const pg = M.FPDF_LoadPage(primed, 0)
        if (pg) {
          try {
            const tp = M.FPDFText_LoadPage(pg)
            if (tp) {
              try { M.FPDFText_CountChars(tp) } finally { M.FPDFText_ClosePage(tp) }
            }
          } finally {
            M.FPDF_ClosePage(pg)
          }
        }
      } finally {
        M.FPDF_CloseDocument(primed)
      }
    } finally {
      // Freed only after CloseDocument above (see docFilePtr note).
      free(ptr)
    }
  } catch { /* best effort */ }
}

// Minimal 1-page PDF whose page uses embedded LiberationSans, so
// PDFium parses a real FontFile2 stream during priming. Metrics are
// approximate on purpose (priming only; never shown to users).
function buildPrimePdf(ttf) {
  const enc = new TextEncoder()
  const chunks = []
  const offsets = []
  let len = 0
  const push = s => {
    const b = typeof s === 'string' ? enc.encode(s) : s
    chunks.push(b)
    len += b.byteLength
  }
  const content = 'BT /F1 24 Tf 72 720 Td (Hello) Tj ET'
  const widths = Array(95).fill('600').join(' ')
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /TrueType /BaseFont /LiberationSans ' +
      '/Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 ' +
      `/Widths [${widths}] /FontDescriptor 6 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /FontDescriptor /FontName /LiberationSans /Flags 32 ' +
      '/FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 905 ' +
      '/Descent -212 /CapHeight 714 /StemV 80 /FontFile2 7 0 R >>',
    null, // font file stream, assembled below
  ]
  push('%PDF-1.4\n')
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
  objs.forEach((body, i) => {
    offsets.push(len)
    push(`${i + 1} 0 obj\n`)
    if (body !== null) {
      push(body)
    } else {
      push(`<< /Length ${ttf.byteLength} /Length1 ${ttf.byteLength} >>\nstream\n`)
      push(ttf)
      push('\nendstream')
    }
    push('\nendobj\n')
  })
  const xrefAt = len
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`
  push(xref)
  push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`)
  const out = new Uint8Array(len)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out
}

// --- raw memory helpers (always re-read HEAP views: they are replaced
// when wasm memory grows) ---
const raw = () => M.pdfium
const malloc = n => {
  const p = raw().wasmExports.malloc(n)
  if (!p) throw new Error('pdfium malloc failed')
  return p
}
const free = p => { if (p) raw().wasmExports.free(p) }
const i32get = p => raw().getValue(p, 'i32')
const f32get = p => raw().getValue(p, 'float')

// Decode a NUL-terminated UTF-16LE string at ptr, at most maxBytes.
function readUtf16(ptr, maxBytes) {
  const heap = raw().HEAPU8
  const units = Math.floor(maxBytes / 2)
  let end = 0
  while (end < units && (heap[ptr + end * 2] | (heap[ptr + end * 2 + 1] << 8)) !== 0) end++
  let out = ''
  const CHUNK = 4096
  for (let s = 0; s < end; s += CHUNK) {
    const slice = heap.subarray(ptr + s * 2, ptr + Math.min(end, s + CHUNK) * 2)
    // Copy into a byte-aligned buffer for DataView.
    const buf = new Uint8Array(slice).buffer
    const view = new DataView(buf)
    for (let i = 0; i < view.byteLength; i += 2) {
      out += String.fromCharCode(view.getUint16(i, true))
    }
  }
  return out
}

// Two-call UTF-16 getter pattern: probe with a null buffer for the
// needed size, then fetch into a malloc'd buffer. Sizes come back in
// BYTES including the NUL terminator (verified: "AI 2027" -> 16).
// The buffer is ZERO-FILLED first: absent values (e.g. no /Title)
// return a lone NUL or write nothing, and decoding uninitialized
// malloc memory would surface garbage.
// decode(ptr, len) must issue the real call and return the string.
function utf16ViaProbe(probe, fetchInto, fallbackBytes = 8192) {
  let size = fallbackBytes
  try {
    const n = probe()
    if (n > 0 && n < 1024 * 1024) size = Math.max(size, n * 2)
  } catch { /* keep fallback */ }
  const buf = malloc(size)
  try {
    raw().HEAPU8.fill(0, buf, buf + size)
    fetchInto(buf, size)
    return readUtf16(buf, size)
  } finally {
    free(buf)
  }
}

function closeDoc() {
  if (doc && M) {
    try { M.FPDF_CloseDocument(doc) } catch { /* already gone */ }
  }
  doc = 0
  if (docFilePtr) { free(docFilePtr); docFilePtr = 0 }
  pageCount = 0
  dimsCache.clear()
}

// Unrotated page size without loading the page (for dest->top math).
// Fork form: FPDF_GetPageSizeByIndexF(doc, index, sizePtr) with one
// FS_SIZEF {float width, height} out-struct (3 args, verified).
function pageSizeByIndex(index) {
  const buf = malloc(8)
  try {
    const ok = M.FPDF_GetPageSizeByIndexF(doc, index, buf)
    if (ok) return { width: f32get(buf), height: f32get(buf + 4) }
  } catch { /* fall through */ } finally { free(buf) }
  return null
}

// >0 while withLoadedPage holds a page open. Dest resolution
// during links allocation must not LoadPage again (nested load is
// a prime suspect for later intermittent LoadPage failures).
let loadedDepth = 0

function unrotatedPageHeight(index) {
  const cached = dimsCache.get(index)
  if (cached) return cached.pageH
  if (loadedDepth === 0) return dimsOf(index).pageH // safe: no page held
  // Fallback while a page is loaded: by-index size (display dims in
  // this fork) without loading. Exact for rotation 0/180; for a
  // 90/270 dest page reached before any dims fetch it returns the
  // display height -- off by a swap, documented edge case.
  const size = pageSizeByIndex(index)
  return size && size.height > 0 ? size.height : null
}

// Resolve a dest handle to {page, top, left}: page is the
// zero-based index via the fork's doc-first
// FPDFDest_GetDestPageIndex(doc, dest); top/left per the header
// basis note (unrotated user space), null when absent.
function resolveDest(dest) {
  if (!dest) return null
  let page = -1
  try {
    page = M.FPDFDest_GetDestPageIndex(doc, dest)
  } catch { /* keep -1 */ }
  if (page == null || page < 0) return { page: -1, top: null, left: null }
  return { page, ...destLocation(dest, page) }
}

const DEST_VIEW_FITV = 4
const DEST_VIEW_FITBV = 8
const saneCoord = v => (v != null && Number.isFinite(v) && Math.abs(v) <= 1e6 ? v : null)
const round3 = v => Math.round(v * 1000) / 1000

function destLocation(dest, destPage) {
  if (!dest || destPage < 0) return { top: null, left: null }
  let topY = null
  let leftX = null
  // View code + params (fork: count* + float params*).
  const vbuf = malloc(20) // count i32 + 4 f32 params
  try {
    const code = M.FPDFDest_GetView(dest, vbuf, vbuf + 4)
    const count = Math.max(0, Math.min(i32get(vbuf), 4))
    const params = []
    for (let i = 0; i < count; i++) params.push(f32get(vbuf + 4 + i * 4))
    if (code === DEST_VIEW_XYZ) {
      // Fork null-aware XYZ: (dest, hasLeft*, hasTop*, hasZoom*, L*, T*, Z*)
      // at lb+0/+4/+8 (presence) and lb+12/+16/+20 (values).
      const lb = malloc(24)
      try {
        const ok = M.FPDFDest_GetLocationInPage(dest, lb, lb + 4, lb + 8, lb + 12, lb + 16, lb + 20)
        if (ok) {
          if (i32get(lb + 4) !== 0) topY = saneCoord(f32get(lb + 16))
          if (i32get(lb) !== 0) leftX = saneCoord(f32get(lb + 12))
        }
      } finally { free(lb) }
    } else if ((code === DEST_VIEW_FITH || code === DEST_VIEW_FITBH) && count >= 1) {
      topY = saneCoord(params[0])
    } else if ((code === DEST_VIEW_FITV || code === DEST_VIEW_FITBV) && count >= 1) {
      leftX = saneCoord(params[0])
    } else if (code === DEST_VIEW_FITR && count >= 4) {
      leftX = saneCoord(params[0])
      topY = saneCoord(params[3])
    }
  } catch {
    return { top: null, left: null }
  } finally {
    free(vbuf)
  }
  let top = null
  if (topY != null) {
    const pageH = unrotatedPageHeight(destPage)
    if (pageH != null && pageH > 0) top = round3(pageH - topY)
  }
  return { top, left: leftX != null ? round3(leftX) : null }
}

// One retry on a null load: observed once in-browser (feynman
// page 1 LoadPage==0 mid-session, succeeding on later attempts;
// not reproducible on demand). Cheap insurance; a genuinely bad
// page still fails after the retry.
function loadPage(index) {
  let page = M.FPDF_LoadPage(doc, index)
  if (!page) page = M.FPDF_LoadPage(doc, index)
  return page
}

function dimsOf(index) {
  const cached = dimsCache.get(index)
  if (cached) return cached
  const page = loadPage(index)
  if (!page) throw new Error(`FPDF_LoadPage failed for page ${index}`)
  try {
    // Fork quirk (verified on /Rotate 90/180 fixtures):
    // FPDF_GetPageWidthF/HeightF already return DISPLAY dims
    // (rotation-applied), unlike stock PDFium's unrotated sizes.
    // So width/height pass through, and unrotated pageW/pageH are
    // the swapped pair at 90/270.
    let dispW = M.FPDF_GetPageWidthF(page)
    let dispH = M.FPDF_GetPageHeightF(page)
    if (!(dispW > 0 && dispW < 1e6)) dispW = M.FPDF_GetPageWidth(page)
    if (!(dispH > 0 && dispH < 1e6)) dispH = M.FPDF_GetPageHeight(page)
    const rotation = ((M.FPDFPage_GetRotation(page) % 4) + 4) % 4
    const swapped = rotation % 2 === 1
    const dims = {
      pageW: swapped ? dispH : dispW,
      pageH: swapped ? dispW : dispH,
      rotation,
      // Display dims (scale-1 viewport semantics).
      width: dispW,
      height: dispH,
    }
    dimsCache.set(index, dims)
    return dims
  } finally {
    M.FPDF_ClosePage(page)
  }
}

function withLoadedPage(index, fn) {
  const page = loadPage(index)
  if (!page) throw new Error(`FPDF_LoadPage failed for page ${index}`)
  loadedDepth++
  try {
    return fn(page)
  } finally {
    loadedDepth--
    M.FPDF_ClosePage(page)
  }
}

function metaText(tag) {
  return utf16ViaProbe(
    () => M.FPDF_GetMetaText(doc, tag, 0, 0),
    (buf, size) => M.FPDF_GetMetaText(doc, tag, buf, size),
    1024,
  )
}

function bookmarkTitle(bm) {
  return utf16ViaProbe(
    () => M.FPDFBookmark_GetTitle(bm, 0, 0),
    (buf, size) => M.FPDFBookmark_GetTitle(bm, buf, size),
  )
}

function collectOutline() {
  const toc = []
  let budget = 100000
  const walk = (parentBm, depth) => {
    const items = []
    let bm = M.FPDFBookmark_GetFirstChild(doc, parentBm)
    while (bm && budget-- > 0) {
      const label = bookmarkTitle(bm)
      let resolved = null
      try {
        // Fork form is doc-first: FPDFBookmark_GetDest(doc, bookmark).
        // Resolves both direct /Dest and /A /GoTo bookmarks (the
        // latter is how feynman.pdf outlines are stored).
        const dest = M.FPDFBookmark_GetDest(doc, bm)
        if (dest) resolved = resolveDest(dest)
      } catch { /* unresolved bookmark: page -1 below */ }
      if (!resolved) {
        try {
          const action = M.FPDFBookmark_GetAction(bm)
          if (action) {
            const aDest = M.FPDFAction_GetDest(action, doc)
            if (aDest) resolved = resolveDest(aDest)
          }
        } catch { /* keep unresolved */ }
      }
      const page = resolved?.page ?? -1
      const top = resolved && page >= 0 ? resolved.top : null
      const left = resolved && page >= 0 ? (resolved.left ?? null) : null
      const item = { label, href: JSON.stringify({ page, top, left }) }
      const children = depth < 32 ? walk(bm, depth + 1) : []
      if (children.length) item.subitems = children
      items.push(item)
      bm = M.FPDFBookmark_GetNextSibling(doc, bm) // fork: doc-first
    }
    return items
  }
  try {
    return walk(0, 0)
  } catch {
    return toc
  }
}

async function handleOpen(bytes) {
  await ensureInit()
  closeDoc()
  const data = new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer)
  const ptr = malloc(data.byteLength)
  let loaded = 0
  try {
    raw().HEAPU8.set(data, ptr)
    loaded = M.FPDF_LoadMemDocument(ptr, data.byteLength, '')
  } catch (err) {
    free(ptr)
    throw err
  }
  if (!loaded) {
    const errCode = M.FPDF_GetLastError()
    if (errCode === 4) { // FPDF_ERR_PASSWORD
      free(ptr) // B1: never leak the file buffer on this path
      const e = new Error('Password-protected PDF')
      e.code = 'password'
      e.password = true
      throw e
    }
    free(ptr) // load failed: doc owns nothing, free immediately
    throw new Error(`Failed to load PDF (FPDF_GetLastError=${errCode})`)
  }
  doc = loaded
  docFilePtr = ptr // alive until closeDoc() after CloseDocument
  pageCount = M.FPDF_GetPageCount(doc)
  // Metadata is best-effort: a failure here must not fail the open
  // (the document IS loaded; leaving it open in the worker while the
  // client considers the book dead would poison the next open).
  const safeMeta = tag => { try { return metaText(tag) } catch { return '' } }
  const subject = safeMeta('Subject')
  const metadata = {
    title: safeMeta('Title'),
    author: safeMeta('Author'),
    contributor: '',
    description: subject,
    language: '',
    publisher: '',
    subject,
    rights: '',
  }
  const toc = collectOutline()
  return { pageCount, metadata, toc }
}

// Sharp-clip protocols:
// - crop (default): rasterize fit to (fullW x fullH), crop the
//   [offsetX, offsetX+outW) x [offsetY, +outH) window in the copy
//   loop. Bit-exact against a base render at (fullW,fullH).
// - region (opt-in, {x,y,w,h} in full-page output px):
//   RenderPageBitmapWithMatrix into a clip-sized bitmap, matrix =
//   scale(fullW/displayW, fullH/displayH) then translate(-x,-y),
//   clip rect = (0,0,outW,outH). Rotation 0 only; rotated pages
//   and blank results fall back to crop with offset=(x,y).
// fullW/fullH default to outW/outH (plain full-page render).
// Caps: crop mode fullW*fullH, region mode outW*outH (bitmap);
// a region-mode crop fallback re-checks fullW*fullH before alloc.
const RENDER_MAX_PIXELS = 24_000_000
// Single-edge cap for canvas/bitmap allocations: OffscreenCanvas above
// this can fail or return blank instead of throwing (e.g. a 129600px tall
// bitmap for an absurd MediaBox). Callers fit inside the edge cap.
const RENDER_MAX_EDGE = 16_384

function renderTooLarge(w, h) {
  const err = new Error(`render area ${w}x${h} exceeds ${RENDER_MAX_PIXELS} pixels`)
  err.code = 'render-too-large'
  return err
}

function renderEdgeTooLarge(w, h) {
  const err = new RangeError(
    `render edge ${w}x${h} exceeds ${RENDER_MAX_EDGE} pixels`)
  err.code = 'render-too-large'
  err.edge = true
  return err
}

// Copy the [offX,offX+outW) x [offY,offY+outH) window of a BGRA
// premultiplied source buffer into a fresh outW x outH
// ImageBitmap, un-premultiplying to straight RGBA. Outside the
// source stays opaque white (dst prefilled). Returns the bitmap
// plus whether any source pixel differed from fill white
// (blank detection for the region fast path).
function copyCropBitmap(pix, srcW, srcH, offX, offY, outW, outH) {
  const stride = srcW * 4
  const canvas = new OffscreenCanvas(outW, outH)
  const ctx = canvas.getContext('2d')
  const img = ctx.createImageData(outW, outH)
  const dst = img.data
  dst.fill(255)
  const heap = raw().HEAPU8
  let anyNonWhite = false
  for (let y = 0; y < outH; y++) {
    const sy = y + offY
    if (sy < 0 || sy >= srcH) continue
    const rowBase = pix + sy * stride
    let di = y * outW * 4
    for (let x = 0; x < outW; x++, di += 4) {
      const sx = x + offX
      if (sx < 0 || sx >= srcW) continue
      const si = rowBase + sx * 4
      const b = heap[si]
      const g = heap[si + 1]
      const r = heap[si + 2]
      const a = heap[si + 3]
      if (b !== 255 || g !== 255 || r !== 255 || a !== 255) anyNonWhite = true
      if (a === 0 || a === 255) {
        // a==0: leave dst white (premultiplied transparent edge
        // over the white fill) instead of copying black.
        if (a !== 0) {
          dst[di] = r; dst[di + 1] = g; dst[di + 2] = b; dst[di + 3] = a
        }
      } else {
        dst[di] = Math.min(255, Math.round((r * 255) / a))
        dst[di + 1] = Math.min(255, Math.round((g * 255) / a))
        dst[di + 2] = Math.min(255, Math.round((b * 255) / a))
        dst[di + 3] = a
      }
    }
  }
  ctx.putImageData(img, 0, 0)
  return { bitmap: canvas.transferToImageBitmap(), anyNonWhite }
}

// Region fast path (rotation 0 pages only, caller-gated): render
// only the clip into an outW x outH bitmap via WithMatrix.
// Returns null on any failure/blank so the caller falls back to
// the crop protocol. Matrix maps display space (PDFium pre-applies
// the display matrix: flip-Y at rotation 0) to device space:
// scale by (fullW/dispW, fullH/dispH), translate by (-regX,-regY).
// Clip rect is the device bitmap rect. NOTE: probe-verified in
// this fork for rotation 0 (blank for 90/180 -- caller gates).
function tryRegionMatrix(page, outW, outH, fullW, fullH, regX, regY) {
  const dispW = M.FPDF_GetPageWidthF(page)
  const dispH = M.FPDF_GetPageHeightF(page)
  if (!(dispW > 0 && dispH > 0)) return null
  const stride = outW * 4
  const pix = malloc(stride * outH)
  let bmp = 0
  let mat = 0
  let clip = 0
  try {
    bmp = M.FPDFBitmap_CreateEx(outW, outH, BITMAP_BGRA, pix, stride)
    if (!bmp) return null
    M.FPDFBitmap_FillRect(bmp, 0, 0, outW, outH, 0xffffffff)
    mat = malloc(24)
    clip = malloc(16)
    const setF = (ptr, v) => raw().setValue(ptr, v, 'float')
    const sx = fullW / dispW
    const sy = fullH / dispH
    ;[sx, 0, 0, sy, -regX, -regY].forEach((v, i) => setF(mat + i * 4, v))
    ;[0, 0, outW, outH].forEach((v, i) => setF(clip + i * 4, v))
    M.FPDF_RenderPageBitmapWithMatrix(bmp, page, mat, clip, RENDER_FLAGS)
    const { bitmap, anyNonWhite } = copyCropBitmap(pix, outW, outH, 0, 0, outW, outH)
    if (!anyNonWhite) {
      try { bitmap.close() } catch { /* ignore */ }
      return null // blank: caller falls back to crop
    }
    return { bitmap, width: outW, height: outH }
  } catch {
    return null
  } finally {
    if (bmp) M.FPDFBitmap_Destroy(bmp)
    if (mat) free(mat)
    if (clip) free(clip)
    free(pix)
  }
}

function handleRender(index, outW, outH, offsetX, offsetY, fullW, fullH, region) {
  outW = Math.max(1, Math.round(outW) | 0)
  outH = Math.max(1, Math.round(outH) | 0)
  offsetX = Math.round(offsetX) | 0
  offsetY = Math.round(offsetY) | 0
  fullW = fullW > 0 ? Math.round(fullW) | 0 : outW
  fullH = fullH > 0 ? Math.round(fullH) | 0 : outH
  const useRegion = !!region && typeof region === 'object'
  const regX = useRegion ? Math.round(region.x || 0) | 0 : offsetX
  const regY = useRegion ? Math.round(region.y || 0) | 0 : offsetY
  if (outW > RENDER_MAX_EDGE || outH > RENDER_MAX_EDGE) {
    throw renderEdgeTooLarge(outW, outH)
  }
  if (useRegion) {
    if (outW * outH > RENDER_MAX_PIXELS) throw renderTooLarge(outW, outH)
  } else {
    if (fullW > RENDER_MAX_EDGE || fullH > RENDER_MAX_EDGE) {
      throw renderEdgeTooLarge(fullW, fullH)
    }
    if (fullW * fullH > RENDER_MAX_PIXELS) throw renderTooLarge(fullW, fullH)
  }
  if (useRegion) { offsetX = regX; offsetY = regY } // crop fallback window
  return withLoadedPage(index, page => {
    const rotation = ((M.FPDFPage_GetRotation(page) % 4) + 4) % 4
    // Region fast path: rotation-0 pages only (fork blanks rotated
    // pages via WithMatrix). Blank/error -> crop fallback below.
    if (useRegion && rotation === 0) {
      const fast = tryRegionMatrix(page, outW, outH, fullW, fullH, regX, regY)
      if (fast) return fast
    }
    if (fullW > RENDER_MAX_EDGE || fullH > RENDER_MAX_EDGE) {
      throw renderEdgeTooLarge(fullW, fullH)
    }
    if (fullW * fullH > RENDER_MAX_PIXELS) throw renderTooLarge(fullW, fullH)
    // Fork rendering uses an EXTERNALLY malloc'd pixel buffer via
    // CreateEx(w,h,BGRA,pixelPtr,stride), read back from pixelPtr
    // (the embedpdf engine's rasterize() does exactly this). The
    // stock Create()+GetBuffer() path returns a buffer this fork
    // never paints into (verified: all-zero pixels), which was the
    // blank-render bug. Buffer is top-down, stride = outW*4.
    const stride = fullW * 4
    const pix = malloc(stride * fullH)
    let bmp = 0
    try {
      bmp = M.FPDFBitmap_CreateEx(fullW, fullH, BITMAP_BGRA, pix, stride)
      if (!bmp) throw new Error('FPDFBitmap_CreateEx failed')
      // White start, matching the embedpdf engine's rasterize():
      // this fork's renderer does NOT paint a page background
      // (verified: outside-content pixels stay transparent), so
      // without this fill full-page corners are see-through.
      // 0xffffffff is byte-order symmetric for BGRA/RGBA.
      M.FPDFBitmap_FillRect(bmp, 0, 0, fullW, fullH, 0xffffffff)
      // Rendered fit to (fullW,fullH) at (0,0); the crop window is
      // applied in the copy loop below. Passing a negative
      // start_x/start_y to FPDF_RenderPageBitmap renders BLANK in
      // this fork (verified), so offsets never go through the API.
      // The fork applies the page's own /Rotate inside
      // FPDF_RenderPageBitmap (FPDF_GetPageWidthF/HeightF already
      // return display dims, see dimsOf): pass 0 for the extra
      // rotation, or /Rotate 90/180/270 gets applied twice.
      M.FPDF_RenderPageBitmap(bmp, page, 0, 0, fullW, fullH, 0, RENDER_FLAGS)
      const { bitmap } = copyCropBitmap(pix, fullW, fullH, offsetX, offsetY, outW, outH)
      return { bitmap, width: outW, height: outH }
    } finally {
      if (bmp) M.FPDFBitmap_Destroy(bmp)
      free(pix)
    }
  })
}

function handleText(index) {
  return withLoadedPage(index, page => {
    // Raw sizes are DISPLAY dims in this fork (see dimsOf); chars
    // are unrotated user space, so report unrotated pageW/pageH.
    const dispW = M.FPDF_GetPageWidthF(page)
    const dispH = M.FPDF_GetPageHeightF(page)
    const rotation = ((M.FPDFPage_GetRotation(page) % 4) + 4) % 4
    const swapped = rotation % 2 === 1
    const pageW = swapped ? dispH : dispW
    const pageH = swapped ? dispW : dispH
    const rectPtr = malloc(16) // FS_RECTF {left, top, right, bottom}
    let tp = 0
    try {
      tp = M.FPDFText_LoadPage(page)
      if (!tp) throw new Error(`FPDFText_LoadPage failed for page ${index}`)
      const n = M.FPDFText_CountChars(tp)
      const u = new Array(n)
      const box = new Array(n * 4)
      const fs = new Array(n)
      for (let i = 0; i < n; i++) {
        u[i] = M.FPDFText_GetUnicode(tp, i) >>> 0
        // Fork form is a single rect out-struct (see header note):
        // the stock 6-arg tight GetCharBox writes garbage here.
        // Loose-box coords are PDF user space, y up (unrotated):
        // left/top/right/bottom map to x0/y1/x1/y0.
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0
        if (M.FPDFText_GetLooseCharBox(tp, i, rectPtr)) {
          const l = f32get(rectPtr)
          const t = f32get(rectPtr + 4)
          const r = f32get(rectPtr + 8)
          const b = f32get(rectPtr + 12)
          x0 = Math.min(l, r); x1 = Math.max(l, r)
          y0 = Math.min(b, t); y1 = Math.max(b, t)
        }
        box[i * 4] = x0
        box[i * 4 + 1] = y0
        box[i * 4 + 2] = x1
        box[i * 4 + 3] = y1
        fs[i] = M.FPDFText_GetFontSize(tp, i)
      }
      return { u, box, fs, pageW, pageH, rotation }
    } finally {
      free(rectPtr)
      if (tp) M.FPDFText_ClosePage(tp)
    }
  })
}

// FS_RECTF {left, top, right, bottom} -> [x0,y0,x1,y1] normalized,
// PDF user space (y up). Producers emit inverted rects (e.g. Typst
// [llx ury urx lly]), and PDFium maps dict slots literally, so
// normalize per axis instead of trusting slot order beyond L/R.
function readRectFNormalized(ptr) {
  const l = f32get(ptr)
  const t = f32get(ptr + 4)
  const r = f32get(ptr + 8)
  const b = f32get(ptr + 12)
  return [Math.min(l, r), Math.min(t, b), Math.max(l, r), Math.max(t, b)]
}

function annotRect(annot) {
  const buf = malloc(16)
  try {
    return M.FPDFAnnot_GetRect(annot, buf) ? readRectFNormalized(buf) : null
  } finally { free(buf) }
}

const URL_SANE = /^[^\s\x00-\x1f\x7f]+$/

// url/dest for a FPDF_LINK handle (annotation link or web link).
// URL: fork form FPDFLink_GetURL(link, index, buffer, buflen). It
// returns empty for annotation links in this build and
// FPDFAction_GetURIPath is a stub (see header note), so URI annots
// normally come back with dest only / rect only. Dest: fork form
// FPDFLink_GetDest(doc, link) (doc-first), which resolves both
// direct /Dest and /A /GoTo links.
function linkUrlDest(link) {
  let url = ''
  try {
    url = utf16ViaProbe(
      () => M.FPDFLink_GetURL(link, 0, 0, 0),
      (buf, size) => M.FPDFLink_GetURL(link, 0, buf, size),
    )
  } catch { /* no URL on this handle */ }
  if (url && !URL_SANE.test(url)) url = ''
  let dest
  try {
    const d = M.FPDFLink_GetDest(doc, link)
    if (d) dest = resolveDest(d) || undefined
  } catch { /* leave undefined */ }
  if (!dest) {
    try {
      const action = M.FPDFLink_GetAction(link)
      if (action) {
        const aDest = M.FPDFAction_GetDest(action, doc)
        if (aDest) dest = resolveDest(aDest) || undefined
      }
    } catch { /* stub in this build; ignore */ }
  }
  return { url: url || undefined, dest: dest && dest.page >= 0 ? dest : undefined }
}

function collectAnnots(page) {
  const annots = []
  const links = []
  const count = M.FPDFPage_GetAnnotCount(page)
  for (let i = 0; i < count; i++) {
    const annot = M.FPDFPage_GetAnnot(page, i)
    if (!annot) continue
    try {
      const code = M.FPDFAnnot_GetSubtype(annot)
      const rect = annotRect(annot)
      if (!rect) continue
      annots.push({ subtype: ANNOT_NAMES[code] ?? code, subtypeCode: code, rect })
      if (code === ANNOT_LINK) {
        const entry = { rect }
        const link = M.FPDFAnnot_GetLink(annot)
        if (link) {
          const { url, dest } = linkUrlDest(link)
          if (url) entry.url = url
          if (dest) entry.dest = dest
        }
        links.push(entry)
      }
    } catch {
      // One bad annotation (or a fork trap on it) must never sink
      // the whole links/annotations call: skip it, keep the rest.
      continue
    } finally {
      if (typeof M.FPDFPage_CloseAnnot === 'function') M.FPDFPage_CloseAnnot(annot)
    }
  }
  return { annots, links }
}

const linkKey = e => [
  e.rect.map(v => Math.round(v * 100) / 100).join(','),
  e.url || '',
  e.dest ? `${e.dest.page}@${e.dest.top}` : '',
].join('|')

function handleLinks(index) {
  return withLoadedPage(index, page => {
    const out = []
    const seen = new Set()
    const push = e => {
      const k = linkKey(e)
      if (seen.has(k)) return
      seen.add(k)
      out.push(e)
    }
    // Link annots first (covers internal goto + URI annots; the
    // reliable path in this build). Guarded: even a collectAnnots
    // failure returns the (possibly empty) link list, never throws.
    try {
      for (const e of collectAnnots(page).links) push(e)
    } catch { /* return what we have */ }
    // Detected web links: guarded and try/caught because in this
    // build CountWebLinks is always 0 and Enumerate traps on an
    // empty list (verified). Only enumerate when a count exists;
    // a trap here must not lose the annot links collected above.
    let wl = 0
    try {
      wl = M.FPDFLink_LoadWebLinks(page)
      if (wl && M.FPDFLink_CountWebLinks(wl) > 0) {
        const posBuf = malloc(4)
        const linkBuf = malloc(4)
        const buf = malloc(16)
        try {
          raw().setValue(posBuf, 0, 'i32')
          let guard = 0
          while (guard++ < 100000 && M.FPDFLink_Enumerate(wl, posBuf, linkBuf)) {
            const link = i32get(linkBuf)
            if (!link) break
            const { url, dest } = linkUrlDest(link)
            const rects = []
            if (M.FPDFLink_GetAnnotRect(link, buf)) {
              rects.push(readRectFNormalized(buf))
            } else {
              const n = M.FPDFLink_CountRects(link)
              for (let i = 0; i < n; i++) {
                if (M.FPDFLink_GetRect(link, i, buf, buf + 4, buf + 8, buf + 12)) {
                  rects.push(readRectFNormalized(buf))
                }
              }
            }
            for (const rect of rects) {
              const entry = { rect }
              if (url) entry.url = url
              if (dest) entry.dest = dest
              push(entry)
            }
          }
        } finally {
          free(posBuf); free(linkBuf); free(buf)
        }
      }
    } catch { /* keep annot links only */ } finally {
      // Always close the web-links handle (including when
      // CountWebLinks/Enumerate threw) -- leaking it here is one
      // of the long-session corruption suspects.
      if (wl) { try { M.FPDFLink_CloseWebLinks(wl) } catch { /* already gone */ } }
    }
    return out
  })
}

function handleAnnotations(index) {
  return withLoadedPage(index, page => {
    try {
      return collectAnnots(page).annots
    } catch {
      return []
    }
  })
}

function requireDoc() {
  if (!doc) throw new Error('no document open in pdfium worker')
}

async function handle(msg) {
  const { id, type } = msg
  try {
    await ensureInit()
    let result
    switch (type) {
      case 'warm':
        // ensureInit() above already ran init + font priming.
        result = null
        break
      case 'open':
        result = await handleOpen(msg.data)
        break
      case 'close':
        closeDoc()
        result = null
        break
      case 'dims': {
        requireDoc()
        const d = dimsOf(msg.index)
        result = { width: d.width, height: d.height, rotation: d.rotation }
        break
      }
      case 'render': {
        requireDoc()
        const r = handleRender(msg.index, msg.outW, msg.outH, msg.offsetX || 0, msg.offsetY || 0, msg.fullW, msg.fullH, msg.region || null)
        result = { width: r.width, height: r.height }
        self.postMessage({ id, type: 'result', result, bitmap: r.bitmap }, [r.bitmap])
        return
      }
      case 'text':
        requireDoc()
        result = handleText(msg.index)
        break
      case 'links':
        requireDoc()
        result = handleLinks(msg.index)
        break
      case 'annotations':
        requireDoc()
        result = handleAnnotations(msg.index)
        break
      default:
        throw new Error(`unknown pdfium worker message: ${type}`)
    }
    self.postMessage({ id, type: 'result', result })
  } catch (err) {
    self.postMessage({
      id,
      type: 'error',
      error: {
        message: err?.message || String(err),
        code: err?.code,
        password: !!err?.password,
      },
    })
  }
}

// FIFO chain: messages run one at a time, in arrival order.
let chain = Promise.resolve()
self.onmessage = e => {
  const msg = e.data
  chain = chain.then(() => handle(msg), () => handle(msg))
}
