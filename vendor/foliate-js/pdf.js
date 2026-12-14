// Folio PDF adapter: builds the foliate `book` object for PDF files on
// top of the PDFium WASM engine (src/pdfium-client.js, PdfiumBook).
// This module is the only foliate-facing surface; all engine work
// (open/render/text/links/annotations) lives behind PdfiumBook, whose
// worker serializes calls per document.
//
// Invariants preserved from the previous PDF.js implementation:
// - `sections` are geometry stubs `{id, size: 1000}` only; PdfPageStack
//   overwrites `size` with aspect-derived values as real page
//   dimensions are discovered. There is deliberately no section
//   `load()`/`createDocument()` path: PDF pages are not HTML documents.
// - `rendition: {layout: 'pre-paginated', spread: 'none'}` so foliate
//   uses the fixed-layout renderer and never a two-page spread.
// - `resolveHref` never rejects for an open book: unresolvable targets
//   fall back to `{index: 0}` (foliate/reader callers rely on a numeric
//   index). A dead/closed book rejects every method with
//   `PDF book is closed`.
// - `splitTOCHref` returns the tuple `[index, fragment]` (NOT an
//   `{index, frag}` object): vendor/foliate-js/progress.js
//   TOCProgress.init destructures `const [id, fragment] = splitHref(href)`,
//   and all other engines (EPUB/FB2/MOBI/comic) return tuples.
// - `getTOCFragment` returns `doc.documentElement`: PDFs have no
//   per-page HTML document to query a fragment in, and the fragment
//   component above is always null for PDFs.
// - Destination hrefs are `JSON.stringify({page, top, left})` with
//   `top` in points-from-top and `left` the user-space x (both or
//   null when the dest carries no such coordinate), produced by
//   PdfiumBook's TOC. Legacy
//   PDF.js-era hrefs (JSON arrays whose first element is a pdf.js
//   page *reference* object) cannot be resolved without pdf.js and
//   resolve to null, except best-effort integer page numbers.

import { PdfiumBook } from '../../src/pdfium-client.js'

// Adapter instances that can still reach the singleton PDFium document.
// The client worker holds one document at a time, and a failed open
// closes it before failing; invalidating previously built adapters on
// every makePDF failure marks them dead so cached/reused references
// reject with 'PDF book is closed' instead of touching a dead worker doc.
const liveBooks = new Set()
const invalidateLiveBooks = () => {
    for (const state of liveBooks) {
        try { state.markDestroyed() } catch { /* already dead */ }
    }
    liveBooks.clear()
}

// PdfiumBook TOC items are `{label, href, ...}` with nesting under
// `subitems` (foliate/reader convention); tolerate `children`/`items`
// from the engine and a non-stringified dest object as `href`.
// String hrefs pass through verbatim, so any {page, top, left}
// fields the worker emits survive untouched.
const makeTOCItem = item => {
    const kids = item.subitems ?? item.children ?? item.items
    const href = typeof item.href === 'string' ? item.href
        : item.href != null ? JSON.stringify(item.href)
        : item.dest != null ? JSON.stringify(item.dest)
        : null
    return {
        label: String(item.label ?? item.title ?? ''),
        href,
        subitems: kids?.length ? kids.map(makeTOCItem) : null,
    }
}

// `language` must be a string for foliate's languageInfo() (view.js);
// the engine may hand back an array or a language map.
const languageString = language => {
    if (typeof language === 'string') return language
    if (Array.isArray(language)) {
        const first = language.find(x => typeof x === 'string')
        return first ?? undefined
    }
    if (language && typeof language === 'object') {
        const first = Object.values(language).find(x => typeof x === 'string')
        return first ?? undefined
    }
    return undefined
}

// Vertical position (points-from-top, unrotated page space) implied by
// a legacy PDF.js-style explicit destination array
// `[pageRef, {name: fit}, ...]`, or null when the fit carries no Y.
// Here the Y in XYZ/FitH/FitBH/FitR is PDF user-space (from bottom),
// so it is converted using the unrotated page height. Best effort for
// integer-page legacy dests only; the caller handles the page ref.
const legacyDestTopPt = async (dest, getDims) => {
    // Fit names may arrive pdf.js-style ({name}) or as a raw PDF name
    // string, possibly with the leading '/' (e.g. '/XYZ').
    const fitName = dest[1]?.name ?? (typeof dest[1] === 'string' ? dest[1] : '')
    const fit = typeof fitName === 'string' ? fitName.replace(/^\/+/, '') : ''
    const yFromBottom = fit === 'XYZ' ? dest[3]
        : fit === 'FitH' || fit === 'FitBH' ? dest[2]
        : fit === 'FitR' ? dest[5]
        : null
    if (typeof yFromBottom !== 'number' || !Number.isFinite(yFromBottom))
        return null
    const dims = await getDims(dest[0])
    // getPageDims returns display dims (swapped at 90/270, as the old
    // scale-1 pdf.js viewport did); unrotated height is the other axis.
    // Rotation may arrive as pdf.js-style degrees (0..360) or as
    // quarter-turns (0..3); disambiguate by magnitude.
    const rot = dims.rotation ?? 0
    const quarter = Math.abs(rot) <= 3
        ? ((Math.round(rot) % 4) + 4) % 4
        : ((Math.round(rot / 90) % 4) + 4) % 4
    const unrotatedHeight = quarter === 1 || quarter === 3
        ? dims.width : dims.height
    return typeof unrotatedHeight === 'number' && Number.isFinite(unrotatedHeight)
        ? unrotatedHeight - yFromBottom : null
}

export const makePDF = async file => {
    // The singleton worker has one document: any new open attempt (even
    // one that fails) supersedes every previously built adapter. Mark
    // them dead before touching the worker so cached/reused references
    // reject with 'PDF book is closed' instead of reaching a closed doc.
    invalidateLiveBooks()
    let pdfium
    try {
        pdfium = await PdfiumBook.open(file)
    } catch (e) {
        // The failed open already made the worker close its previous
        // document; mark every earlier adapter dead so a cached/reused
        // book cannot silently revive against an empty worker.
        invalidateLiveBooks()
        // The fixed client API has no password parameter, so encrypted
        // files surface as open failures; name the cause clearly
        // instead of leaking a raw WASM/engine error to the library UI.
        if (e?.code === 'password'
            || /password|encrypt/i.test(`${e?.name ?? ''} ${e?.message ?? ''}`)) {
            const err = new Error(
                'Password-protected PDF: this file is encrypted and needs a password to open',
                { cause: e })
            err.code = 'password'
            throw err
        }
        throw e
    }

    const pageCount = pdfium.pageCount
    // Contract guard: the fixed client API promises a numeric
    // pageCount. Without it sections/destination bounds are
    // meaningless, so fail loudly (and release the singleton worker
    // document) instead of building a silently broken 0-page book.
    if (!Number.isInteger(pageCount) || pageCount < 0) {
        invalidateLiveBooks()
        try { await pdfium.destroy() } catch { /* already closed */ }
        throw new Error(
            `PdfiumBook.open returned no page count (got ${pageCount})`)
    }
    if (pageCount === 0) {
        invalidateLiveBooks()
        try { await pdfium.destroy() } catch { /* already closed */ }
        const err = new Error('This PDF has no pages')
        err.code = 'empty-pdf'
        throw err
    }

    // Set by markDestroyed()/destroy() below. Once closed, every public
    // adapter method fails loudly with 'PDF book is closed' instead of
    // touching the freed singleton engine (or surfacing raw worker
    // errors like 'no document open in pdfium worker').
    let destroyed = false
    let registration = null
    const closedError = () => new Error('PDF book is closed')
    const assertAlive = () => {
        if (destroyed) throw closedError()
    }

    // Page geometry, cached: getPageDims returns DISPLAY dims at
    // scale 1 (swapped when rotation is 90/270), matching the old
    // pdf.js `page.getViewport({scale: 1})` semantics PdfPageStack
    // was written against. `userUnit` is 1 from the PDFium client.
    const dimsCache = new Map()
    const markDestroyed = () => {
        destroyed = true
        dimsCache.clear()
        if (registration) {
            liveBooks.delete(registration)
            registration = null
        }
    }
    const getPageDims = index => {
        if (destroyed) return Promise.reject(closedError())
        if (!dimsCache.has(index)) {
            // The .then wrap turns a synchronous client throw into a
            // rejection of the cached promise (instead of escaping
            // cache setup synchronously), and the catch below evicts
            // the entry so a failed lookup never poisons later
            // retries with a permanently rejected promise.
            const promise = Promise.resolve()
                .then(() => pdfium.getPageDims(index))
            dimsCache.set(index, promise)
            promise.catch(() => {
                if (dimsCache.get(index) === promise) dimsCache.delete(index)
            })
        }
        return dimsCache.get(index)
    }

    // Resolve a destination in any of the forms this app produces or
    // has persisted:
    // - our TOC/link dest object `{page, top, left}` (top =
    //   points-from-top, left = user-space x, each or null), passed
    //   directly or as its JSON string (the href form)
    // - a bare integer page number (directly or as a JSON number)
    //   in [0, pageCount): top-less destination
    // - a legacy pdf.js-style array dest (only when dest[0] is an
    //   integer page number; pdf.js page-ref objects are unresolvable)
    // Returns null when unresolvable. On success returns a superset
    // object: `index` (foliate), `page`/`top`/`left`/`offsetTopPt`/
    // `offsetLeftPt` (new PdfPageStack: points-from-top / user-space
    // x), and `dest` (the normalized `{page, top, left}` object, or
    // the original array for legacy dests so the pre-rewrite stack's
    // destTopPoints() keeps working on them).
    const resolveDestination = async destInput => {
        assertAlive()
        let parsed = destInput
        if (typeof parsed === 'string') {
            if (!parsed.trim()) return null
            try { parsed = JSON.parse(parsed) }
            catch { return null } // named destination: unresolvable here
        }
        if (typeof parsed === 'number') {
            if (!Number.isInteger(parsed) || parsed < 0 || parsed >= pageCount)
                return null
            return {
                index: parsed, page: parsed, top: null, offsetTopPt: null,
                dest: { page: parsed, top: null },
            }
        }
        if (parsed == null || typeof parsed !== 'object') return null

        if (Array.isArray(parsed)) {
            const page = parsed[0]
            if (!Number.isInteger(page) || page < 0 || page >= pageCount)
                return null
            // Destination resolution must never reject (resolveHref's
            // contract): a failed legacy top lookup (dims after
            // destroy, LoadPage failure) degrades to top = null.
            const top = await legacyDestTopPt(parsed, getPageDims)
                .catch(() => null)
            return {
                index: page, page, top, offsetTopPt: top, dest: parsed,
            }
        }

        const page = parsed.page ?? parsed.index ?? parsed.pageIndex
        if (!Number.isInteger(page) || page < 0 || page >= pageCount)
            return null
        const rawTop = parsed.top ?? parsed.offsetTopPt ?? null
        const top = typeof rawTop === 'number' && Number.isFinite(rawTop)
            ? rawTop : null
        const rawLeft = parsed.left ?? parsed.x ?? parsed.leftPt ?? null
        const left = typeof rawLeft === 'number' && Number.isFinite(rawLeft)
            ? rawLeft : null
        return {
            index: page, page, top, left,
            offsetTopPt: top, offsetLeftPt: left,
            dest: { page, top, left },
        }
    }

    try {
        const meta = pdfium.metadata ?? {}
        const book = {
            isPDF: true,
            pageCount,
            metadata: {
                title: meta.title,
                author: meta.author,
                contributor: meta.contributor,
                description: meta.description,
                language: languageString(meta.language),
                publisher: meta.publisher,
                subject: meta.subject,
                identifier: meta.identifier,
                source: meta.source,
                rights: meta.rights,
            },
            toc: pdfium.toc?.length ? pdfium.toc.map(makeTOCItem) : [],
            // Geometry stubs only (see header invariant).
            sections: Array.from({ length: pageCount }).map((_, i) => ({
                id: i,
                size: 1000,
            })),
            // PDFs are read one page at a time; `spread: 'none'` also keeps
            // the paginated fallback from silently becoming a two-page spread.
            rendition: { layout: 'pre-paginated', spread: 'none' },
            isExternal: uri => {
                assertAlive()
                return /^\w+:/i.test(uri)
            },
            getPageDims,
            resolveDestination,
            // Alias under the name the PdfPageStack-facing API specifies;
            // same function, same superset return shape as above.
            resolveDestObject: resolveDestination,
            resolveHref: async href => {
                const resolved = await resolveDestination(href)
                return resolved ? { index: resolved.index } : { index: 0 }
            },
            // Tuple `[index, fragment]` — see header invariant (progress.js
            // destructures the return value; an `{index, frag}` object
            // would silently resolve every TOC entry to id `undefined`).
            splitTOCHref: async href => {
                const resolved = await resolveDestination(href)
                return resolved ? [resolved.index, null] : [0, null]
            },
            getTOCFragment: doc => {
                assertAlive()
                return doc.documentElement
            },
            // Library/reader covers still need a bitmap of page 1 at
            // scale 1 (612px wide for letter pages), as a plain PNG blob.
            getCover: async () => {
                assertAlive()
                if (!pageCount) return null
                const dims = await getPageDims(0)
                const canvas = document.createElement('canvas')
                canvas.width = Math.ceil(dims.width)
                canvas.height = Math.ceil(dims.height)
                await pdfium.renderPage(0, canvas,
                    { outW: canvas.width, outH: canvas.height })
                return new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
            },
            // Every method rejects after close, and destroy() always
            // delegates to the client idempotently (PdfiumBook.destroy is
            // itself idempotent).
            destroy: () => {
                markDestroyed()
                try {
                    return Promise.resolve(pdfium.destroy?.()).catch(() => {})
                } catch {
                    return Promise.resolve()
                }
            },

            // ---- PdfPageStack-facing API (delegates to PdfiumBook) ----
            // The PdfiumBook instance itself, for any engine-level needs
            // the stack still has to reach directly.
            pdfium,
            // Draw page `i` into `canvas` (already sized by the caller to
            // outW/outH; offsetX/offsetY in output px shift the page so
            // only the clip region lands in the canvas).
            renderPageToCanvas: async (i, canvas, opts) => {
                assertAlive()
                return pdfium.renderPage(i, canvas, opts ?? {})
            },
            // Compatibility alias for callers that probe `book.renderPage`.
            renderPage: async (i, canvas, opts) => {
                assertAlive()
                return pdfium.renderPage(i, canvas, opts ?? {})
            },
            // `{chars, pageW, pageH, rotation}` in PDF user space.
            getTextContentData: async i => {
                assertAlive()
                return pdfium.getText(i)
            },
            getText: async i => {
                assertAlive()
                return pdfium.getText(i)
            },
            getLinks: async i => {
                assertAlive()
                return pdfium.getLinks(i)
            },
            getAnnotations: async i => {
                assertAlive()
                return pdfium.getAnnotations(i)
            },
        }
        registration = { markDestroyed }
        liveBooks.add(registration)
        return book
    } catch (err) {
        invalidateLiveBooks()
        markDestroyed()
        try { await pdfium.destroy() } catch { /* already closed */ }
        throw err
    }
}
