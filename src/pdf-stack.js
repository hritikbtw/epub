import { Overlayer } from '../vendor/foliate-js/overlayer.js?v=pdfdom1'

// First-class PDF surface: a single scroll container holding one
// main-DOM <section> per PDF page (canvas + TextLayer + AnnotationLayer
// + highlight SVG). This replaces the old per-page blob:iframe path.
//
// It implements the same surface interface as ContinuousScroller
// (open/goTo/goToFraction/updateStyles/addAnnotation/deleteAnnotation/
// deselect/destroy + currentBookIndex/currentCfi) so ReaderController can
// route progress, TOC, selection, lookups, bookmarks and settings to
// either surface. EPUB books never use this class.
//
// Geometry: each page is fit to the column width (the pdfPageWidth preset)
// times a single zoom multiplier (`zoom`, currently 1; pinch zoom will
// raise it later without changing the page model). Pages never share a
// stack-wide scale derived from the widest page.
//
// Height stabilization: page 1's dimensions seed every placeholder. The
// remaining dimensions are discovered in the background with bounded
// concurrency (#DISCOVERY_CONCURRENCY); when a real height replaces an
// estimate for a page above the viewport, scrollTop is compensated by
// the delta so the reading position does not jump.

const PDF_WIDTH_PRESETS = {
    narrow: '720px',
    medium: '980px',
    wide: '1240px',
}

const DISCOVERY_CONCURRENCY = 4
const FALLBACK_DIMS = { width: 612, height: 792, rotation: 0 }

const debounce = (fn, wait = 120) => {
    let t
    return (...args) => {
        clearTimeout(t)
        t = setTimeout(() => fn(...args), wait)
    }
}

const fitNameOf = dest => {
    const fit = dest?.[1]
    if (typeof fit === 'string') return fit.replace(/^\//, '')
    return fit?.name ?? ''
}

// Vertical offset (from the page top, in points at scale 1) implied by a
// PDF destination's fit parameters, or null when it carries no Y position.
const destTopPoints = dest => {
    if (!Array.isArray(dest) || dest.length < 3) return null
    const fit = fitNameOf(dest)
    if (fit === 'XYZ' || fit === 'FitH' || fit === 'FitBH') {
        const top = dest[3] ?? dest[2]
        return typeof top === 'number' && Number.isFinite(top) ? top : null
    }
    return null
}

export class PdfPageStack {
    #container
    #view
    #settings
    #callbacks
    // [{ index, sectionEl, pageEl, canvas, textLayerEl, annotationEl,
    //    overlayer, textLayer, renderTask, dims, rendered, rendering, token,
    //    lastScale }]
    #pages = []
    #column = null
    #observer = null
    #resizeObs = null
    #scrollHandler = null
    #resizeHandler = null
    #clickHandler = null
    #contextMenuHandler = null
    #selectHandler = null
    #isProgrammaticScroll = false
    #currentBookIndex = 0
    #currentCfi = null
    #destroyed = false
    #positioned = false
    #zoom = 1
    #lastColumnWidth = 0
    #lastDpr = 0
    #baseWidth = 0
    #gapPx = 22

    constructor(containerEl, view, settings, callbacks) {
        this.#container = containerEl
        this.#view = view
        this.#settings = settings
        this.#callbacks = callbacks
    }

    get currentBookIndex() {
        return this.#currentBookIndex
    }

    get currentCfi() {
        return this.#currentCfi
    }

    // Settable zoom multiplier for the future pinch-zoom phase. Phase 1
    // keeps it at 1 (fit to the pdfPageWidth column); everything below is
    // expressed in terms of it so zoom can be added without a rewrite.
    setZoom(zoom) {
        const next = Math.max(0.25, zoom || 1)
        if (next === this.#zoom) return
        this.#zoom = next
        this.#applyColumnWidth()
        this.#relayout()
    }

    async open(startTarget = null) {
        const book = this.#view.book
        this.#container.classList.add('is-pdf')
        this.#container.replaceChildren()

        const column = document.createElement('div')
        column.className = 'pdf-stack-column'
        this.#column = column
        this.#applyColumnWidth()
        this.#container.append(column)

        // Seed placeholder geometry from page 1, then build the stack.
        // Rendering of the first visible page starts immediately after.
        let firstDims = FALLBACK_DIMS
        try {
            firstDims = await book.getPageDims(0)
        } catch { /* keep fallback Letter aspect */ }
        if (this.#destroyed) return

        const pageCount = book.pageCount || book.sections?.length || 0
        this.#pages = Array.from({ length: pageCount }, (_, index) => {
            const sectionEl = document.createElement('section')
            sectionEl.className = 'pdf-page-section'
            sectionEl.dataset.bookIndex = String(index)
            sectionEl.setAttribute('aria-label', `Page ${index + 1}`)

            const pageEl = document.createElement('div')
            pageEl.className = 'pdf-page'
            pageEl.dataset.pageIndex = String(index)
            const canvas = document.createElement('canvas')
            canvas.className = 'pdf-canvas'
            const textLayerEl = document.createElement('div')
            textLayerEl.className = 'textLayer'
            const annotationEl = document.createElement('div')
            annotationEl.className = 'annotationLayer'
            const overlayer = new Overlayer()
            overlayer.element.classList.add('pdf-highlight-layer')
            pageEl.append(canvas, textLayerEl, annotationEl, overlayer.element)
            sectionEl.append(pageEl)
            column.append(sectionEl)

            return {
                index,
                sectionEl,
                pageEl,
                canvas,
                textLayerEl,
                annotationEl,
                overlayer,
                textLayer: null,
                renderTask: null,
                dims: index === 0 ? firstDims : null,
                estimatedDims: firstDims,
                rendered: false,
                rendering: null,
                token: 0,
                lastScale: 0,
            }
        })

        this.#gapPx = this.#measureGap()
        for (const entry of this.#pages) this.#applyEntrySize(entry)

        this.#observer = new IntersectionObserver(entries => {
            for (const io of entries) {
                const entry = this.#pages[parseInt(io.target.dataset.bookIndex, 10)]
                if (!entry || this.#destroyed) continue
                if (io.isIntersecting) {
                    this.#renderPage(entry).catch(err =>
                        console.warn(`PDF render failed for page ${entry.index + 1}`, err))
                } else {
                    // Canvases are large; keep only nearby pages rendered.
                    // The reserved height keeps the scroll position stable.
                    this.#unloadPage(entry)
                }
            }
        }, {
            root: this.#container,
            rootMargin: '1600px 0px',
            threshold: 0,
        })
        for (const entry of this.#pages) this.#observer.observe(entry.sectionEl)

        // Width changes (pdfPageWidth preset, sidebar, window resize) are
        // per-page fit-width changes; #relayout re-derives every height
        // synchronously and re-renders the live pages at the new scale.
        this.#resizeObs = new ResizeObserver(() => this.#relayout())
        this.#resizeObs.observe(column)

        this.#resizeHandler = () => this.#relayout()
        window.addEventListener('resize', this.#resizeHandler)

        const reportScroll = debounce(() => {
            if (this.#destroyed || this.#isProgrammaticScroll) return
            this.#emitProgressFromScroll()
        }, 90)
        this.#scrollHandler = () => {
            if (this.#destroyed) return
            this.#callbacks.onScrollStart?.()
            reportScroll()
        }
        this.#container.addEventListener('scroll', this.#scrollHandler, { passive: true })

        this.#bindContainerEvents()

        // Position at the resume/TOC target before background discovery
        // starts moving placeholders around.
        const resolved = startTarget != null
            ? await this.#resolveTarget(startTarget)
            : { index: 0 }
        const startEntry = this.#pages[resolved.index] || this.#pages[0]
        if (startEntry) {
            await this.#ensureDims(startEntry)
            this.#applyEntrySize(startEntry)
            await this.#renderPage(startEntry)
            // Neighbors render via the observer once positioned; kick the
            // next page now so an immediate scroll-down is already painted.
            const next = this.#pages[startEntry.index + 1]
            if (next) this.#renderPage(next).catch(() => {})
            await this.#scrollToEntry(startEntry, resolved.offsetPx || 0, false)
        }
        this.#positioned = true
        this.#emitProgressFromScroll()

        // Discover the rest of the geometry without blocking on it:
        // nearest pages first (they stabilize the visible scroll height),
        // bounded concurrency, and never blocking open/scroll.
        this.#discoverDims(startEntry?.index || 0)
            .then(() => {
                // Dimension corrections can adjust scrollTop; republish the
                // location so the chapter label matches the restored page.
                if (!this.#destroyed && this.#positioned) {
                    this.#emitProgressFromScroll()
                }
            })
            .catch(err => console.warn('PDF dimension discovery failed', err))
    }

    #presetWidth() {
        return PDF_WIDTH_PRESETS[this.#settings.pdfPageWidth]
            || PDF_WIDTH_PRESETS.medium
    }

    #applyColumnWidth() {
        if (!this.#column) return
        const preset = parseFloat(this.#presetWidth())
        const style = getComputedStyle(this.#container)
        const pad = (parseFloat(style.paddingLeft) || 0)
            + (parseFloat(style.paddingRight) || 0)
        const available = Math.max(240, this.#container.clientWidth - pad)
        this.#baseWidth = Math.min(preset, available)
        const width = this.#baseWidth * this.#zoom
        if (this.#zoom > 1.001) {
            // A zoomed page is wider than the stage; horizontal scrolling
            // lives on the stage, and the column carries the full width.
            this.#column.style.width = `${Math.round(width)}px`
            this.#column.style.maxWidth = 'none'
        } else {
            this.#column.style.width = ''
            this.#column.style.maxWidth = `${Math.round(this.#baseWidth)}px`
        }
    }

    #measureGap() {
        const el = this.#pages[0]?.sectionEl
        if (!el) return 22
        const gap = parseFloat(getComputedStyle(el).marginBottom)
        return Number.isFinite(gap) ? gap : 22
    }

    #columnWidth() {
        return this.#column?.clientWidth
            || (this.#baseWidth || parseFloat(this.#presetWidth())) * this.#zoom
    }

    // CSS size of a page at the current column width and zoom: strictly
    // per-page (its own aspect), never a stack-wide max-width scale.
    #cssSizeFor(entry) {
        const dims = entry.dims || entry.estimatedDims || FALLBACK_DIMS
        // #columnWidth() already includes the zoom multiplier. Multiplying
        // by #zoom here would make future pinch zoom scale quadratically.
        const width = this.#columnWidth()
        const height = width * (dims.height / dims.width)
        return { width, height, dims }
    }

    #cssHeight(entry) {
        return this.#cssSizeFor(entry).height
    }

    #applyEntrySize(entry) {
        const { width, height, dims } = this.#cssSizeFor(entry)
        entry.pageEl.style.width = `${Math.round(width)}px`
        entry.pageEl.style.height = `${Math.round(height)}px`
        // PDF.js layers size themselves from these custom properties.
        // `--scale-factor` is CSS px per default-user-space unit *before*
        // /UserUnit, so the two multiplied give the real text-layer scale.
        // dims.width is a scale-1 viewport width and therefore already
        // includes UserUnit; dividing it out keeps the total correct.
        entry.pageEl.style.setProperty('--scale-factor', String(width / dims.width))
        entry.pageEl.style.setProperty('--user-unit', String(dims.userUnit || 1))
        entry.pageEl.dataset.rotation = String(dims.rotation || 0)
        // Never stamp data-main-rotation here: PDF.js's viewer stylesheet
        // rotates every element carrying it, and the page box already has
        // rotated dimensions. The layers set the attribute themselves.
    }

    async #ensureDims(entry) {
        if (entry.dims) return entry.dims
        try {
            entry.dims = await this.#view.book.getPageDims(entry.index)
        } catch {
            entry.dims = entry.estimatedDims || FALLBACK_DIMS
        }
        return entry.dims
    }

    async #discoverDims(nearIndex) {
        const pending = this.#pages
            .filter(entry => !entry.dims)
            .map(entry => entry.index)
            .sort((a, b) => Math.abs(a - nearIndex) - Math.abs(b - nearIndex))
        let cursor = 0
        const worker = async () => {
            while (!this.#destroyed && cursor < pending.length) {
                const index = pending[cursor++]
                const entry = this.#pages[index]
                if (!entry || entry.dims) continue
                let dims
                try {
                    dims = await this.#view.book.getPageDims(index)
                } catch {
                    continue
                }
                if (this.#destroyed || !dims) continue
                this.#applyDiscoveredDims(entry, dims)
            }
        }
        const workers = Array.from(
            { length: Math.min(DISCOVERY_CONCURRENCY, pending.length) },
            () => worker())
        await Promise.all(workers)
    }

    #applyDiscoveredDims(entry, dims) {
        const container = this.#container
        // Where is this page relative to the viewport top, in container
        // coordinates? Pages ending above it must be compensated if their
        // reserved height was wrong.
        const beforeTop = this.#entryTop(entry)
        const beforeHeight = this.#cssHeight(entry)
        const scrollTop = container.scrollTop

        entry.dims = dims
        // Keep the foliate section stub's geometry honest for progress.
        const section = this.#view.book.sections?.[entry.index]
        if (section) section.size = Math.round(1000 * dims.height / dims.width)
        this.#applyEntrySize(entry)
        if (entry.rendered || entry.rendering) {
            // The bitmap was rendered at the estimated aspect's scale (or
            // is still rendering at it); re-render at the real one.
            this.#renderPage(entry, { force: true }).catch(() => {})
        }

        if (!this.#positioned || this.#destroyed) return
        const delta = this.#cssHeight(entry) - beforeHeight
        if (delta && beforeTop + beforeHeight <= scrollTop + 1) {
            container.scrollTop = scrollTop + delta
        }
    }

    // Top of a page section in scroll-container coordinates.
    #entryTop(entry) {
        const containerRect = this.#container.getBoundingClientRect()
        const rect = entry.sectionEl.getBoundingClientRect()
        return rect.top - containerRect.top + this.#container.scrollTop
    }

    #relayout() {
        if (this.#destroyed || !this.#column || !this.#pages.length) return
        this.#applyColumnWidth()
        const width = this.#column.clientWidth
        const dpr = devicePixelRatio || 1
        const gap = this.#measureGap()
        const gapChanged = gap !== this.#gapPx
        this.#gapPx = gap
        if (!width) return
        if (Math.abs(width - this.#lastColumnWidth) < 0.5
            && dpr === this.#lastDpr && !gapChanged) return

        // Preserve the reading anchor while every height rescales.
        const anchor = this.#positioned ? this.#captureAnchor() : null
        this.#lastColumnWidth = width
        this.#lastDpr = dpr

        const rendered = []
        for (const entry of this.#pages) {
            this.#applyEntrySize(entry)
            // In-flight renders are re-run after they settle so a width
            // change cannot leave a page painted at the old scale.
            if (entry.rendered || entry.rendering) rendered.push(entry)
        }
        if (anchor) this.#restoreAnchor(anchor)
        for (const entry of rendered) {
            this.#renderPage(entry, { force: true }).catch(() =>
                console.warn(`PDF re-render failed for page ${entry.index + 1}`))
        }
        if (this.#positioned) this.#emitProgressFromScroll()
    }

    #captureAnchor() {
        const scrollTop = this.#container.scrollTop
        for (const entry of this.#pages) {
            const top = this.#entryTop(entry)
            const height = Math.max(1, entry.sectionEl.offsetHeight)
            if (top + height >= scrollTop) {
                return { index: entry.index, ratio: (scrollTop - top) / height }
            }
        }
        const last = this.#pages[this.#pages.length - 1]
        return last ? { index: last.index, ratio: 1 } : null
    }

    #restoreAnchor(anchor) {
        const entry = this.#pages[anchor.index]
        if (!entry) return
        const top = this.#entryTop(entry)
        const height = Math.max(1, entry.sectionEl.offsetHeight)
        this.#container.scrollTop = Math.max(0, top + anchor.ratio * height)
    }

    #makeLinkService() {
        const stack = this
        return {
            // Never a navigable URL in the main document: internal link
            // onclick handlers return false and route via goToDestination,
            // and the container click handler intercepts everything else.
            getAnchorUrl: () => '#pdf-link',
            getDestinationHash: dest => JSON.stringify(dest),
            addLinkAttributes: (link, url) => {
                // `url` here is an actual URI from a /URI annotation.
                // Only http(s)/mailto links may leave the app; a
                // javascript:/data: URI stays inert (and is never
                // confirmed/opened by the click handler below).
                link.href = /^(?:https?:|mailto:|#page=)/i.test(url)
                    ? url : '#pdf-link'
                if (/^(?:https?:|mailto:)/i.test(url)) {
                    link.dataset.pdfExternal = 'true'
                    link.target = '_blank'
                    link.rel = 'noopener noreferrer'
                }
            },
            executeNamedAction: action => {
                // Named actions carry no parameters in PDF.js's API;
                // handle the navigation ones, ignore the rest honestly.
                const current = stack.#currentBookIndex
                if (action === 'NextPage') stack.goTo(current + 1).catch(() => {})
                else if (action === 'PrevPage') stack.goTo(current - 1).catch(() => {})
                else if (action === 'FirstPage') stack.goTo(0).catch(() => {})
                else if (action === 'LastPage') {
                    stack.goTo(stack.#pages.length - 1).catch(() => {})
                }
            },
            // Optional content group state changes have no reader UI here.
            executeSetOCGState: () => {},
            goToDestination: dest => {
                stack.goTo(dest).catch(err =>
                    console.warn('PDF internal link failed', err))
            },
        }
    }

    async #renderPage(entry, { force = false } = {}) {
        if (this.#destroyed || !entry) return entry
        if (entry.rendering) {
            // Never render one canvas twice at once; a forced re-render
            // (new width/aspect) chains after the in-flight one settles.
            if (!force) return entry.rendering
            return entry.rendering.then(() =>
                this.#destroyed ? entry : this.#renderPage(entry, { force: true }))
        }
        if (entry.rendered && !force) return entry

        const token = ++entry.token
        const stale = () => this.#destroyed || entry.token !== token

        entry.rendering = (async () => {
            try {
                const book = this.#view.book
                await this.#ensureDims(entry)
                if (stale()) return entry
                const page = await book.getPage(entry.index)
                if (stale()) return entry

                // pageEl already carries the current column width and zoom.
                // Do not multiply by #zoom here: the column itself grows when
                // pinch zoom lands.
                const targetWidth = entry.pageEl.clientWidth
                    || this.#cssSizeFor(entry).width
                const dims = entry.dims
                const cssScale = targetWidth / dims.width
                const viewport = page.getViewport({ scale: cssScale })
                // Keep HiDPI text sharp without exceeding a safe canvas area.
                // A fixed 2x cap made 3x phones softer than the old renderer.
                const pixelCap = Math.sqrt(16_777_216 / Math.max(1, viewport.width * viewport.height))
                const outputScale = Math.min(devicePixelRatio || 1, 4, pixelCap)
                const renderViewport = page.getViewport({
                    scale: cssScale * outputScale,
                })

                // Size the page box before PDF.js measures custom props.
                // (Rotation is already baked into the viewport: PDF.js
                // swaps width/height and rotates glyphs/layers.)
                this.#applyEntrySize(entry)
                entry.pageEl.dataset.rotation = String(viewport.rotation || 0)

                const { canvas } = entry
                canvas.width = Math.ceil(renderViewport.width)
                canvas.height = Math.ceil(renderViewport.height)
                canvas.style.width = `${viewport.width}px`
                canvas.style.height = `${viewport.height}px`
                const canvasContext = canvas.getContext('2d')
                const task = page.render({ canvasContext, viewport: renderViewport })
                entry.renderTask = task
                await task.promise
                if (stale()) return entry

                const pdfjsLib = globalThis.pdfjsLib
                entry.textLayerEl.replaceChildren()
                const textLayer = new pdfjsLib.TextLayer({
                    textContentSource: await page.streamTextContent(),
                    container: entry.textLayerEl,
                    viewport,
                })
                entry.textLayer = textLayer
                await textLayer.render()
                if (stale()) { textLayer.cancel?.(); return entry }

                // Mirror the old iframe fix-up: a trailing endOfContent
                // lets selection extend to the bottom of the text layer.
                const endOfContent = document.createElement('div')
                endOfContent.className = 'endOfContent'
                entry.textLayerEl.append(endOfContent)
                entry.textLayerEl.onpointerdown = () =>
                    entry.textLayerEl.classList.add('selecting')
                entry.textLayerEl.onpointerup = () =>
                    entry.textLayerEl.classList.remove('selecting')

                entry.annotationEl.replaceChildren()
                await new pdfjsLib.AnnotationLayer({
                    page,
                    viewport,
                    div: entry.annotationEl,
                    linkService: this.#makeLinkService(),
                    // One shared storage per document (not per page render).
                    annotationStorage: book.pdf?.annotationStorage,
                }).render({ annotations: await page.getAnnotations() })
                if (stale()) return entry

                entry.rendered = true
                entry.lastScale = cssScale * outputScale
                return entry
            } catch (err) {
                if (!stale()) {
                    console.warn(`PDF render failed for page ${entry.index + 1}`, err)
                }
                return entry
            } finally {
                // Only the render that still owns the entry may clear its
                // bookkeeping; a stale render must not clobber a newer one.
                if (entry.token === token) {
                    entry.rendering = null
                    entry.renderTask = null
                }
            }
        })()
        return entry.rendering
    }

    #unloadPage(entry) {
        if (!entry.rendered && !entry.rendering) return
        entry.token++
        try { entry.renderTask?.cancel() } catch { /* already settled */ }
        try { entry.textLayer?.cancel() } catch { /* already settled */ }
        entry.renderTask = null
        entry.textLayer = null
        entry.rendering = null
        entry.rendered = false
        entry.canvas.width = 0
        entry.canvas.height = 0
        entry.textLayerEl.replaceChildren()
        entry.annotationEl.replaceChildren()
        // Reserved height (pageEl explicit size) is kept, so scroll stays.
    }

    async #resolveTarget(target) {
        const book = this.#view.book
        const clampIndex = index =>
            Math.max(0, Math.min(this.#pages.length - 1, index))

        if (target == null) return { index: this.#currentBookIndex }
        if (typeof target === 'number') return { index: clampIndex(target) }

        if (Array.isArray(target)) {
            const resolved = await book.resolveDestination(target)
            if (resolved) {
                const entry = this.#pages[resolved.index]
                // Destination offsets are in page points; discover the
                // real aspect before converting one to a pixel offset.
                if (entry) await this.#ensureDims(entry)
                return this.#withDestOffset(resolved)
            }
            return { index: this.#currentBookIndex }
        }

        if (typeof target === 'object' && typeof target.fraction === 'number') {
            const frac = Math.max(0, Math.min(1, target.fraction))
            const total = this.#totalHeight()
            let acc = 0
            for (const entry of this.#pages) {
                const height = this.#slotHeight(entry)
                if (frac * total <= acc + height || entry === this.#pages[this.#pages.length - 1]) {
                    const local = total
                        ? (frac * total - acc) / Math.max(1, this.#cssHeight(entry))
                        : 0
                    return {
                        index: entry.index,
                        offsetPx: Math.max(0, Math.min(1, local)) * height,
                    }
                }
                acc += height
            }
            return { index: 0 }
        }

        if (typeof target === 'string') {
            // EPUBCFI-style resume strings from earlier builds: the fake
            // spine index still identifies the page even when the CFI has
            // intra-page parts pointing at an old text layer. Guard the
            // parse so a TOC JSON dest string cannot be mistaken for one.
            if (/^\s*epubcfi\(/i.test(target)) {
                try {
                    const resolved = this.#view.resolveCFI?.(target)
                    if (resolved && typeof resolved.index === 'number'
                        && this.#pages[resolved.index]) {
                        return { index: resolved.index }
                    }
                } catch { /* fall through to destination resolution */ }
            }

            // TOC destinations and named destinations are JSON/array refs.
            try {
                const resolved = await book.resolveDestination(target)
                if (resolved) {
                    const entry = this.#pages[resolved.index]
                    if (entry) await this.#ensureDims(entry)
                    return this.#withDestOffset(resolved)
                }
            } catch { /* fall through */ }

            try {
                const resolved = await this.#view.resolveNavigation(target)
                if (resolved && typeof resolved.index === 'number') {
                    return { index: clampIndex(resolved.index) }
                }
            } catch { /* unresolved target: stay put */ }
            return { index: this.#currentBookIndex }
        }

        return { index: this.#currentBookIndex }
    }

    #withDestOffset({ index, dest }) {
        const entry = this.#pages[index]
        if (!entry) return { index: this.#currentBookIndex }
        const topPoints = destTopPoints(dest)
        if (topPoints == null) return { index }
        const dims = entry.dims || entry.estimatedDims || FALLBACK_DIMS
        // Destination coordinates are in default user space; /UserUnit
        // scales that space but is already baked into dims.height.
        const rawHeight = dims.height / (dims.userUnit || 1)
        const ratio = Math.max(0, Math.min(1, 1 - topPoints / rawHeight))
        return { index, offsetPx: ratio * this.#cssHeight(entry) }
    }

    // Page height plus the section gap from styles.css (.pdf-page-section
    // margin-bottom), so fraction math matches the real scroll length.
    #slotHeight(entry) {
        return this.#cssHeight(entry) + this.#gapPx
    }

    #totalHeight() {
        return this.#pages.reduce((sum, entry) => sum + this.#slotHeight(entry), 0)
    }

    async #scrollToEntry(entry, offsetPx = 0, smooth = false) {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        if (this.#destroyed) return
        const top = this.#entryTop(entry) + Math.max(0, offsetPx || 0) - 8
        this.#container.scrollTo({
            top: Math.max(0, top),
            behavior: smooth ? 'smooth' : 'auto',
        })
        this.#currentBookIndex = entry.index
    }

    async goTo(target, smooth = false) {
        if (this.#destroyed) return
        const resolved = await this.#resolveTarget(target)
        const entry = this.#pages[resolved.index] || this.#pages[0]
        if (!entry) return

        this.#isProgrammaticScroll = true
        try {
            await this.#ensureDims(entry)
            this.#applyEntrySize(entry)
            await this.#renderPage(entry)
            const prev = this.#pages[entry.index - 1]
            const next = this.#pages[entry.index + 1]
            if (prev) this.#renderPage(prev).catch(() => {})
            if (next) this.#renderPage(next).catch(() => {})
            await this.#scrollToEntry(entry, resolved.offsetPx || 0, smooth)
        } finally {
            setTimeout(() => {
                this.#isProgrammaticScroll = false
                if (!this.#destroyed) this.#emitProgressFromScroll()
            }, smooth ? 380 : 100)
        }
    }

    async goToFraction(frac) {
        return this.goTo({ fraction: frac }, false)
    }

    #pageEntryForNode(node) {
        const el = node?.nodeType === 1 ? node : node?.parentElement
        const pageEl = el?.closest?.('.pdf-page')
        if (!pageEl) return null
        return this.#pages[parseInt(pageEl.dataset.pageIndex, 10)] || null
    }

    #bindContainerEvents() {
        const container = this.#container

        const reportSelection = () => {
            requestAnimationFrame(() => {
                if (this.#destroyed) return
                const sel = document.getSelection()
                if (!sel || sel.isCollapsed || !sel.rangeCount) {
                    this.#callbacks.onSelectionCleared?.()
                    return
                }
                const text = sel.toString().replace(/\s+/g, ' ').trim()
                if (!text) {
                    this.#callbacks.onSelectionCleared?.()
                    return
                }
                const range = sel.getRangeAt(0).cloneRange()
                const entry = this.#pageEntryForNode(range.startContainer)
                if (!entry) {
                    this.#callbacks.onSelectionCleared?.()
                    return
                }
                let cfi = null
                try { cfi = this.#view.getCFI(entry.index, range) } catch { /* page CFI below */ }
                if (!cfi) {
                    try { cfi = this.#view.getCFI(entry.index) } catch { /* remain null */ }
                }
                this.#callbacks.onSelection?.({
                    text,
                    cfi,
                    range,
                    doc: document,
                    index: entry.index,
                })
            })
        }

        this.#selectHandler = e => {
            if (e.type === 'touchend') setTimeout(reportSelection, 60)
            else reportSelection()
        }
        container.addEventListener('mouseup', this.#selectHandler)
        container.addEventListener('touchend', this.#selectHandler)

        this.#contextMenuHandler = e => {
            const sel = document.getSelection()
            const text = sel?.toString().replace(/\s+/g, ' ').trim() || ''
            if (!sel || sel.isCollapsed || !text) return
            if (!this.#pageEntryForNode(sel.getRangeAt(0).startContainer)) return
            e.preventDefault()
            reportSelection()
        }
        container.addEventListener('contextmenu', this.#contextMenuHandler)

        // Capture-phase link interception: in the main document an
        // unhandled anchor would navigate the whole app away. External
        // links confirm in a new tab (mirroring EPUB), internal PDF
        // destinations route through the linkService goToDestination
        // (whose onclick returns false), and `#page=` hashes jump.
        this.#clickHandler = e => {
            const a = e.target.closest?.('a[href]')
            if (a && a.closest('.pdf-page')) {
                e.preventDefault()
                const href = a.getAttribute('href') || ''
                if (a.dataset.pdfExternal === 'true'
                    || /^(?:https?:|mailto:)/i.test(href)) {
                    // External targets leave the reader; stop the event so
                    // no other click handler treats it as a page click.
                    e.stopPropagation()
                    if (confirm(`Open external link?\n${href}`)) {
                        window.open(href, '_blank', 'noopener,noreferrer')
                    }
                    return
                }
                const pageMatch = href.match(/^#page=(\d+)/)
                if (pageMatch) {
                    e.stopPropagation()
                    this.goTo(parseInt(pageMatch[1], 10) - 1).catch(() => {})
                    return
                }
                // Internal destination / named action / attachment links:
                // do NOT stop propagation. Their PDF.js onclick handler
                // (goToDestination, executeNamedAction, attachment open)
                // only runs in the target phase; navigation itself is
                // already prevented here.
                return
            }

            const sel = document.getSelection()
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
            this.#callbacks.onPageClick?.(e)
        }
        container.addEventListener('click', this.#clickHandler, true)

        // NOTE: no keydown forwarding here. Page events are in the main
        // document, so ReaderController's document keydown listener (and
        // its continuous-scroll handling) already receives them.
    }

    updateStyles(settings) {
        this.#settings = settings
        this.#applyColumnWidth()
        // The column ResizeObserver fires on the width change and
        // re-derives per-page sizes; call directly in case max-width
        // did not change the used width (e.g. window already narrower).
        this.#relayout()
    }

    // Custom highlights are not supported for PDFs in this phase (Reader
    // blocks their creation instead of saving unresolvable CFIs), so the
    // per-page highlight SVGs stay empty and these are honest no-ops.
    addAnnotation() {
        return false
    }

    deleteAnnotation(cfi) {
        if (!cfi) return
        for (const entry of this.#pages) {
            try { entry.overlayer?.remove(cfi) } catch { /* ignore */ }
        }
    }

    deselect() {
        try { document.getSelection()?.removeAllRanges() } catch { /* ignore */ }
    }

    #emitProgressFromScroll() {
        if (!this.#pages.length || this.#destroyed) return
        const scrollTop = this.#container.scrollTop
        const probeY = scrollTop + 100

        let active = this.#pages[0]
        let activeTop = this.#entryTop(active)
        for (const entry of this.#pages) {
            const top = this.#entryTop(entry)
            if (top <= probeY) {
                active = entry
                activeTop = top
            } else break
        }

        const total = Math.max(1, this.#totalHeight())
        let before = 0
        for (const entry of this.#pages) {
            if (entry.index >= active.index) break
            before += this.#slotHeight(entry)
        }
        const activeHeight = Math.max(1, this.#cssHeight(active))
        const localFrac = Math.max(0, Math.min(1, (probeY - activeTop) / activeHeight))
        const fraction = (before + localFrac * activeHeight) / total

        this.#currentBookIndex = active.index

        // Page-level CFI (fake spine index), refined by the text under
        // the probe line when PDF.js has rendered it, so resume and
        // bookmarks keep intra-page precision like the iframe path did.
        let cfi = null
        try { cfi = this.#view.getCFI(active.index) } catch { /* ignore */ }
        try {
            const containerRect = this.#container.getBoundingClientRect()
            const x = containerRect.left + containerRect.width / 2
            const y = containerRect.top + 100
            const range = document.caretRangeFromPoint?.(x, y)
            if (range && this.#pageEntryForNode(range.startContainer) === active) {
                const exact = this.#view.getCFI(active.index, range)
                if (exact) cfi = exact
            }
        } catch { /* fall back to the page CFI */ }
        this.#currentCfi = cfi

        let tocItem = null
        let pageItem = null
        try {
            const progress = this.#view.getProgressOf?.(active.index) || {}
            tocItem = progress.tocItem
            pageItem = progress.pageItem
        } catch { /* no outline progress available */ }

        this.#callbacks.onRelocate?.({
            fraction: Math.max(0, Math.min(1, fraction)),
            tocItem,
            pageItem,
            cfi,
            index: active.index,
            sectionPos: active.index,
            sectionCount: this.#pages.length,
        })
    }

    destroy() {
        this.#destroyed = true
        this.#observer?.disconnect()
        this.#observer = null
        this.#resizeObs?.disconnect()
        this.#resizeObs = null
        if (this.#scrollHandler) {
            this.#container.removeEventListener('scroll', this.#scrollHandler)
            this.#scrollHandler = null
        }
        if (this.#resizeHandler) {
            window.removeEventListener('resize', this.#resizeHandler)
            this.#resizeHandler = null
        }
        if (this.#selectHandler) {
            this.#container.removeEventListener('mouseup', this.#selectHandler)
            this.#container.removeEventListener('touchend', this.#selectHandler)
            this.#selectHandler = null
        }
        if (this.#contextMenuHandler) {
            this.#container.removeEventListener('contextmenu', this.#contextMenuHandler)
            this.#contextMenuHandler = null
        }
        if (this.#clickHandler) {
            this.#container.removeEventListener('click', this.#clickHandler, true)
            this.#clickHandler = null
        }
        for (const entry of this.#pages) {
            entry.token++
            try { entry.renderTask?.cancel() } catch { /* already settled */ }
            try { entry.textLayer?.cancel() } catch { /* already settled */ }
        }
        this.#pages = []
        this.#column = null
        this.#container.replaceChildren()
    }
}
