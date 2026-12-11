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
// times a single zoom multiplier (`zoom`, 1..5, driven by pinch). Pages
// never share a stack-wide scale derived from the widest page.
//
// Pinch: a PDF.js TouchManager on the stage helps suppress the gestures
// it knows about, but this class owns the gesture lifecycle itself with
// capture-phase touch listeners (client-space midpoint/distance,
// touchend commits, touchcancel cancels) so a commit never depends on
// the manager alone having seen the two-finger start or not mistaking
// a cancellation for an end. Movement is previewed with a CSS transform
// on the visible page boxes and committed once on pinch end, when
// page/column geometry, focal scroll and canvases are updated together.
//
// Sharpness at high zoom: a full-page canvas backing store is capped
// (PIXEL_CAP below), so past ~3.7x at DPR 1 a 980px-wide page would be
// upscaled and visibly soft. The visible region is therefore re-rendered
// into a sharp overlay canvas (#renderSharpClip) on top of the capped
// base canvas whenever the full page does not fit the cap at the device
// pixel ratio. Rotated pages and viewports so large that even the
// visible region exceeds the sharp cap keep the capped rendering.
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

const ZOOM_MIN = 1
const ZOOM_MAX = 5
// Our own dead-band: this PDF.js bundle exposes
// MIN_TOUCH_DISTANCE_TO_PINCH as an instance getter but reads it as a
// static inside TouchManager (#onTouchMove), so the built-in guard is
// `Math.abs(delta) <= undefined` and never fires. Without a replacement,
// one device pixel of finger jitter starts a pinch. Once crossed, the
// gesture rebases at the activation distance (the semantics the
// vendor's incremental pinch callback intends), so activation itself
// never pops the preview scale. See #updatePinchZoom.
const PINCH_DEAD_BAND = 8
// Pages this close to the viewport get the CSS transform preview.
const PINCH_PREVIEW_MARGIN = 320
// Full-page canvas backing-store cap (the original Phase 1 limit).
const PIXEL_CAP = 16_777_216
// When a full page does not fit PIXEL_CAP at the device pixel ratio,
// the base canvas is rendered under a smaller cap and the visible
// region gets a sharp overlay capped here instead, bounding the extra
// memory of the second canvas.
const BASE_FALLBACK_CAP = 8_388_608
const SHARP_PIXEL_CAP = 10_485_760
// How far past the viewport a sharp clip is rendered, tried in order
// until the clip fits SHARP_PIXEL_CAP at the desired output scale.
const SHARP_CLIP_MARGINS = [640, 360, 180, 0]
// Retention window around the viewport (matches the observer's
// rootMargin). Rendered pages outside it are unloaded synchronously on
// zoom commits and debounced scrolls, not whenever the observer's
// callback happens to run.
const RETENTION_MARGIN = 1700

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
    // [{ index, sectionEl, pageEl, canvas, sharpCanvas, clip, clipCapable,
    //    clipToken, clipTask, clipRendering, textLayerEl, annotationEl,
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
    #touchManager = null
    #touchAbort = null
    #pinchStartHandler = null
    #pinchMoveHandler = null
    #pinch = null
    #pinchHoldUntil = 0
    #zoomBadge = null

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

    get zoom() {
        return this.#zoom
    }

    // Programmatic zoom, used by pinch's commit and available to tests or
    // future zoom controls. The page fraction under the viewport centre
    // stays under the centre; min 1 (fit-width) and max 5.
    setZoom(zoom) {
        const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(zoom) || 1))
        if (Math.abs(next - this.#zoom) < 0.001) return
        // A preview transform would corrupt the focal capture below
        // (rects are scaled) and double-scale the committed layout.
        if (this.#pinch) this.#cancelPinch()
        this.#commitZoom(next, this.#focalAtViewportCenter())
    }

    // True briefly around a pinch gesture/commit. The reader uses this
    // to freeze its header auto-hide: committing a zoom sets scrollTop,
    // which would otherwise hide the header (shifting the stage by the
    // header height) moments after the fingers lift.
    isPinchUiHeld() {
        return Date.now() < this.#pinchHoldUntil
    }

    #holdPinchUi() {
        this.#pinchHoldUntil = Date.now() + 1200
    }

    async open(startTarget = null) {
        const book = this.#view.book
        // A fresh surface always starts at fit-width; a previous book's
        // zoom (or a pinch in flight across a re-open) must not leak in.
        if (this.#pinch) this.#cancelPinch()
        this.#zoom = 1
        this.#zoomBadge = null
        this.#container.classList.add('is-pdf')
        this.#container.replaceChildren()
        // A previous zoomed session may have left the stage scrolled
        // sideways; a new surface always starts at fit-width, x = 0.
        this.#container.scrollLeft = 0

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
            // Sharp visible-region overlay, shown only when the full-page
            // canvas had to be capped below the device pixel ratio (see
            // #renderSharpClip). Hidden while (re)rendering so the capped
            // base canvas underneath shows through instead of a stale or
            // blank region.
            const sharpCanvas = document.createElement('canvas')
            sharpCanvas.className = 'pdf-canvas pdf-canvas-sharp'
            sharpCanvas.style.visibility = 'hidden'
            const textLayerEl = document.createElement('div')
            textLayerEl.className = 'textLayer'
            const annotationEl = document.createElement('div')
            annotationEl.className = 'annotationLayer'
            const overlayer = new Overlayer()
            overlayer.element.classList.add('pdf-highlight-layer')
            pageEl.append(canvas, sharpCanvas, textLayerEl, annotationEl, overlayer.element)
            sectionEl.append(pageEl)
            column.append(sectionEl)

            return {
                index,
                sectionEl,
                pageEl,
                canvas,
                sharpCanvas,
                clip: null,
                clipCapable: false,
                clipToken: 0,
                clipTask: null,
                clipRendering: null,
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
            // Free far canvases promptly after fast scrolls and keep the
            // sharp overlay covering the visible region at high zoom.
            // Both are no-ops while a pinch preview is transforming.
            this.#retainNearViewport()
            this.#ensureSharpClips()
            this.#emitProgressFromScroll()
        }, 90)
        this.#scrollHandler = () => {
            if (this.#destroyed) return
            this.#callbacks.onScrollStart?.()
            reportScroll()
        }
        this.#container.addEventListener('scroll', this.#scrollHandler, { passive: true })

        this.#bindContainerEvents()
        this.#bindPinchZoom()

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
        if (this.#zoom > 1) {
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

    #hideSharp(entry) {
        if (entry.sharpCanvas) entry.sharpCanvas.style.visibility = 'hidden'
        entry.clip = null
    }

    #applyEntrySize(entry) {
        // The page box is about to change size; any sharp clip rendered
        // for the old box would be misaligned until its re-render lands.
        this.#hideSharp(entry)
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
        // Check for an actual change BEFORE touching any gesture: a
        // zoom commit claims the new width in advance, so the column's
        // ResizeObserver (and any no-op relayout) fires during the next
        // pinch with unchanged metrics and must not cancel it.
        if (Math.abs(width - this.#lastColumnWidth) < 0.5
            && dpr === this.#lastDpr && !gapChanged) return
        // A real layout change (window resize, preset, sidebar) invalidates
        // the gesture's client-space snapshot; drop the preview instead of
        // committing stale focal geometry.
        if (this.#pinch) this.#cancelPinch()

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
        // Supersede any in-flight sharp-clip render for this entry. Clear
        // the promise slot too: the cancelled render's finally block is
        // token-guarded and will not clear it (or a newer one) itself.
        entry.clipToken++
        try { entry.clipTask?.cancel() } catch { /* already settled */ }
        entry.clipTask = null
        entry.clipRendering = null
        this.#hideSharp(entry)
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
                const fullArea = Math.max(1, viewport.width * viewport.height)
                const desiredOutput = Math.min(devicePixelRatio || 1, 4)
                const pixelCap = Math.sqrt(PIXEL_CAP / fullArea)
                const fullOutput = Math.min(desiredOutput, pixelCap)
                // The full page fits the cap at device resolution: render
                // it there and no sharp overlay is needed. Past that the
                // capped base would be upscaled soft, so render the base
                // smaller and cover the visible region with a sharp clip
                // (unrotated pages only; the offset/clip mapping for
                // rotated viewports is not the same translation).
                const clipCapable = fullOutput < desiredOutput - 1e-6
                    && !(viewport.rotation % 360)
                const outputScale = clipCapable
                    ? Math.min(desiredOutput, Math.sqrt(BASE_FALLBACK_CAP / fullArea))
                    : fullOutput
                entry.clipCapable = clipCapable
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

                if (clipCapable) {
                    await this.#renderSharpClip(entry, page, cssScale, token)
                    if (stale()) return entry
                } else {
                    this.#hideSharp(entry)
                }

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

    // Page-local rectangle (CSS px) to render sharply: the viewport
    // expanded by the largest margin whose backing store fits
    // SHARP_PIXEL_CAP at the desired output scale. Falls back to the
    // bare viewport intersection (with a reduced scale if even that
    // exceeds the cap) rather than no clip at all.
    #desiredClip(entry, desiredOutput) {
        const container = this.#container
        const pageRect = entry.pageEl.getBoundingClientRect()
        const contRect = container.getBoundingClientRect()
        const cssW = entry.pageEl.clientWidth
        const cssH = entry.pageEl.clientHeight
        if (!cssW || !cssH || !pageRect.width || !pageRect.height) return null
        const clampX = x => Math.max(0, Math.min(cssW, x))
        const clampY = y => Math.max(0, Math.min(cssH, y))
        let bare = null
        for (const margin of SHARP_CLIP_MARGINS) {
            const x0 = Math.floor(clampX(contRect.left - margin - pageRect.left))
            const x1 = Math.ceil(clampX(contRect.right + margin - pageRect.left))
            const y0 = Math.floor(clampY(contRect.top - margin - pageRect.top))
            const y1 = Math.ceil(clampY(contRect.bottom + margin - pageRect.top))
            const w = x1 - x0
            const h = y1 - y0
            if (w <= 0 || h <= 0) return null
            const clip = { x: x0, y: y0, w, h, margin, outScale: desiredOutput }
            if (margin === 0) bare = clip
            if (w * h * desiredOutput * desiredOutput <= SHARP_PIXEL_CAP) return clip
        }
        if (bare) {
            bare.outScale = Math.min(desiredOutput,
                Math.sqrt(SHARP_PIXEL_CAP / Math.max(1, bare.w * bare.h)))
        }
        return bare
    }

    // Render the visible region of an unrotated page into the sharp
    // overlay canvas at full output scale, via a viewport offset by the
    // clip origin. Pixel-identical to the corresponding region of a
    // full-page render (verified against PDF.js in-browser test).
    #renderSharpClip(entry, page, cssScale, mainToken = null) {
        if (entry.clipRendering) return entry.clipRendering
        if (this.#destroyed || this.#pinch?.previewing) return Promise.resolve(null)
        const desiredOutput = Math.min(devicePixelRatio || 1, 4)
        const clip = this.#desiredClip(entry, desiredOutput)
        if (!clip) {
            this.#hideSharp(entry)
            return Promise.resolve(null)
        }
        const clipToken = ++entry.clipToken
        const tokenAtStart = mainToken ?? entry.token
        const stale = () => this.#destroyed
            || entry.clipToken !== clipToken || entry.token !== tokenAtStart
        const canvas = entry.sharpCanvas
        entry.clipRendering = (async () => {
            try {
                canvas.width = Math.max(1, Math.ceil(clip.w * clip.outScale))
                canvas.height = Math.max(1, Math.ceil(clip.h * clip.outScale))
                canvas.style.left = `${clip.x}px`
                canvas.style.top = `${clip.y}px`
                canvas.style.width = `${clip.w}px`
                canvas.style.height = `${clip.h}px`
                canvas.style.visibility = 'hidden'
                const renderViewport = page.getViewport({
                    scale: cssScale * clip.outScale,
                    offsetX: -clip.x * clip.outScale,
                    offsetY: -clip.y * clip.outScale,
                })
                const task = page.render({
                    canvasContext: canvas.getContext('2d'), viewport: renderViewport,
                })
                entry.clipTask = task
                await task.promise
                if (stale()) return null
                entry.clip = clip
                canvas.style.visibility = 'visible'
                return clip
            } catch (err) {
                if (!stale()) {
                    console.warn(`PDF sharp render failed for page ${entry.index + 1}`, err)
                }
                return null
            } finally {
                if (entry.clipToken === clipToken) {
                    entry.clipRendering = null
                    entry.clipTask = null
                }
            }
        })()
        return entry.clipRendering
    }

    // Keep sharp clips covering the visible region as the reader pans
    // inside a zoomed page. A clip is refreshed when the visible part
    // of the page comes within half its render margin of the clip edge
    // (or has no clip yet); the capped base canvas shows underneath
    // while the refresh renders.
    #ensureSharpClips() {
        if (this.#destroyed || !this.#pages.length || this.#pinch?.previewing) return
        const contRect = this.#container.getBoundingClientRect()
        for (const entry of this.#pages) {
            if (!entry.rendered || entry.rendering || entry.clipRendering
                || !entry.clipCapable || !entry.dims) continue
            const pageRect = entry.pageEl.getBoundingClientRect()
            if (!pageRect.width || !pageRect.height) continue
            const cssW = entry.pageEl.clientWidth
            const cssH = entry.pageEl.clientHeight
            const vx0 = Math.max(0, contRect.left - pageRect.left)
            const vy0 = Math.max(0, contRect.top - pageRect.top)
            const vx1 = Math.min(cssW, contRect.right - pageRect.left)
            const vy1 = Math.min(cssH, contRect.bottom - pageRect.top)
            if (vx1 <= vx0 || vy1 <= vy0) continue
            const clip = entry.clip
            const inset = clip ? Math.min(200, clip.margin * 0.5) : 0
            const needs = !clip
                || vx0 < clip.x + inset || vy0 < clip.y + inset
                || vx1 > clip.x + clip.w - inset || vy1 > clip.y + clip.h - inset
            if (!needs) continue
            const cssScale = cssW / entry.dims.width
            this.#renderSharpClipForEntry(entry, cssScale).catch(() => {})
        }
    }

    async #renderSharpClipForEntry(entry, cssScale) {
        if (this.#destroyed || entry.rendering || entry.clipRendering) return
        const page = await this.#view.book.getPage(entry.index)
        if (this.#destroyed || entry.rendering || entry.clipRendering
            || !entry.rendered) return
        await this.#renderSharpClip(entry, page, cssScale)
    }

    // Unload rendered pages outside the retention window and return the
    // retained entries. Synchronous (unlike waiting for the observer's
    // next callback after a jump), and a no-op mid-pinch-preview where
    // rects are transformed.
    #retainNearViewport() {
        const retained = new Set()
        if (this.#destroyed || !this.#pages.length || this.#pinch?.previewing) {
            for (const entry of this.#pages) retained.add(entry)
            return retained
        }
        const container = this.#container
        const topLimit = container.scrollTop - RETENTION_MARGIN
        const bottomLimit = container.scrollTop + container.clientHeight + RETENTION_MARGIN
        for (const entry of this.#pages) {
            const top = this.#entryTop(entry)
            const height = Math.max(1, this.#cssHeight(entry))
            if (top + height < topLimit || top > bottomLimit) {
                this.#unloadPage(entry)
            } else {
                retained.add(entry)
            }
        }
        return retained
    }

    #unloadPage(entry) {
        entry.clipToken++
        try { entry.clipTask?.cancel() } catch { /* already settled */ }
        entry.clipTask = null
        entry.clipRendering = null
        entry.clipCapable = false
        this.#hideSharp(entry)
        if (entry.sharpCanvas) {
            entry.sharpCanvas.width = 0
            entry.sharpCanvas.height = 0
        }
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
            // The zoom badge handles its own clicks (reset zoom); do not
            // also treat them as page clicks that dismiss popovers. Its
            // click handler is on the badge itself (bubble), this
            // capture-phase guard runs first.
            if (e.target.closest?.('.pdf-zoom-badge')) return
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

    #bindPinchZoom() {
        const container = this.#container
        this.#touchAbort = new AbortController()
        const { signal } = this.#touchAbort
        this.#createZoomBadge()

        // Capture phase on purpose: this runs before TouchManager's own
        // bubble-phase touchstart. Its pinch origin is a screen-space
        // midpoint, which is not the same coordinate space as the page
        // boxes; all focal math here is client-space from the start.
        // These listeners also own the lifecycle end points: TouchManager
        // routes touchcancel into the same callback as touchend, so
        // relying on it alone would COMMIT a cancelled gesture (browser
        // takeover, palm rejection) instead of dropping its preview, and
        // a gesture it never saw start would leave the preview stuck.
        this.#pinchStartHandler = e => {
            if (this.#destroyed) return
            if (e.touches.length > 2) {
                // A third finger invalidates the two-finger snapshot;
                // drop the preview rather than resuming it stale when
                // the count falls back to two.
                if (this.#pinch) this.#cancelPinch()
                return
            }
            if (e.touches.length !== 2) return
            this.#snapshotPinch(e.touches)
        }
        this.#pinchMoveHandler = e => {
            const pinch = this.#pinch
            if (!pinch || this.#destroyed) return
            if (e.touches.length > 2) {
                this.#cancelPinch()
                return
            }
            if (e.touches.length !== 2) return
            const [a, b] = e.touches
            const distance = Math.hypot(
                b.clientX - a.clientX, b.clientY - a.clientY)
            pinch.currentDistance = distance
            pinch.currentClientX = (a.clientX + b.clientX) / 2
            pinch.currentClientY = (a.clientY + b.clientY) / 2
            this.#updatePinchZoom(distance, pinch.currentClientX, pinch.currentClientY)
        }
        container.addEventListener('touchstart', this.#pinchStartHandler, {
            capture: true, passive: true, signal,
        })
        container.addEventListener('touchmove', this.#pinchMoveHandler, {
            capture: true, passive: true, signal,
        })
        // Capture touchend/touchcancel run before TouchManager's bubble
        // handlers, whose #endPinch call then finds no pinch state and
        // no-ops; the first caller wins exactly once.
        container.addEventListener('touchend', e => {
            if (!this.#pinch || this.#destroyed) return
            if (e.touches.length >= 2) return
            this.#endPinch()
        }, { capture: true, passive: true, signal })
        container.addEventListener('touchcancel', () => {
            if (!this.#pinch || this.#destroyed) return
            this.#cancelPinch()
        }, { capture: true, passive: true, signal })
        // Losing the window/tab mid-gesture must not strand the preview.
        window.addEventListener('blur', () => {
            if (this.#pinch) this.#cancelPinch()
        }, { signal })
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && this.#pinch) this.#cancelPinch()
        }, { signal })

        const TouchManager = globalThis.pdfjsLib?.TouchManager
        if (!TouchManager) return
        try {
            this.#touchManager = new TouchManager({
                container,
                isPinchingDisabled: () => this.#destroyed,
                // The manager only helps stop native two-finger gestures
                // (its capture pointer handlers) and acts as a movement
                // safety net; end/cancel are owned by the listeners above.
                onPinching: () => this.#onTouchManagerPinching(),
                onPinchEnd: () => this.#endPinch(),
                signal,
            })
        } catch (err) {
            // Our own listeners above still drive the gesture (the stage
            // CSS touch-action already excludes native pinch-zoom), so a
            // manager failure degrades suppression only, not the zoom.
            console.warn('PDF TouchManager unavailable; pinch via touch listeners', err)
            this.#touchManager = null
        }
    }

    #createZoomBadge() {
        if (this.#zoomBadge?.isConnected) return
        const badge = document.createElement('button')
        badge.type = 'button'
        badge.className = 'pdf-zoom-badge'
        badge.hidden = true
        badge.title = 'Reset zoom'
        badge.setAttribute('aria-label', 'Reset zoom to fit width')
        badge.addEventListener('click', e => {
            e.preventDefault()
            if (!this.#destroyed) this.setZoom(1)
        })
        this.#container.append(badge)
        this.#zoomBadge = badge
        this.#updateZoomBadge()
    }

    #updateZoomBadge(zoomOverride = null) {
        const badge = this.#zoomBadge
        if (!badge?.isConnected) return
        const zoom = zoomOverride ?? this.#zoom
        badge.textContent = `${Math.round(zoom * 100)}%`
        badge.hidden = !(zoom > 1.001 || this.#pinch?.previewing)
    }

    #snapshotPinch(touches) {
        if (this.#pinch) this.#clearPinchPreview(this.#pinch)
        const [a, b] = touches
        const clientX = (a.clientX + b.clientX) / 2
        const clientY = (a.clientY + b.clientY) / 2
        const distance = Math.hypot(
            b.clientX - a.clientX, b.clientY - a.clientY) || 1
        const focal = this.#captureFocal(clientX, clientY)
        if (!focal) return
        this.#holdPinchUi()
        this.#pinch = {
            // Anchor midpoint: where fx/fy were captured. May be rebased
            // once, at dead-band activation (see #updatePinchZoom).
            clientX,
            clientY,
            currentClientX: clientX,
            currentClientY: clientY,
            startDistance: distance,
            currentDistance: distance,
            startZoom: this.#zoom,
            targetZoom: this.#zoom,
            previewScale: 1,
            previewDx: 0,
            previewDy: 0,
            active: false,
            previewing: false,
            index: focal.index,
            fx: focal.fx,
            fy: focal.fy,
            anchorY: focal.anchorY,
            pages: focal.pages,
        }
    }

    // Client-space capture of the page under a point, its page-relative
    // fractions (fx, fy), and the near-viewport pages that will carry the
    // transform preview. Read-only; called once per gesture.
    #captureFocal(clientX, clientY) {
        const container = this.#container
        if (!container || !this.#pages.length) return null
        const contRect = container.getBoundingClientRect()
        const pages = []
        let focal = null
        let bestDistance = Infinity

        for (const entry of this.#pages) {
            const rect = entry.pageEl.getBoundingClientRect()
            if (!rect.width || !rect.height) continue
            if (rect.bottom > contRect.top - PINCH_PREVIEW_MARGIN
                && rect.top < contRect.bottom + PINCH_PREVIEW_MARGIN) {
                pages.push({
                    entry,
                    // Transform origin is the focal point in page-local
                    // coordinates, so every previewed page scales around
                    // the same on-screen point.
                    originX: clientX - rect.left,
                    originY: clientY - rect.top,
                })
            }
            const dx = clientX < rect.left ? rect.left - clientX
                : clientX > rect.right ? clientX - rect.right : 0
            const dy = clientY < rect.top ? rect.top - clientY
                : clientY > rect.bottom ? clientY - rect.bottom : 0
            const distance = dx * dx + dy * dy
            if (distance < bestDistance) {
                bestDistance = distance
                const rawY = clientY - rect.top
                focal = {
                    index: entry.index,
                    fx: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
                    fy: Math.max(0, Math.min(1, rawY / rect.height)),
                    // Midpoint in a page gap: keep a fixed pixel distance
                    // from the nearest page edge (gaps do not scale with
                    // zoom) instead of snapping the page edge to it.
                    anchorY: rawY < 0
                        ? { side: 'before', gap: rawY }
                        : rawY > rect.height
                            ? { side: 'after', gap: rawY - rect.height }
                            : null,
                }
            }
        }
        return focal
            ? {
                clientX, clientY, index: focal.index, fx: focal.fx, fy: focal.fy,
                anchorY: focal.anchorY, pages,
            }
            : null
    }

    #onTouchManagerPinching() {
        const pinch = this.#pinch
        if (!pinch || this.#destroyed) return
        // Normally the capture touchmove has already applied this exact
        // distance; calling again is an idempotent safety net for browsers
        // that do not deliver the capture listener first.
        if (pinch.currentDistance != null) {
            this.#updatePinchZoom(pinch.currentDistance,
                pinch.currentClientX, pinch.currentClientY)
        }
    }

    #updatePinchZoom(distance, midX = null, midY = null) {
        const pinch = this.#pinch
        if (!pinch || this.#destroyed) return
        if (midX != null && midY != null) {
            pinch.currentClientX = midX
            pinch.currentClientY = midY
        }
        // Dead-band measured in client pixels from the gesture's initial
        // finger separation, replacing the broken PDF.js guard. Past the
        // band the gesture rebases at the activation distance: scale is
        // measured from there, so crossing the threshold starts at
        // exactly scale 1 (no pop) and the mapping stays monotonic and
        // reversible across gestures, like PDF.js's own incremental
        // pinch (each move multiplies distance/previousDistance, which
        // telescopes to distance/activationDistance).
        const delta = distance - pinch.startDistance
        if (!pinch.active) {
            if (Math.abs(delta) < PINCH_DEAD_BAND) return
            pinch.active = true
            pinch.startDistance = distance
            // Rebase the focal anchor at the midpoint the fingers have
            // actually reached: any drift before activation (two-finger
            // pan while jittering inside the band) must not become a
            // preview jump, and fx/fy must describe that midpoint.
            if (midX != null && midY != null) {
                const focal = this.#captureFocal(midX, midY)
                if (focal) {
                    pinch.clientX = midX
                    pinch.clientY = midY
                    pinch.index = focal.index
                    pinch.fx = focal.fx
                    pinch.fy = focal.fy
                    pinch.anchorY = focal.anchorY
                    pinch.pages = focal.pages
                }
            }
        }
        const target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX,
            pinch.startZoom * distance / pinch.startDistance))
        pinch.targetZoom = target

        const scale = target / pinch.startZoom
        // Midpoint drift during the gesture pans the preview with the
        // fingers: translate by the drift from the anchor, applied
        // outside the scale (transform-origin is the anchor point).
        const dx = (pinch.currentClientX ?? pinch.clientX) - pinch.clientX
        const dy = (pinch.currentClientY ?? pinch.clientY) - pinch.clientY
        const scaleChanged = Math.abs(scale - pinch.previewScale) >= 0.001
        const driftChanged = Math.abs(dx - pinch.previewDx) >= 0.5
            || Math.abs(dy - pinch.previewDy) >= 0.5
        if (!scaleChanged && !driftChanged && pinch.previewing) {
            this.#updateZoomBadge(target)
            return
        }
        pinch.previewScale = scale
        pinch.previewDx = dx
        pinch.previewDy = dy
        this.#updateZoomBadge(target)

        if (!pinch.previewing) {
            pinch.previewing = true
            this.#container.classList.add('is-pinching')
            for (const item of pinch.pages) {
                const style = item.entry.pageEl.style
                style.transformOrigin = `${item.originX}px ${item.originY}px`
                style.willChange = 'transform'
            }
        }
        const transform = (Math.abs(dx) >= 0.01 || Math.abs(dy) >= 0.01)
            ? `translate(${dx}px, ${dy}px) scale(${scale})`
            : `scale(${scale})`
        // Transform the inner page box, not the observed <section>: the
        // section keeps its layout height so IntersectionObserver does not
        // cycle renders/unloads on every pinch move.
        for (const item of pinch.pages) {
            item.entry.pageEl.style.transform = transform
        }
    }

    #clearPinchPreview(pinch) {
        if (!pinch) return
        for (const item of pinch.pages) {
            const style = item.entry.pageEl.style
            style.transform = ''
            style.transformOrigin = ''
            style.willChange = ''
        }
        this.#container.classList.remove('is-pinching')
    }

    #cancelPinch() {
        const pinch = this.#pinch
        this.#pinch = null
        this.#clearPinchPreview(pinch)
        this.#holdPinchUi()
        this.#updateZoomBadge()
    }

    #endPinch() {
        const pinch = this.#pinch
        if (!pinch) return
        this.#pinch = null
        this.#clearPinchPreview(pinch)
        this.#holdPinchUi()
        this.#updateZoomBadge(pinch.targetZoom)
        if (!pinch.active || !pinch.previewing) {
            this.#updateZoomBadge()
            return
        }
        if (Math.abs(pinch.targetZoom - this.#zoom) < 0.001) {
            this.#updateZoomBadge()
            return
        }
        // Commit under the fingers' CURRENT midpoint: fx/fy describe the
        // page point captured at the anchor, and placing that same point
        // under the drifted midpoint keeps it under the fingers.
        const focal = {
            ...pinch,
            clientX: pinch.currentClientX ?? pinch.clientX,
            clientY: pinch.currentClientY ?? pinch.clientY,
        }
        this.#commitZoom(pinch.targetZoom, focal)
    }

    #focalAtViewportCenter() {
        if (!this.#pages.length) return null
        const rect = this.#container.getBoundingClientRect()
        return this.#captureFocal(
            rect.left + rect.width / 2, rect.top + rect.height / 2)
    }

    // Apply a committed zoom in one synchronous geometry pass. Doing it
    // only on pinch end means touchmove never touches a canvas, and the
    // captured page fraction is put back under the same client point so
    // the content does not jump while every page height rescales.
    #commitZoom(nextZoom, focal = null) {
        if (this.#destroyed || !this.#column || !this.#pages.length) return
        const target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nextZoom))
        if (Math.abs(target - this.#zoom) < 0.001) {
            this.#updateZoomBadge()
            return
        }
        const container = this.#container
        // The scroll changes below must not trigger the reader's header
        // auto-hide (and its 48px stage shift) right after the gesture.
        this.#holdPinchUi()

        this.#zoom = target
        this.#applyColumnWidth()
        const width = this.#column.clientWidth
        if (!width) return
        // The column's ResizeObserver will fire for this width change.
        // Claim the new metrics now so #relayout does not add a second,
        // top-of-viewport anchor restoration on top of the focal scroll.
        this.#lastColumnWidth = width
        this.#lastDpr = devicePixelRatio || 1
        this.#gapPx = this.#measureGap()
        for (const entry of this.#pages) this.#applyEntrySize(entry)

        if (focal) {
            const entry = this.#pages[focal.index]
            if (entry) {
                const contRect = container.getBoundingClientRect()
                const rect = entry.pageEl.getBoundingClientRect()
                // Content-space position, then place `fy`/`fx` of the
                // focal page back under the captured client point.
                const contentTop = rect.top - contRect.top + container.scrollTop
                const contentLeft = rect.left - contRect.left + container.scrollLeft
                // Inside a page, the captured fraction scales with the
                // page; in a gap, the remaining pixel distance to the
                // nearest edge is preserved.
                const anchor = focal.anchorY
                const offsetY = anchor
                    ? (anchor.side === 'before' ? anchor.gap : rect.height + anchor.gap)
                    : focal.fy * rect.height
                const top = contentTop + offsetY - (focal.clientY - contRect.top)
                const left = contentLeft + focal.fx * rect.width
                    - (focal.clientX - contRect.left)
                // Known limitation (accepted): when the zoomed page is
                // still narrower than the stage (e.g. 1.2x on a wide
                // stage) there is no horizontal scroll range and the
                // centered page cannot move sideways, so an off-center
                // fx clamps here instead of staying under the fingers.
                // Vertical focal (fy) is preserved in that range; fx is
                // preserved whenever the zoomed page overflows the stage.
                container.scrollTop = Math.max(0, top)
                container.scrollLeft = Math.max(0, left)
            }
        }

        // Pages far from the new viewport are unloaded NOW (not whenever
        // the observer next runs), so a large jump does not leave stale
        // canvases lingering at the old scale. Of the retained pages,
        // re-render those already painted or about to be visible at the
        // new zoom; the observer keeps owning the rest.
        const retained = this.#retainNearViewport()
        const viewTop = container.scrollTop - PINCH_PREVIEW_MARGIN
        const viewBottom = container.scrollTop + container.clientHeight
            + PINCH_PREVIEW_MARGIN
        for (const entry of retained) {
            const top = this.#entryTop(entry)
            const height = this.#cssHeight(entry)
            if (entry.rendered || entry.rendering
                || (top + height > viewTop && top < viewBottom)) {
                this.#renderPage(entry, { force: true }).catch(() => {})
            }
        }
        this.#updateZoomBadge()
        this.#emitProgressFromScroll()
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
        const pinch = this.#pinch
        this.#pinch = null
        this.#clearPinchPreview(pinch)
        this.#container.classList.remove('is-pinching')
        this.#touchManager?.destroy()
        this.#touchManager = null
        this.#touchAbort?.abort()
        this.#touchAbort = null
        this.#pinchStartHandler = null
        this.#pinchMoveHandler = null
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
            entry.clipToken++
            try { entry.renderTask?.cancel() } catch { /* already settled */ }
            try { entry.clipTask?.cancel() } catch { /* already settled */ }
            try { entry.textLayer?.cancel() } catch { /* already settled */ }
        }
        this.#pages = []
        this.#column = null
        this.#zoomBadge = null
        this.#container.replaceChildren()
    }
}
