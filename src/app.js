// foliate view.js (makeBook) is deliberately NOT imported statically
// here: #extractMetadata lazy-imports it, keeping app.js's own static
// graph free of the foliate viewer until an import actually happens.
import { loadSettings, applyAppTheme, saveSettings, THEMES } from './themes.js'
import { getAllBooks, getBook, saveBook, deleteBook } from './db.js'
// Namespace handle so the meta-only existence check can degrade to
// getBook if db.js ever lacks getBookMeta (a missing named import
// would fail module instantiation outright, this cannot).
import * as dbModule from './db.js'
import { LibraryView } from './library.js'
// ReaderController is deliberately NOT statically imported: it pulls
// in reader.js + the foliate viewer, which library-only visits never
// need. #ensureReader() dynamic-imports it on first book open.
import {
    fingerprintFile, formatLanguageMap, formatContributor, getFormatBadge,
} from './utils.js'

const THEME_ORDER = ['light', 'stone', 'sage', 'nord', 'charcoal', 'obsidian', 'sepia']

class FolioApp {
    settings
    library
    reader = null
    #dragDepth = 0
    #readerPromise = null
    #readerCSSPromise = null
    #openingPromise = null
    // Monotonic generation guarding the async open path. Bumped by every
    // openBookRecord() and by showLibrary(); a pending open whose generation
    // no longer matches must not unhide the reader or overwrite the next open.
    #openGen = 0

    constructor() {
        this.settings = loadSettings()
        applyAppTheme(this.settings.theme)

        this.library = new LibraryView({
            onOpenBook: id => this.openBookById(id),
            onDeleteBook: id => this.removeBook(id),
            onBrowseFiles: () => document.getElementById('file-input')?.click(),
        })

        this.#bindGlobalUI()
        this.#registerOffline()
        this.#boot()
    }

    // Lazily construct the reader on first open (see header note).
    // The constructor callbacks only fire on user actions, so building
    // it on demand changes no observable behaviour after that point.
    async #ensureReader() {
        if (this.reader) return this.reader
        this.#readerPromise ??= import('./reader.js')
            .then(({ ReaderController }) => {
                this.reader = new ReaderController(this.settings, {
                    onCloseReader: () => this.showLibrary(),
                    onToast: msg => this.toast(msg),
                    onOpenModal: id => this.openModal(id),
                })
                // window.folioApp is this same instance (assigned below
                // at module init); keep its .reader in sync for any
                // external/debugging consumers.
                if (window.folioApp) window.folioApp.reader = this.reader
                return this.reader
            })
            .catch(err => {
                this.#readerPromise = null
                throw err
            })
        return this.#readerPromise
    }

    // Inject src/reader.css once, after styles.css (it was split out of
    // styles.css so the library does not pay for reader styles up
    // front). Resolves on load/error, and after 300ms regardless, so a
    // slow stylesheet can never hang opening a book; if it does land
    // late the link still applies when it arrives. On error the cached
    // promise is reset (and the dead link removed) so the next open
    // retries the injection instead of reusing a failed stylesheet.
    #loadReaderCSS() {
        this.#readerCSSPromise ??= new Promise(resolve => {
            const link = document.createElement('link')
            link.rel = 'stylesheet'
            link.href = new URL('./reader.css', import.meta.url).href
            const done = () => resolve()
            const fail = () => {
                this.#readerCSSPromise = null
                link.remove()
                resolve()
            }
            link.addEventListener('load', done, { once: true })
            link.addEventListener('error', fail, { once: true })
            document.head.append(link)
            setTimeout(done, 300)
        })
        return this.#readerCSSPromise
    }

    // Offline support: persistent storage (so the IndexedDB library is
    // not evicted under storage pressure) + the static service worker.
    #registerOffline() {
        try { navigator.storage?.persist?.().catch(() => {}) } catch { /* ignore */ }
        if (!('serviceWorker' in navigator)) return
        if (!/^https?:$/.test(location.protocol)) return
        navigator.serviceWorker.register(new URL('../sw.js', import.meta.url))
            .then(reg => { try { reg.update?.()?.catch?.(() => {}) } catch { /* ignore */ } })
            .catch(() => {})
    }

    // Warm the heavy engines during idle time after the library paints,
    // so the first PDF/EPUB open does not pay module parse + worker
    // startup inline. Only warms what the library actually contains.
    #warmEngines(books) {
        const idle = window.requestIdleCallback
            ? fn => window.requestIdleCallback(fn, { timeout: 4000 })
            : fn => setTimeout(fn, 2000)
        idle(async () => {
            // Already reading something: do not compete with it.
            if (!document.getElementById('reader-view')?.hidden) return
            const hasPdf = (books || []).some(b =>
                b.format === 'PDF' || (b.fileName || '').toLowerCase().endsWith('.pdf'))
            const hasEpub = (books || []).some(b => b.format !== 'PDF')
            if (hasPdf) {
                // PDFium (now backing foliate's pdf.js): spawn+init its
                // worker and fetch the WASM during idle time so the
                // first PDF open does not pay worker startup + WASM
                // compile inline. Dynamic and guarded: if
                // src/pdfium-client.js or its warmPdfiumWorker export
                // is absent, foliate's pdf.js import below still
                // warms the engine alone. Failures are non-fatal:
                // the first open retries on demand.
                try {
                    const { warmPdfiumWorker } = await import('./pdfium-client.js')
                    await warmPdfiumWorker?.()
                } catch { /* warmed on demand instead */ }
                try {
                    await import('../vendor/foliate-js/pdf.js')
                } catch { /* warmed on demand instead */ }
            }
            try {
                if (hasEpub) {
                    await import('../vendor/foliate-js/epub.js')
                    await import('../vendor/foliate-js/paginator.js')
                }
            } catch { /* warmed on demand instead */ }
        })
    }

    #bindGlobalUI() {
        const fileInput = document.getElementById('file-input')
        fileInput?.addEventListener('change', async e => {
            const files = Array.from(e.target.files || [])
            e.target.value = ''
            if (files.length) await this.importFiles(files, true)
        })

        document.getElementById('lib-open-btn')?.addEventListener('click', () => {
            fileInput?.click()
        })

        document.getElementById('lib-theme-btn')?.addEventListener('click', () => {
            const idx = THEME_ORDER.indexOf(this.settings.theme)
            const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length]
            if (this.reader) {
                // updateSettings mutates the shared settings object,
                // saves, applies the theme, and syncs reader UI.
                this.reader.updateSettings({ theme: next })
            } else {
                // Reader not constructed yet (library theme button must
                // work pre-construction): mirror updateSettings' core.
                this.settings.theme = next
                applyAppTheme(next)
                saveSettings(this.settings)
            }
            this.toast(`Theme: ${THEMES[next].name}`)
        })

        document.getElementById('lib-shortcuts-btn')?.addEventListener('click', () => {
            this.openModal('shortcuts-modal')
        })

        // Global drag and drop
        const overlay = document.getElementById('global-drop-overlay')
        window.addEventListener('dragenter', e => {
            if (!e.dataTransfer?.types?.includes('Files')) return
            e.preventDefault()
            this.#dragDepth++
            if (overlay) overlay.hidden = false
        })
        window.addEventListener('dragover', e => {
            if (!e.dataTransfer?.types?.includes('Files')) return
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
        })
        window.addEventListener('dragleave', e => {
            if (!e.dataTransfer?.types?.includes('Files')) return
            this.#dragDepth = Math.max(0, this.#dragDepth - 1)
            if (this.#dragDepth === 0 && overlay) overlay.hidden = true
        })
        window.addEventListener('drop', async e => {
            e.preventDefault()
            this.#dragDepth = 0
            if (overlay) overlay.hidden = true
            const files = Array.from(e.dataTransfer?.files || [])
            if (files.length) await this.importFiles(files, true)
        })

        // Modal dismissal
        document.querySelectorAll('.modal-backdrop').forEach(modal => {
            modal.addEventListener('click', e => {
                if (e.target === modal || e.target.closest('[data-close-modal]')) {
                    modal.hidden = true
                }
            })
        })
        window.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                document.querySelectorAll('.modal-backdrop:not([hidden])').forEach(m => {
                    m.hidden = true
                })
            }
        })
    }

    async #boot() {
        // A blocked-DB rejection here must not surface as an unhandled
        // rejection + blank shelf: toast, retry once after a delay
        // (blocked opens usually clear), and if still failing leave
        // the empty library as-is without throwing.
        let books = null
        try {
            books = await this.refreshLibrary()
        } catch (err) {
            console.error('Failed to load library:', err)
            this.toast('Could not load library')
            await new Promise(r => setTimeout(r, 800))
            try {
                books = await this.refreshLibrary()
            } catch (retryErr) {
                console.error('Failed to load library (retry):', retryErr)
            }
        }
        // Only warm engines after a successful refresh.
        if (books) this.#warmEngines(books)

        const params = new URLSearchParams(location.search)
        const url = params.get('url')
        if (url) {
            try {
                await this.openFromUrl(url)
            } catch (err) {
                console.error(err)
                this.toast('Could not open book from URL')
            }
        }
    }

    async refreshLibrary() {
        const books = await getAllBooks()
        this.library.render(books)
        return books
    }

    // Downscale a cover to a shelf thumbnail (max 340px wide JPEG,
    // typically 20-50KB instead of the original/PDF-render PNG) so the
    // IndexedDB library does not store full-size cover blobs per book.
    // Any failure (undecodable blob, no canvas) falls back to the
    // original cover untouched.
    async #thumbnailCover(cover) {
        if (!(cover instanceof Blob) || !cover.size) return cover
        let bitmap = null
        try {
            bitmap = await createImageBitmap(cover)
            if (!bitmap.width || bitmap.width <= 340) return cover
            const canvas = document.createElement('canvas')
            canvas.width = 340
            canvas.height = Math.max(1, Math.round(bitmap.height * 340 / bitmap.width))
            const ctx = canvas.getContext('2d')
            if (!ctx) return cover
            // JPEG has no alpha; paint opaque first so transparent
            // PNG covers do not turn black.
            ctx.fillStyle = '#fff'
            ctx.fillRect(0, 0, canvas.width, canvas.height)
            ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
            const thumb = await new Promise(resolve =>
                canvas.toBlob(resolve, 'image/jpeg', 0.82))
            return thumb?.size ? thumb : cover
        } catch {
            return cover
        } finally {
            try { bitmap?.close?.() } catch { /* already released */ }
        }
    }

    // Returns the metadata AND the live foliate book. Ownership passes
    // to the caller: importFiles either hands the book straight to the
    // reader for an immediate openFirst open (sparing a second makeBook
    // of the same file), or destroy()s it right away. On extraction
    // failure the book is destroyed here and the error rethrown.
    async #extractMetadata(file) {
        const { makeBook } = await import('../vendor/foliate-js/view.js')
        const book = await makeBook(file)
        try {
            const meta = book.metadata || {}
            const title = formatLanguageMap(meta.title)
                || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')
            const author = formatContributor(meta.author)
            const publisher = formatContributor(meta.publisher)
            const language = Array.isArray(meta.language) ? meta.language[0] : (meta.language || '')
            const description = formatLanguageMap(meta.description)
            let cover = null
            // PDFs: do NOT render a cover here. getCover() rasterizes
            // page 1 in a throwaway worker, which for some files pays
            // seconds of broken-Type1 font compilation (measured ~10s
            // on a CVPR paper whose watermark fonts pdf.js compiles
            // pathologically) just for a thumbnail, then the open pays
            // it again in its own worker. The reader captures the cover
            // from the already-rendered page-1 canvas on first open.
            if (!book.isPDF) {
                try {
                    const c = await book.getCover?.()
                    if (c instanceof Blob && c.size > 0) cover = await this.#thumbnailCover(c)
                } catch {
                    // ignore missing cover
                }
            }
            return { title, author, publisher, language, description, cover, book }
        } catch (err) {
            try { book.destroy?.() } catch { /* already destroyed */ }
            throw err
        }
    }

    // Best-effort liveness probe for a live foliate book object. PDF adapters
    // reject once invalidated by a later makePDF attempt or destroy(); EPUB
    // adapters have no cheap probe and are assumed alive.
    async #isLiveBook(book) {
        if (!book) return false
        if (book.isDead === true || book.destroyed === true) return false
        if (typeof book.isAlive === 'function') {
            try { return (await book.isAlive()) !== false } catch { return false }
        }
        if (book.isPDF && typeof book.resolveHref === 'function') {
            try {
                await book.resolveHref('#__folio_alive_probe__')
                return true
            } catch {
                return false
            }
        }
        return true
    }

    async importFiles(files, openFirst = false) {
        const importGen = this.#openGen
        let firstRecord = null
        // The import-time book for firstRecord, kept alive only when it
        // will be opened immediately below; every other extracted book
        // is destroyed as soon as its metadata is taken.
        let firstBook = null
        let importedCount = 0

        for (const file of files) {
            let pendingBook = null
            try {
                const id = await fingerprintFile(file)
                // Existence check only: prefer the meta-only read so a
                // duplicate import does not clone the stored file blob.
                const fetchMeta = dbModule.getBookMeta ?? getBook
                const existing = await fetchMeta(id)
                if (existing) {
                    if (!firstRecord) firstRecord = existing
                    continue
                }
                // makePDF() invalidates previously live PDF adapters (the
                // PDFium worker holds one document), including a closed book
                // kept in ReaderController's session cache. Drop that cache
                // before extracting a PDF so a later reopen builds a fresh
                // adapter.
                if (/\.pdf$/i.test(file.name || '')) this.reader?.invalidateCachedBook?.()
                const meta = await this.#extractMetadata(file)
                pendingBook = meta.book
                const record = {
                    id,
                    title: meta.title,
                    author: meta.author,
                    publisher: meta.publisher,
                    language: meta.language,
                    description: meta.description,
                    format: getFormatBadge(file.name),
                    fileName: file.name,
                    fileSize: file.size,
                    file,
                    cover: meta.cover,
                    addedAt: Date.now(),
                    lastOpenedAt: Date.now(),
                    lastCfi: null,
                    fraction: 0,
                    chapterTitle: '',
                }
                await saveBook(record)
                importedCount++
                if (!firstRecord) {
                    firstRecord = record
                    if (openFirst) {
                        // Hand the still-live book to the first open so
                        // reader.open skips a second makeBook(file).
                        firstBook = pendingBook
                        pendingBook = null
                    }
                }
            } catch (err) {
                console.error(`Failed to import ${file.name}:`, err)
                const message = String(err?.message ?? '')
                if (err?.code === 'password' || /password-protected/i.test(message)) {
                    this.toast('This PDF is password-protected')
                } else if (err?.code === 'empty-pdf' || /has no pages/i.test(message)) {
                    this.toast('This PDF has no pages')
                } else {
                    this.toast(`Unsupported or unreadable file: ${file.name}`)
                }
                // A failed PDF open still invalidates the cached adapter.
                if (/\.pdf$/i.test(file.name || '')
                    || err?.code === 'password' || err?.code === 'empty-pdf'
                    || /PDF book is closed/i.test(message)) {
                    this.reader?.invalidateCachedBook?.()
                }
            } finally {
                if (pendingBook) {
                    try { pendingBook.destroy?.() } catch { /* already destroyed */ }
                }
            }
        }

        const willOpen = openFirst && !!firstRecord
        // When opening immediately the shelf render is wasted work (the
        // library view is about to hide); showLibrary() refreshes the
        // shelf when the reader closes, and openBookRecord's error path
        // also lands there, so nothing can render stale.
        if (!willOpen) await this.refreshLibrary()

        if (importedCount > 1) {
            this.toast(`Added ${importedCount} books`)
        } else if (importedCount === 1 && !openFirst) {
            this.toast(`Added "${firstRecord.title}"`)
        }

        if (willOpen) {
            let book = firstBook
            firstBook = null
            if (importGen !== this.#openGen) {
                // A close landed while files were being parsed; do not
                // reopen the reader after showLibrary().
                if (book) {
                    try { book.destroy?.() } catch { /* already dead */ }
                }
                return
            }
            // A multi-file import parses every file; the PDFium worker holds
            // only one document, so extracting the second PDF invalidates the
            // threaded book from the first. Validate before handing it to the
            // reader and fall back to a fresh getBook()+makeBook() instead of
            // opening a dead adapter ('PDF book is closed').
            if (book && !(await this.#isLiveBook(book))) {
                try { book.destroy?.() } catch { /* already dead */ }
                book = null
            }
            // A duplicate-import firstRecord may be meta-only (no file
            // blob); reader.open needs record.file when no live book
            // was supplied, so load the merged record in that case.
            if (!book && firstRecord && !firstRecord.file) {
                firstRecord = (await getBook(firstRecord.id)) || firstRecord
            }
            // openBookRecord owns the book from here: it destroys the
            // book if the open never reaches reader.open, and
            // reader.open destroys it on its own pre-open failures (on
            // success it serves the open view / session cache).
            await this.openBookRecord(firstRecord, book)
        } else if (firstBook) {
            try { firstBook.destroy?.() } catch { /* already destroyed */ }
            firstBook = null
        }
    }

    async openFromUrl(url) {
        this.toast('Fetching book...')
        const res = await fetch(url)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        const pathname = new URL(url, location.href).pathname
        const fileName = decodeURIComponent(pathname.split('/').pop() || 'book.epub')
        const file = new File([blob], fileName, { type: blob.type })
        await this.importFiles([file], true)
    }

    async openBookById(id) {
        // Capture the generation before the IndexedDB await so a close
        // (showLibrary) landing while getBook() is pending cancels this
        // request instead of starting a fresh open after close.
        const gen = this.#openGen
        const record = await getBook(id)
        if (gen !== this.#openGen) return
        if (!record) {
            this.toast('Book not found')
            return
        }
        await this.openBookRecord(record)
    }

    // Concurrent-open guard: while an open is pending, further calls
    // return the SAME pending promise (first open wins; a racing
    // second book does not replace it). Callers that threaded a live
    // book into a losing call get it destroyed here, since it will
    // never be handed off. Double-clicks on library cards and
    // import-open racing a click are the expected triggers.
    openBookRecord(record, book = null) {
        if (this.#openingPromise) {
            if (book) {
                try { book.destroy?.() } catch { /* already destroyed */ }
            }
            return this.#openingPromise
        }
        const gen = ++this.#openGen
        const pending = this.#doOpenBookRecord(record, book, gen)
        this.#openingPromise = pending
        const clear = () => {
            if (this.#openingPromise === pending) this.#openingPromise = null
        }
        pending.then(clear, clear)
        return pending
    }

    async #doOpenBookRecord(record, book = null, gen = this.#openGen) {
        const libraryView = document.getElementById('library-view')
        // Block library interaction while the (first) open loads;
        // cleared in finally on both success and error paths.
        libraryView?.setAttribute('aria-busy', 'true')
        libraryView?.setAttribute('inert', '')
        // Ownership of a threaded live book transfers at the
        // reader.open call below; until then a failure must destroy
        // it here so importFiles' makeBook result cannot leak.
        let handedOff = false
        try {
            // Reader CSS + controller load before unhiding, so the
            // reader normally paints styled. The CSS wait is capped
            // at 300ms inside #loadReaderCSS: a slow or failed
            // stylesheet may briefly paint unstyled rather than hang
            // the open (the link still applies when/if it arrives).
            const [reader] = await Promise.all([this.#ensureReader(), this.#loadReaderCSS()])
            if (gen !== this.#openGen) {
                if (book) {
                    try { book.destroy?.() } catch { /* already destroyed */ }
                }
                return
            }
            // Re-check existence after the load await: the book may
            // have been deleted mid-open, and opening it now would
            // resurrect/re-cache a removed record.
            if (record?.id) {
                const fetchMeta = dbModule.getBookMeta ?? getBook
                if (!await fetchMeta(record.id)) {
                    if (gen !== this.#openGen) {
                        if (book) {
                            try { book.destroy?.() } catch { /* already destroyed */ }
                        }
                        return
                    }
                    if (book) {
                        try { book.destroy?.() } catch { /* already destroyed */ }
                    }
                    this.toast('Book not found')
                    await this.showLibrary()
                    return
                }
            }
            if (gen !== this.#openGen) {
                if (book) {
                    try { book.destroy?.() } catch { /* already destroyed */ }
                }
                return
            }
            document.getElementById('library-view').hidden = true
            document.getElementById('reader-view').hidden = false
            handedOff = true
            await reader.open(record, book)
        } catch (err) {
            // A stale open must not tear down the library or close a newer
            // open that superseded it.
            if (gen !== this.#openGen) {
                if (!handedOff && book) {
                    try { book.destroy?.() } catch { /* already destroyed */ }
                }
                return
            }
            if (!handedOff && book) {
                try { book.destroy?.() } catch { /* already destroyed */ }
            }
            console.error('Failed to open book:', err)
            this.toast('Could not render this book')
            await this.showLibrary()
        } finally {
            if (gen === this.#openGen) {
                libraryView?.removeAttribute('aria-busy')
                libraryView?.removeAttribute('inert')
            }
        }
    }

    async showLibrary() {
        // Cancel any in-flight open and detach its pending-promise guard so
        // close-then-open races are serialized by generation instead of the
        // next open being swallowed by the stale promise.
        this.#openGen++
        this.#openingPromise = null
        const libraryView = document.getElementById('library-view')
        libraryView?.removeAttribute('aria-busy')
        libraryView?.removeAttribute('inert')
        try {
            this.reader?.close()
        } catch (err) {
            console.error('Failed to close reader:', err)
        }
        document.getElementById('reader-view').hidden = true
        document.getElementById('library-view').hidden = false
        await this.refreshLibrary()
    }

    async removeBook(id) {
        // Meta-only read: only the title is needed for the confirm
        // prompt, so do not clone the merged file blob.
        const fetchMeta = dbModule.getBookMeta ?? getBook
        const record = await fetchMeta(id)
        if (!record) return
        if (!confirm(`Remove "${record.title}"?`)) return
        await deleteBook(id)
        // Drop any session-cached book object for the deleted record so
        // it cannot be resurrected by a later open of a re-import.
        this.reader?.invalidateCachedBook?.(id)
        await this.refreshLibrary()
        this.toast(`Removed "${record.title}"`)
    }

    openModal(id) {
        const el = document.getElementById(id)
        if (el) el.hidden = false
    }

    toast(message) {
        const container = document.getElementById('toast-container')
        if (!container) return
        const el = document.createElement('div')
        el.className = 'toast'
        el.textContent = message
        container.append(el)
        requestAnimationFrame(() => el.classList.add('show'))
        setTimeout(() => {
            el.classList.remove('show')
            setTimeout(() => el.remove(), 260)
        }, 2600)
    }
}

window.folioApp = new FolioApp()
