// AI session index: multiple chats, grouped by book.
//
// One index lives in localStorage under `folio-ai:sessions:v1`:
//   { v: 1, activeDockId, dockHidden,
//     sessions: [{ id, bookId, bookTitle, bookAuthor, title,
//                  createdAt, updatedAt, mode, geometry, draft }] }
// `mode` is 'popup' | 'dock' | 'closed' (closed = stored, not shown).
// Each session's transcript is a normal BookAgent history scoped by a
// synthetic book id (`ai-session-<id>`), so agent.js stays untouched.

import { storageKeyFor, sanitizeHistory, extractTextContent } from './agent.js?v=ai30'

export const SESSIONS_STORAGE_KEY = 'folio-ai:sessions:v1'
export const DEFAULT_SESSION_TITLE = 'New chat'

export const syntheticBookId = sessionId => `ai-session-${sessionId}`

export function createSessionId() {
    const cryptoObj = globalThis.crypto
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
        return cryptoObj.randomUUID()
    }
    return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

function createSafeStorage() {
    try {
        const ls = globalThis.localStorage
        if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
            const probe = `${SESSIONS_STORAGE_KEY}:probe`
            ls.setItem(probe, '1')
            ls.removeItem(probe)
            return ls
        }
    } catch { /* fall through to the in-memory shim */ }
    const map = new Map()
    return {
        getItem: key => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => { map.set(key, String(value)) },
        removeItem: key => { map.delete(key) },
    }
}

const sanitizeGeometry = geometry => {
    if (!geometry || typeof geometry !== 'object') return null
    const out = {}
    for (const key of ['left', 'top', 'width', 'height']) {
        const n = Number(geometry[key])
        if (Number.isFinite(n)) out[key] = n
    }
    return Object.keys(out).length ? out : null
}

const sanitizeSession = raw => {
    if (!raw || typeof raw !== 'object' || !raw.id) return null
    const now = Date.now()
    return {
        id: String(raw.id),
        bookId: raw.bookId == null || raw.bookId === '' ? null : String(raw.bookId),
        bookTitle: String(raw.bookTitle || 'PDF'),
        bookAuthor: String(raw.bookAuthor || ''),
        title: String(raw.title || DEFAULT_SESSION_TITLE),
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
        mode: ['popup', 'dock', 'closed'].includes(raw.mode) ? raw.mode : 'closed',
        geometry: sanitizeGeometry(raw.geometry),
        draft: typeof raw.draft === 'string' ? raw.draft : '',
    }
}

export class SessionStore {
    #storage
    #index

    constructor(storage) {
        this.#storage = storage && typeof storage.getItem === 'function'
            ? storage
            : createSafeStorage()
        this.#index = this.#load()
    }

    #load() {
        const fallback = { v: 1, activeDockId: null, dockHidden: false, sessions: [] }
        try {
            const parsed = JSON.parse(this.#storage.getItem(SESSIONS_STORAGE_KEY) || 'null')
            if (!parsed || typeof parsed !== 'object') return fallback
            const sessions = (Array.isArray(parsed.sessions) ? parsed.sessions : [])
                .map(sanitizeSession)
                .filter(Boolean)
            return {
                v: 1,
                activeDockId: parsed.activeDockId ? String(parsed.activeDockId) : null,
                dockHidden: !!parsed.dockHidden,
                sessions,
            }
        } catch {
            return fallback
        }
    }

    save() {
        try {
            this.#storage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(this.#index))
        } catch { /* quota / private mode: sessions stay in memory */ }
    }

    get activeDockId() { return this.#index.activeDockId }
    get dockHidden() { return this.#index.dockHidden }

    setActiveDock(id) {
        this.#index.activeDockId = id ? String(id) : null
        this.save()
    }

    setDockHidden(hidden) {
        this.#index.dockHidden = !!hidden
        this.save()
    }

    /** All sessions, most recently updated first (copies). */
    list() {
        return this.#index.sessions
            .map(s => ({ ...s }))
            .sort((a, b) => b.updatedAt - a.updatedAt)
    }

    get(id) {
        const found = this.#index.sessions.find(s => s.id === String(id))
        return found ? { ...found } : null
    }

    forBook(bookId) {
        return this.list().filter(s => s.bookId === String(bookId))
    }

    latestForBook(bookId) {
        return this.forBook(bookId)[0] || null
    }

    create({ bookId, bookTitle, bookAuthor = '', mode = 'closed', geometry = null, title = null, draft = '' }) {
        const now = Date.now()
        const session = {
            id: createSessionId(),
            bookId: bookId == null || bookId === '' ? null : String(bookId),
            bookTitle: String(bookTitle || 'PDF'),
            bookAuthor: String(bookAuthor || ''),
            title: title ? String(title) : DEFAULT_SESSION_TITLE,
            createdAt: now,
            updatedAt: now,
            mode: ['popup', 'dock', 'closed'].includes(mode) ? mode : 'closed',
            geometry: sanitizeGeometry(geometry),
            draft: String(draft || ''),
        }
        this.#index.sessions.push(session)
        this.save()
        return { ...session }
    }

    update(id, patch = {}) {
        const session = this.#index.sessions.find(s => s.id === String(id))
        if (!session) return null
        const { geometry, ...rest } = patch
        Object.assign(session, rest)
        if (geometry !== undefined) session.geometry = sanitizeGeometry(geometry)
        // Callers that only change geometry/draft pass the existing
        // updatedAt to avoid reordering the picker; a missing or corrupt
        // value must never survive as NaN/undefined.
        const updatedAt = Number(patch.updatedAt)
        session.updatedAt = Number.isFinite(updatedAt) ? updatedAt : Date.now()
        this.save()
        return { ...session }
    }

    remove(id) {
        const key = String(id)
        this.#index.sessions = this.#index.sessions.filter(s => s.id !== key)
        if (this.#index.activeDockId === key) {
            const next = this.#index.sessions.find(s => s.mode === 'dock')
            this.#index.activeDockId = next ? next.id : null
        }
        this.save()
    }

    /**
     * One-time migration of the old single-chat-per-book history
     * (`folio-ai:chat:<slug(bookId)>`, written by the previous side
     * panel) into a session for that book. Returns the migrated
     * session, or null when there is nothing (or already a session).
     */
    migrateLegacy(book) {
        const bookId = book?.id == null || book?.id === '' ? null : String(book.id)
        if (!bookId) return null
        if (this.#index.sessions.some(s => s.bookId === bookId)) return null
        const legacyKey = storageKeyFor(bookId)
        let raw = null
        try { raw = this.#storage.getItem(legacyKey) } catch { return null }
        if (!raw) return null
        let messages = []
        try {
            const parsed = JSON.parse(raw)
            messages = sanitizeHistory(Array.isArray(parsed) ? parsed : parsed?.messages)
        } catch {
            return null
        }
        if (!messages.length) return null
        const firstUser = messages.find(m => m.role === 'user')
        const title = firstUser
            ? firstUser.content.replace(/\s+/g, ' ').trim().slice(0, 48) || DEFAULT_SESSION_TITLE
            : DEFAULT_SESSION_TITLE
        const session = this.create({
            bookId,
            bookTitle: book.title || 'PDF',
            bookAuthor: book.author || '',
            mode: 'closed',
            title,
        })
        try {
            this.#storage.setItem(storageKeyFor(syntheticBookId(session.id)), raw)
            this.#storage.removeItem(legacyKey)
        } catch { /* migration copy failed; session still opens empty */ }
        return session
    }

    /** Remove a session's persisted transcript (used on delete/clear). */
    clearTranscript(id) {
        try {
            this.#storage.removeItem(storageKeyFor(syntheticBookId(id)))
        } catch { /* ignore */ }
    }

    /** Whether this session already has a stored user/assistant turn. */
    hasMessages(id) {
        let raw = null
        try { raw = this.#storage.getItem(storageKeyFor(syntheticBookId(id))) } catch { return false }
        if (!raw) return false
        try {
            const parsed = JSON.parse(raw)
            const messages = Array.isArray(parsed) ? parsed : parsed?.messages
            if (!Array.isArray(messages)) return false
            return messages.some(entry => entry
                && (entry.role === 'user' || entry.role === 'assistant')
                && extractTextContent(entry.content).trim() !== '')
        } catch {
            return false
        }
    }
}

/** Title shown for a session in headers, tabs, and the picker. */
export function sessionDisplayTitle(session) {
    const title = String(session?.title || '').trim()
    if (!title || title === DEFAULT_SESSION_TITLE) return 'Ask this book'
    return title
}

export function deriveSessionTitle(question) {
    // Trim again after slicing so a cut at a word boundary never leaves a
    // trailing space in headers, tabs, and the picker.
    const title = String(question || '').replace(/\s+/g, ' ').trim().slice(0, 48).trim()
    return title || DEFAULT_SESSION_TITLE
}
