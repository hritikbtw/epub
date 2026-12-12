import { HIGHLIGHT_COLORS } from './themes.js?v=pdfdom46'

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

// ---- PDF locator / canonical-text helpers ----
// A PDF locator is the resume/bookmark source of truth for PDFs:
// { v:1, kind:'pdf', page (0-based), y (0..1 down the displayed page),
//   textOffset? (canonical page-text offset, when known) }.
// Fraction/chapterTitle remain library/export caches only.
export const isPdfLocator = loc =>
    !!loc && typeof loc === 'object' && loc.kind === 'pdf'
    && Number.isInteger(loc.page) && loc.page >= 0

export const pdfLocatorPage = loc => (isPdfLocator(loc) ? loc.page : null)

const clamp01 = v => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

// ---- AI book-agent context ----
// Public API used by the browser-only AI agent to read the current book
// without touching the reader UI. All page indexes are zero-based, matching
// PdfPageStack's book index, getPageText() and the PDF locator.
const AI_PAGE_TEXT_MAX_CHARS = 8000
const AI_CONTEXT_TEXT_MAX_CHARS = 7000
const AI_SEARCH_LIMIT = 8
const AI_SEARCH_CONCURRENCY = 4
const AI_SEARCH_EXCERPT_RADIUS = 90
const AI_TOC_MAX_ITEMS = 500
const AI_TOC_LABEL_MAX_CHARS = 240
const AI_TOC_CONCURRENCY = 4

// Collapse a metadata value (string, language map, contributor object or
// array of any of those) into plain text.
const aiPlainText = value => {
    if (value == null) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'number') return String(value)
    if (Array.isArray(value)) {
        return value.map(aiPlainText).filter(Boolean).join(', ')
    }
    if (typeof value === 'object') {
        if (typeof value.name === 'string') return value.name
        for (const candidate of Object.values(value)) {
            const text = aiPlainText(candidate)
            if (text) return text
        }
    }
    return ''
}

const aiCleanLabel = value => aiPlainText(value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, AI_TOC_LABEL_MAX_CHARS)

const aiMaxChars = (value, fallback) => {
    if (value == null) return fallback
    const n = Number(value)
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback
}

// Context snippet for a match in whitespace-collapsed text. The match itself
// is kept verbatim; ellipses mark clipped edges.
const aiExcerpt = (text, index, length, radius = AI_SEARCH_EXCERPT_RADIUS) => {
    const start = Math.max(0, index - radius)
    const end = Math.min(text.length, index + length + radius)
    const lead = start > 0 ? '…' : ''
    const trail = end < text.length ? '…' : ''
    return `${lead}${text.slice(start, end)}${trail}`
}

const LEGACY_PDF_HL_COLORS = { amber: 'gold', sage: 'green', sky: 'blue', rose: 'rose' }
const resolvePdfColorHex = id =>
    (HIGHLIGHT_COLORS[id] || HIGHLIGHT_COLORS[LEGACY_PDF_HL_COLORS[id]]
        || HIGHLIGHT_COLORS.blue).hex

const hexToRgba = (hex, alpha) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '')
    if (!m) return `rgba(75,140,224,${alpha})`
    const n = parseInt(m[1], 16)
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`
}

// Length of a DOM subtree in canonical page-text units: text-node lengths
// plus 1 per <br> (canonical EOL), skipping the trailing endOfContent box.
// This mirrors how the canonical text is built from getTextContent items
// (item.str, plus '\n' after hasEOL items, matching TextLayer's <br>).
const domTextLength = node => {
    if (!node) return 0
    if (node.nodeType === 3) return (node.nodeValue || '').length
    if (node.nodeType !== 1) return 0
    if (node.classList?.contains('endOfContent')) return 0
    if (node.tagName === 'BR') return 1
    let sum = 0
    for (const child of node.childNodes) sum += domTextLength(child)
    return sum
}

// Canonical offset for a DOM (container, offset) position inside rootEl,
// or null when the position is outside rootEl's text.
const domOffsetAt = (rootEl, targetNode, targetOffset) => {
    if (!rootEl || !targetNode) return null
    let acc = 0
    let result = null
    const visit = node => {
        if (result != null) return
        if (node === targetNode) {
            if (node.nodeType === 3) {
                result = acc + targetOffset
            } else if (node.nodeType === 1 && node.tagName === 'BR') {
                result = acc + (targetOffset ? 1 : 0)
            } else if (node.nodeType === 1) {
                let sum = acc
                const kids = node.childNodes
                for (let i = 0; i < Math.min(targetOffset, kids.length); i++) {
                    sum += domTextLength(kids[i])
                }
                result = sum
            }
            return
        }
        if (node.nodeType === 1 && node.classList?.contains('endOfContent')) {
            if (node.contains(targetNode)) result = acc
            return
        }
        if (node.nodeType === 3) { acc += (node.nodeValue || '').length; return }
        if (node.nodeType === 1) {
            if (node.tagName === 'BR') { acc += 1; return }
            for (const child of node.childNodes) {
                visit(child)
                if (result != null) return
            }
        }
    }
    visit(rootEl)
    return result
}

const collectTextSegments = rootEl => {
    const segments = []
    let acc = 0
    const visit = node => {
        if (node.nodeType === 3) {
            const len = (node.nodeValue || '').length
            if (len) {
                segments.push({ kind: 'text', node, start: acc, length: len })
                acc += len
            }
            return
        }
        if (node.nodeType !== 1) return
        if (node.classList?.contains('endOfContent')) return
        if (node.tagName === 'BR') {
            segments.push({ kind: 'br', node, start: acc, length: 1 })
            acc += 1
            return
        }
        for (const child of node.childNodes) visit(child)
    }
    if (rootEl) for (const child of rootEl.childNodes) visit(child)
    return { segments, total: acc }
}

const segmentPositionForOffset = (segments, total, offset, bias) => {
    const off = Math.max(0, Math.min(total, offset))
    for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]
        if (off < seg.start + seg.length) {
            if (seg.kind === 'text') return { node: seg.node, offset: off - seg.start }
            // A <br> has no children, so offset 1 is an invalid Range
            // endpoint (IndexSizeError). For an end position, offset 0
            // (just before the break) is the same canonical boundary and
            // yields identical rects; for a start, skip to the next text.
            if (bias === 'end') return { node: seg.node, offset: 0 }
            for (let j = i + 1; j < segments.length; j++) {
                if (segments[j].kind === 'text') return { node: segments[j].node, offset: 0 }
            }
            return { node: seg.node, offset: 0 }
        }
    }
    for (let i = segments.length - 1; i >= 0; i--) {
        const seg = segments[i]
        if (seg.kind === 'text') return { node: seg.node, offset: seg.length }
    }
    return null
}

// Build a live DOM Range for canonical offsets [start,end) in rootEl.
const rangeFromDomOffsets = (rootEl, start, end) => {
    if (!rootEl || !Number.isFinite(start) || !Number.isFinite(end)) return null
    const { segments, total } = collectTextSegments(rootEl)
    if (!segments.length) return null
    const s = Math.max(0, Math.min(total, Math.floor(start)))
    const e = Math.max(0, Math.min(total, Math.floor(end)))
    if (e <= s) return null
    const sp = segmentPositionForOffset(segments, total, s, 'start')
    const ep = segmentPositionForOffset(segments, total, e, 'end')
    if (!sp || !ep) return null
    try {
        const range = document.createRange()
        range.setStart(sp.node, sp.offset)
        range.setEnd(ep.node, ep.offset)
        return range.collapsed ? null : range
    } catch {
        return null
    }
}

const mergePdfRects = rects => {
    const sorted = [...rects].sort((a, b) => (a.y - b.y) || (a.x - b.x))
    const merged = []
    for (const r of sorted) {
        const last = merged[merged.length - 1]
        if (last && Math.abs(last.y - r.y) < 0.002 && Math.abs(last.h - r.h) < 0.004
            && r.x <= last.x + last.w + 0.004) {
            const x1 = Math.max(last.x + last.w, r.x + r.w)
            last.w = x1 - last.x
        } else {
            merged.push({ ...r })
        }
    }
    return merged
}

// Normalized (0..1 of the displayed page box) rects for a DOM range.
// Only rects whose centre lies in pageEl are kept (multi-page ranges).
const normalizeRectsFromRange = (range, pageEl) => {
    if (!range || !pageEl) return []
    const pr = pageEl.getBoundingClientRect()
    if (!pr.width || !pr.height) return []
    const out = []
    for (const rect of range.getClientRects()) {
        if (!rect.width || !rect.height) continue
        const cx = rect.left + rect.width / 2
        const cy = rect.top + rect.height / 2
        if (cx < pr.left || cx > pr.right || cy < pr.top || cy > pr.bottom) continue
        out.push({
            x: clamp01((rect.left - pr.left) / pr.width),
            y: clamp01((rect.top - pr.top) / pr.height),
            w: clamp01(rect.width / pr.width),
            h: clamp01(rect.height / pr.height),
        })
    }
    return mergePdfRects(out)
}

// Whitespace-collapsed view of canonical text with an offset map back to
// canonical offsets (for search and quote re-anchoring).
const buildNormalizedText = model => {
    if (model._normalized) return model._normalized
    const canon = model.text
    let text = ''
    const starts = []
    const ends = []
    let i = 0
    while (i < canon.length) {
        if (/\s/.test(canon[i])) {
            let j = i
            while (j < canon.length && /\s/.test(canon[j])) j++
            if (text.length) { text += ' '; starts.push(i); ends.push(j) }
            i = j
            continue
        }
        text += canon[i]
        starts.push(i)
        ends.push(i + 1)
        i++
    }
    if (text.endsWith(' ')) { text = text.slice(0, -1); starts.pop(); ends.pop() }
    model._normalized = { text, starts, ends, lower: null }
    return model._normalized
}

// Case-fold one code point at a time, keeping the original character when
// its lowercase form changes length (e.g. Turkish İ). This keeps indexes in
// the lower-cased search text aligned with starts/ends for excerpt mapping.
const stableLower = value => {
    let out = ''
    for (const ch of String(value)) {
        const lower = ch.toLowerCase()
        out += lower.length === ch.length ? lower : ch
    }
    return out
}

// Lower-cased normalized text, cached on the model for repeated searches.
const buildNormalizedLower = normalized =>
    normalized.lower || (normalized.lower = stableLower(normalized.text))

const findNormalizedMatch = (model, needle, nearCanonStart) => {
    const normNeedle = (needle || '').replace(/\s+/g, ' ').trim()
    if (!normNeedle) return null
    const { text, starts, ends } = buildNormalizedText(model)
    const hay = text.toLowerCase()
    const needleLower = normNeedle.toLowerCase()
    const near = Number.isFinite(nearCanonStart) ? nearCanonStart : 0
    let best = null
    let idx = hay.indexOf(needleLower)
    while (idx >= 0) {
        const canonStart = starts[idx]
        if (canonStart != null && (!best || Math.abs(canonStart - near) < Math.abs(best.start - near))) {
            best = { start: canonStart, end: ends[idx + needleLower.length - 1] }
        }
        idx = hay.indexOf(needleLower, idx + 1)
    }
    return best
}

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
    // Frozen scroll anchor captured in stable layout (see
    // #captureScrollAnchor): { kind, pageIndex, canonOffset?, lineFrac?,
    // pageFrac?, viewportDy?, gapOffset?, absScrollTop?, scrollTopAtCapture }.
    // Identity is a page index + canonical text offset; geometry is only
    // ever measured from live fractional rects, never cumulative tops.
    #scrollAnchor = null
    #anchorApplyDepth = 0
    #anchorFrozen = false
    #lastAnchorRestoreTop = null
    #anchorCaptureRaf = 0
    // Fractional column width at which the anchor was last captured/
    // restored. Settle recapture compares against this so sub-guard
    // width steps can never be baked into the anchor identity.
    #anchorAppliedWidth = 0
    // Bottom-intent pin: while true, the reader is glued to maxScroll
    // across height changes (header auto-hide) that trigger no width
    // relayout. Cleared only by explicit user scroll input (or
    // open/goTo/zoom); see #captureScrollAnchor pin bookkeeping.
    #bottomPinned = false
    #bottomPinUserAction = false
    #bottomPinMaxScroll = null
    #containerResizeObs = null
    #bottomPinWheelHandler = null
    #bottomPinTouchStartHandler = null
    #bottomPinTouchMoveHandler = null
    #bottomPinKeyHandler = null
    #bottomPinTouchY = null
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
    #wheelHandler = null
    #wheelRenderTimer = 0
    #relayoutRenderTimer = 0
    #wheelZoom = null
    #wheelEndTimer = 0
    #currentPdfLocation = null
    #textModels = new Map() // page index -> canonical text model (resolved)
    #textModelPromises = new Map() // page index -> Promise<model>
    #pdfAnnotations = new Map() // annotation id -> stored PDF highlight clone
    #searchToken = 0
    #searchMatchesByPage = new Map() // page index -> [pdfHit]
    #flashTimer = null
    #aiSearchToken = 0 // cancels superseded AI text searches only
    #aiTocPages = new Map() // TOC href -> zero-based page index (or null)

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

    get pdfLocation() {
        return this.#currentPdfLocation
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
        if (this.#wheelZoom) this.#cancelWheelZoom()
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
        this.#currentPdfLocation = null
        this.#textModels.clear()
        this.#textModelPromises.clear()
        this.#pdfAnnotations.clear()
        this.#searchMatchesByPage.clear()
        this.#searchToken++
        this.#aiSearchToken++
        this.#aiTocPages.clear()
        this.#scrollAnchor = null
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#anchorAppliedWidth = 0
        this.#clearBottomPin()
        if (this.#flashTimer) { clearTimeout(this.#flashTimer); this.#flashTimer = null }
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
            // Normalized-rect highlight/search overlays (never the vendored
            // Overlayer: its rects are owner-document viewport coords and
            // would drift under scroll/zoom in the main document). Rects are
            // % positioned, so they track every zoom/DPR with no redraw.
            const highlightLayer = document.createElement('div')
            highlightLayer.className = 'pdf-highlight-layer'
            const searchLayer = document.createElement('div')
            searchLayer.className = 'pdf-highlight-layer pdf-search-layer'
            pageEl.append(canvas, sharpCanvas, textLayerEl, annotationEl, highlightLayer, searchLayer)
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
                highlightLayer,
                searchLayer,
                overlayer: null,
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

        // Height-only changes (header auto-hide: clientHeight 800<->752)
        // never reach #relayout, yet move maxScroll under a pinned
        // bottom. Re-assert max here; assigning scrollTop does not
        // resize the container, so this cannot loop. Width changes also
        // fire this observer, but the column-RO bottom restore targets
        // the same maxScroll — idempotent, no fight.
        this.#containerResizeObs?.disconnect()
        this.#containerResizeObs = new ResizeObserver(() => {
            if (this.#destroyed || !this.#bottomPinned
                || this.#bottomPinUserAction || this.#isProgrammaticScroll
                || this.#anchorApplyDepth > 0 || !this.#positioned) return
            const max = this.#maxScrollNow()
            if (Math.abs(this.#container.scrollTop - max) > 0.5) {
                this.#container.scrollTop = max
                this.#lastAnchorRestoreTop = this.#container.scrollTop
            }
            this.#bottomPinMaxScroll = max
        })
        this.#containerResizeObs.observe(this.#container)

        this.#resizeHandler = () => this.#relayout()
        window.addEventListener('resize', this.#resizeHandler)

        const reportScroll = debounce(() => {
            if (this.#destroyed || this.#isProgrammaticScroll) return
            if (this.#anchorApplyDepth > 0) return
            // Refresh the frozen anchor at the reader's settled position,
            // unless a relayout restore is still holding it at the exact
            // restored scrollTop (mid-animation): then the anchor identity
            // must not be re-derived from the new layout.
            const atRestore = this.#anchorFrozen
                && this.#lastAnchorRestoreTop != null
                && Math.abs(this.#container.scrollTop
                    - this.#lastAnchorRestoreTop) <= 2
            if (!atRestore) {
                this.#anchorFrozen = false
                this.#captureScrollAnchor({ force: true })
            }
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
            // Capture on the next frame so a resize landing right after a
            // scroll (before the 90ms settle) still has a fresh anchor.
            // #captureScrollAnchor itself skips programmatic restores,
            // frozen relayout restores, and pinch previews.
            if (!this.#anchorCaptureRaf && !this.#isProgrammaticScroll
                && this.#anchorApplyDepth === 0) {
                this.#anchorCaptureRaf = requestAnimationFrame(() => {
                    this.#anchorCaptureRaf = 0
                    if (this.#destroyed || this.#isProgrammaticScroll) return
                    const atRestore = this.#anchorFrozen
                        && this.#lastAnchorRestoreTop != null
                        && Math.abs(this.#container.scrollTop
                            - this.#lastAnchorRestoreTop) <= 2
                    if (!atRestore) {
                        this.#anchorFrozen = false
                        this.#captureScrollAnchor({ force: true })
                    }
                })
            }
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
        this.#anchorFrozen = false
        this.#captureScrollAnchor({ force: true })
        this.#emitProgressFromScroll()

        // Discover the rest of the geometry without blocking on it:
        // nearest pages first (they stabilize the visible scroll height),
        // bounded concurrency, and never blocking open/scroll.
        this.#discoverDims(startEntry?.index || 0)
            .then(() => {
                // Dimension corrections can adjust scrollTop; republish the
                // location so the chapter label matches the restored page.
                if (!this.#destroyed && this.#positioned) {
                    this.#anchorFrozen = false
                    this.#captureScrollAnchor({ force: true })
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
            // Keep max-width stable while the sidebar/window animates. The
            // column follows the stage at width:100%; rewriting its width
            // on every animation frame caused the PDF sidebar jank.
            this.#column.style.width = ''
            this.#column.style.maxWidth = `${Math.round(preset)}px`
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
        const { width, dims } = this.#cssSizeFor(entry)
        // Page boxes are CSS aspect-ratio boxes. Rewriting width/height on
        // every page during resize/sidebar animation was the main jank.
        entry.pageEl.style.removeProperty('width')
        entry.pageEl.style.removeProperty('height')
        entry.pageEl.style.setProperty('--pdf-aspect', `${dims.width} / ${dims.height}`)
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
        let dims
        try {
            dims = await this.#view.book.getPageDims(entry.index)
        } catch {
            dims = entry.estimatedDims || FALLBACK_DIMS
        }
        this.#setEntryDims(entry, dims)
        return entry.dims
    }

    // Assign real page dimensions (replacing the page-1-seeded estimate)
    // through one compensating path. Every first-dims assignment must go
    // here: a page above the viewport whose reserved height shrinks or
    // grows shifts all content below it, so scrollTop is adjusted by the
    // delta — otherwise a page first rendered via the observer (not via
    // background discovery) silently corrupts the restore position by
    // up to a page, and the wrong landing is then persisted as truth.
    #setEntryDims(entry, dims) {
        if (!entry || !dims || entry.dims === dims) return
        const container = this.#container
        const trackAnchor = this.#positioned && !this.#destroyed
        const beforeTop = trackAnchor ? this.#entryTop(entry) : 0
        // Live fractional height: the delta must match the box the browser
        // actually reserved, not an integer-width estimate.
        const beforeHeight = trackAnchor
            ? entry.pageEl.getBoundingClientRect().height : 0
        const scrollTop = trackAnchor ? container.scrollTop : 0

        entry.dims = dims
        // CRITICAL: a frozen anchor on this page stores lineFrac/pageFrac
        // relative to the OLD aspect box. Applying the stale fraction to
        // the corrected box on the next relayout restore would jump by
        // the aspect delta (10-30% on mixed-size books). Invalidate;
        // the next stable-layout capture re-derives it. Anchors on other
        // pages are unaffected (their restore uses live rects, which
        // already include this page's new height).
        if (this.#scrollAnchor
            && this.#scrollAnchor.pageIndex === entry.index) {
            this.#scrollAnchor = null
            this.#anchorFrozen = false
            this.#lastAnchorRestoreTop = null
        }
        // Keep the foliate section stub's geometry honest for progress.
        const section = this.#view.book.sections?.[entry.index]
        if (section) section.size = Math.round(1000 * dims.height / dims.width)
        this.#applyEntrySize(entry)

        if (!trackAnchor) return
        const afterHeight = entry.pageEl.getBoundingClientRect().height
        const delta = afterHeight - beforeHeight
        if (delta && beforeTop + beforeHeight <= scrollTop + 1) {
            container.scrollTop = scrollTop + delta
        }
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
        this.#setEntryDims(entry, dims)
        if (entry.rendered || entry.rendering) {
            // The bitmap was rendered at the estimated aspect's scale (or
            // is still rendering at it); re-render at the real one.
            this.#renderPage(entry, { force: true }).catch(() => {})
        }
    }

    // Top of a page section in scroll-container coordinates.
    #entryTop(entry) {
        const containerRect = this.#container.getBoundingClientRect()
        const rect = entry.sectionEl.getBoundingClientRect()
        return rect.top - containerRect.top + this.#container.scrollTop
    }

    #columnRectWidth() {
        return this.#column?.getBoundingClientRect().width || 0
    }

    #maxScrollNow() {
        const container = this.#container
        return Math.max(0, container.scrollHeight - container.clientHeight)
    }

    #clearBottomPin() {
        this.#bottomPinned = false
        this.#bottomPinUserAction = false
        this.#bottomPinMaxScroll = null
    }

    #relayout() {
        if (this.#destroyed || !this.#column || !this.#pages.length) return
        // The DOM has already reflowed by the time a ResizeObserver or
        // window resize callback runs, so identity must come from the
        // anchor captured in the previous stable layout — never re-derived
        // from the post-reflow DOM or from scrollTop arithmetic. The
        // anchor stays frozen for the whole resize sequence; restore is
        // absolute (live page rect + line fraction + viewport delta), so
        // repeated callbacks converge instead of accumulating error.
        // Programmatic scrolls (goTo) own the destination: skip restore
        // while one is in flight and capture fresh when it lands.
        let anchor = this.#positioned && !this.#isProgrammaticScroll
            ? this.#scrollAnchor : null
        if (anchor && this.#bottomPinned && !this.#bottomPinUserAction) {
            // Bottom intent outranks a momentarily reclassified frozen
            // anchor (height change between capture and relayout).
            anchor = {
                kind: 'bottom',
                scrollTopAtCapture: this.#container.scrollTop,
                rectWidth: anchor.rectWidth,
            }
        } else if (anchor && !this.#anchorFrozen
            && Math.abs(this.#container.scrollTop
                - (anchor.scrollTopAtCapture ?? -1)) > 2) {
            // A scroll landed since the last stable capture but has not
            // been captured yet (same-task scrollTop write + resize), or
            // the browser clamped scrollTop on reflow. The frozen
            // identity is stale: do not restore it (that would yank the
            // reader backwards) and do not capture here (this layout is
            // already the new one). The settle timer recaptures.
            anchor = null
        }
        this.#applyColumnWidth()
        // Fractional used width, for the change guard only (never geometry).
        const width = this.#column.getBoundingClientRect().width
        const dpr = devicePixelRatio || 1
        const gap = this.#measureGap()
        const gapChanged = gap !== this.#gapPx
        this.#gapPx = gap
        if (!width) return
        // Check for an actual change BEFORE touching any gesture: a
        // zoom commit claims the new width in advance, so the column's
        // ResizeObserver (and any no-op relayout) fires during the next
        // pinch with unchanged metrics and must not cancel it. Threshold
        // is one LayoutUnit (1/64px): drawer/dock steps can be ~0.16px,
        // and skipping restore on them while preserving numeric
        // scrollTop shifts every above-anchor page by that fraction —
        // the settle recapture must never bake that shift in (see the
        // settle timer's restore-before-recapture check).
        if (Math.abs(width - this.#lastColumnWidth) < 1 / 64
            && dpr === this.#lastDpr && !gapChanged) return
        // A real layout change (window resize, preset, sidebar) invalidates
        // the gesture's client-space snapshot; drop the preview instead of
        // committing stale focal geometry.
        if (this.#pinch) this.#cancelPinch()
        if (this.#wheelZoom) this.#cancelWheelZoom()

        this.#lastColumnWidth = width
        this.#lastDpr = dpr

        // Page boxes reflow as one CSS aspect-ratio pass. Only mounted
        // pages need their PDF.js layer scale updated; writing every page
        // on every sidebar frame was the jank.
        for (const entry of this.#pages) {
            if (entry.rendered || entry.rendering) this.#applyEntrySize(entry)
        }
        // Restore ONLY here: after the width-change guard, pinch/wheel
        // cancel, column claim, and mounted-entry --scale-factor updates.
        // The bottom-edge rAF re-assert inside #restoreScrollAnchor is
        // guarded by #lastAnchorRestoreTop so a user scroll wins.
        if (anchor) {
            this.#anchorFrozen = true
            this.#restoreScrollAnchor(anchor)
        }

        // Let the CSS-scaled bitmap carry the drawer transition; repaint
        // visible pages once after the width settles, then recapture the
        // anchor from the settled live DOM for the next resize sequence.
        if (this.#relayoutRenderTimer) clearTimeout(this.#relayoutRenderTimer)
        this.#relayoutRenderTimer = setTimeout(() => {
            this.#relayoutRenderTimer = 0
            if (this.#destroyed) return
            const canSettle = this.#positioned && !this.#isProgrammaticScroll
                && !this.#pinch?.previewing && !this.#wheelZoom
            if (canSettle) {
                // Restore-before-recapture: if the rect width moved since
                // the anchor was last applied (sub-guard steps, a skipped
                // cycle), apply the frozen anchor at the CURRENT width
                // first — recapturing the px-preserved position would
                // cement the accumulated shift.
                const curW = this.#columnRectWidth()
                const effAnchor = (this.#bottomPinned
                    && !this.#bottomPinUserAction)
                    ? { kind: 'bottom' } : this.#scrollAnchor
                if (effAnchor && curW
                    && Math.abs(curW - this.#anchorAppliedWidth) >= 1 / 64) {
                    this.#anchorFrozen = true
                    this.#restoreScrollAnchor(effAnchor)
                }
                if (this.#bottomPinned && !this.#bottomPinUserAction) {
                    // Backstop for a height change whose container RO has
                    // not fired yet; normally the RO already re-asserted.
                    const max = this.#maxScrollNow()
                    if (Math.abs(this.#container.scrollTop - max) > 0.5) {
                        this.#container.scrollTop = max
                        this.#lastAnchorRestoreTop = this.#container.scrollTop
                    }
                    this.#bottomPinMaxScroll = max
                }
            }
            this.#renderZoomedPages()
            if (canSettle) {
                this.#anchorFrozen = false
                this.#captureScrollAnchor({ force: true })
                this.#emitProgressFromScroll()
            } else if (this.#positioned) {
                this.#emitProgressFromScroll()
            }
        }, 160)
    }

    // Capture the visual position at the stage top as a DOM-line anchor.
    // Stable-layout callers only (scroll settle/frame, open, goTo landing,
    // zoom commit, relayout settle): identity is page index + canonical
    // text offset of the first visible text line (or a live page fraction
    // for unscanned/unrendered pages); geometry is that line's fraction
    // down its page plus its signed distance below the stage top. All
    // measurements are live fractional rects taken atomically.
    #captureScrollAnchor({ force = false } = {}) {
        if (this.#destroyed || !this.#pages.length) return this.#scrollAnchor
        if (this.#anchorApplyDepth > 0) return this.#scrollAnchor
        if (!force && this.#anchorFrozen) return this.#scrollAnchor
        // Pinch/wheel previews transform page boxes; rects are not layout.
        if (this.#pinch?.previewing || this.#wheelZoom) {
            return this.#scrollAnchor
        }
        const container = this.#container
        const scrollTop = container.scrollTop
        const maxScroll = Math.max(0,
            container.scrollHeight - container.clientHeight)
        let anchor = null
        if (scrollTop <= 0.5) {
            anchor = { kind: 'top' }
        } else if (scrollTop >= maxScroll - 1) {
            anchor = { kind: 'bottom' }
        } else {
            const contRect = container.getBoundingClientRect()
            // Bounded discovery (capture runs on scroll frames): one hit
            // test + 1-2 rects in the common case, never a per-page loop.
            // 1) Page actually under the stage-top point.
            const probeX = Math.max(contRect.left + 1,
                Math.min(contRect.right - 1, contRect.left + contRect.width / 2))
            let hitEntry = null
            try {
                const hitEl = document.elementFromPoint(probeX, contRect.top + 2)
                if (hitEl) hitEntry = this.#pageEntryForNode(hitEl)
            } catch { /* fall through to the window search */ }
            if (hitEntry) anchor = this.#anchorAroundEntry(hitEntry, scrollTop, contRect)
            // 2) Neighbors of the last emitted page (hit test missed:
            //    gap/padding at the probe point, or stage top offscreen).
            if (!anchor) {
                const cur = Math.max(0, Math.min(this.#pages.length - 1,
                    this.#currentBookIndex || 0))
                anchor = this.#anchorInRange(
                    Math.max(0, cur - 2),
                    Math.min(this.#pages.length - 1, cur + 2),
                    scrollTop, contRect)
            }
            // 3) Rare fallback: full scan (stale #currentBookIndex after a
            //    jump whose hit test also missed). Not on the scroll path
            //    in practice — elementFromPoint covers jumps.
            if (!anchor) anchor = this.#anchorInRange(0, this.#pages.length - 1, scrollTop, contRect)
            if (!anchor) anchor = { kind: 'absTop', absScrollTop: scrollTop }
        }
        // Bottom-intent pin bookkeeping. A pinned bottom whose range
        // moved (header auto-hide changed clientHeight/maxScroll) must
        // not be cemented as a page anchor by this capture: reclassify
        // as bottom and let the container RO/settle re-assert max.
        // A non-bottom capture at an UNCHANGED range means the reader
        // moved away through an unobserved channel (scrollbar drag):
        // unpin. Explicit wheel/touch/key input sets #bottomPinUserAction
        // (or clears immediately on up-inputs; see #bindContainerEvents).
        if (anchor?.kind === 'bottom') {
            this.#bottomPinned = true
            this.#bottomPinUserAction = false
            this.#bottomPinMaxScroll = maxScroll
        } else if (this.#bottomPinned) {
            if (this.#bottomPinUserAction) {
                this.#clearBottomPin()
            } else if (this.#bottomPinMaxScroll != null
                && Math.abs(maxScroll - this.#bottomPinMaxScroll) <= 1) {
                this.#clearBottomPin()
            } else {
                anchor = { kind: 'bottom' }
                this.#bottomPinMaxScroll = maxScroll
            }
        }
        if (anchor) {
            anchor.scrollTopAtCapture = scrollTop
            anchor.rectWidth = this.#columnRectWidth()
            this.#anchorAppliedWidth = anchor.rectWidth
            this.#scrollAnchor = anchor
        }
        return this.#scrollAnchor
    }

    // Classify the stage-top probe relative to one known page: inside it
    // (text/page anchor), above it (absTop or gapBefore/gapAfter vs the
    // previous page), or inconsistent with the hit test (null → fallback).
    // Gap anchors preserve the nearer-edge pixel distance, unscaled.
    #anchorAroundEntry(entry, scrollTop, contRect) {
        const pageRect = entry.pageEl.getBoundingClientRect()
        if (!pageRect.height) return null
        const top = pageRect.top - contRect.top + scrollTop
        const bottom = top + pageRect.height
        if (scrollTop >= bottom) return null
        if (scrollTop < top) {
            const prev = this.#pages[entry.index - 1]
            if (!prev) return { kind: 'absTop', absScrollTop: scrollTop }
            const prevRect = prev.pageEl.getBoundingClientRect()
            if (!prevRect.height) return null
            const prevBottom = prevRect.top - contRect.top + scrollTop
                + prevRect.height
            if (scrollTop < prevBottom) {
                // Probe is actually inside the previous page (hit test
                // landed on the next page's edge element); delegate.
                return this.#anchorForPageAtTop(prev, prevRect, contRect,
                    scrollTop, prevRect.top - contRect.top + scrollTop)
            }
            const after = scrollTop - prevBottom
            const before = top - scrollTop
            return after <= before
                ? { kind: 'gapAfter', pageIndex: prev.index, gapOffset: after }
                : { kind: 'gapBefore', pageIndex: entry.index, gapOffset: before }
        }
        return this.#anchorForPageAtTop(entry, pageRect, contRect, scrollTop, top)
    }

    // Same classification over an index range (window search, then the
    // full-scan fallback). Returns null when the probe is outside the
    // range instead of guessing a boundary anchor.
    #anchorInRange(start, end, scrollTop, contRect) {
        let prev = null
        let prevBottom = 0
        for (let i = start; i <= end; i++) {
            const entry = this.#pages[i]
            if (!entry) continue
            const pageRect = entry.pageEl.getBoundingClientRect()
            if (!pageRect.height) continue
            const top = pageRect.top - contRect.top + scrollTop
            const bottom = top + pageRect.height
            if (scrollTop < top) {
                if (!prev) {
                    return start === 0
                        ? { kind: 'absTop', absScrollTop: scrollTop } : null
                }
                const after = scrollTop - prevBottom
                const before = top - scrollTop
                return after <= before
                    ? { kind: 'gapAfter', pageIndex: prev.index, gapOffset: after }
                    : { kind: 'gapBefore', pageIndex: entry.index, gapOffset: before }
            }
            if (scrollTop < bottom) {
                return this.#anchorForPageAtTop(
                    entry, pageRect, contRect, scrollTop, top)
            }
            prev = entry
            prevBottom = bottom
        }
        if (prev && end === this.#pages.length - 1) {
            return {
                kind: 'afterLast', pageIndex: prev.index,
                gapOffset: Math.max(0, scrollTop - prevBottom),
            }
        }
        return null
    }

    // Anchor for a stage-top probe inside `entry`: DOM text line when the
    // page is rendered with text, otherwise a live page fraction.
    // Rotated pages: pageEl already carries the rotated (swapped) box
    // and PDF.js bakes rotation into the viewport, so client rects of
    // spans/page scale linearly with width and lineFrac/viewportDy
    // remain valid; the bounding-rect top of a rotated span is a stable
    // client point even though it is not the logical line top.
    #anchorForPageAtTop(entry, pageRect, contRect, scrollTop, pageTop) {
        const page = {
            kind: 'page',
            pageIndex: entry.index,
            pageFrac: (scrollTop - pageTop) / pageRect.height,
            viewportDy: 0,
        }
        // Never anchor on a partial text layer: while a render is in
        // flight the spans are incomplete/stale-scale. Page fraction only.
        if (!entry.rendered || entry.rendering || !entry.textLayerEl) return page
        // Fast path: caret probe just below the stage top (same idiom as
        // #emitProgressFromScroll). Valid only inside this page's text.
        try {
            const probeX = Math.max(pageRect.left,
                Math.min(pageRect.right, contRect.left + contRect.width / 2))
            const caret = document.caretRangeFromPoint?.(
                probeX, contRect.top + 2)
            if (caret && this.#pageEntryForNode(caret.startContainer) === entry) {
                const off = domOffsetAt(
                    entry.textLayerEl, caret.startContainer, caret.startOffset)
                const rect = caret.getBoundingClientRect()
                if (off != null && rect.height > 0 && rect.bottom > contRect.top) {
                    // Geometry AND identity come from the raw caret: first
                    // (only, collapsed) client rect for lineFrac/viewportDy,
                    // raw canonical offset as-is. No segment walk here —
                    // capture runs on scroll frames, and restore math never
                    // reads canonOffset (a <br>/end landing is harmless;
                    // any future refinement re-resolves via
                    // segmentPositionForOffset at restore time).
                    return {
                        kind: 'text',
                        pageIndex: entry.index,
                        canonOffset: off,
                        lineFrac: (rect.top - pageRect.top) / pageRect.height,
                        viewportDy: rect.top - contRect.top,
                    }
                }
            }
        } catch { /* fall through to the segment walk */ }
        // Deterministic path: first text segment intersecting the stage top.
        try {
            const { segments } = collectTextSegments(entry.textLayerEl)
            for (const seg of segments) {
                if (seg.kind !== 'text') continue
                const range = document.createRange()
                try {
                    range.setStart(seg.node, 0)
                    range.setEnd(seg.node, seg.length)
                } catch { continue }
                for (const rect of range.getClientRects()) {
                    if (!rect.height && !rect.width) continue
                    if (rect.bottom > contRect.top) {
                        return {
                            kind: 'text',
                            pageIndex: entry.index,
                            canonOffset: seg.start,
                            lineFrac: (rect.top - pageRect.top) / pageRect.height,
                            viewportDy: rect.top - contRect.top,
                        }
                    }
                }
            }
        } catch { /* fall through to page fraction */ }
        return page
    }

    // Restore a frozen anchor against live fractional rects in the new
    // layout. Absolute target recomputation (no deltas, no cumulative
    // tops): repeated calls at the same width are idempotent, and at a
    // new width the anchored line lands at the same fraction down its
    // page and the same signed distance below the stage top.
    #restoreScrollAnchor(anchor) {
        if (!anchor || this.#destroyed || !this.#pages.length) return
        const container = this.#container
        this.#anchorApplyDepth++
        try {
            const maxScroll = Math.max(0,
                container.scrollHeight - container.clientHeight)
            const setTop = value => {
                if (!Number.isFinite(value)) return
                container.scrollTop = Math.max(0, Math.min(value, maxScroll))
            }
            if (anchor.kind === 'top') {
                setTop(0)
            } else if (anchor.kind === 'bottom') {
                setTop(maxScroll)
                this.#bottomPinned = true
                this.#bottomPinUserAction = false
                this.#bottomPinMaxScroll = maxScroll
                // Page-height corrections can still be settling in the
                // frame that applies the new column width. Re-assert the
                // bottom edge once, unless the reader scrolled away.
                const target = container.scrollTop
                requestAnimationFrame(() => {
                    if (this.#destroyed) return
                    if (this.#lastAnchorRestoreTop != null
                        && Math.abs(container.scrollTop
                            - this.#lastAnchorRestoreTop) < 2
                        && Math.abs(container.scrollTop - target) < 2) {
                        container.scrollTop = Math.max(0,
                            container.scrollHeight - container.clientHeight)
                        this.#lastAnchorRestoreTop = container.scrollTop
                        this.#bottomPinMaxScroll = this.#maxScrollNow()
                    }
                })
            } else if (anchor.kind === 'absTop') {
                setTop(anchor.absScrollTop)
            } else {
                const entry = this.#pages[anchor.pageIndex]
                if (!entry) return
                const contRect = container.getBoundingClientRect()
                const pageRect = entry.pageEl.getBoundingClientRect()
                if (!pageRect.height) return
                const contentTop = pageRect.top - contRect.top
                    + container.scrollTop
                const pageBottom = contentTop + pageRect.height
                if (anchor.kind === 'text') {
                    const frac = Number.isFinite(anchor.lineFrac)
                        ? anchor.lineFrac : (anchor.pageFrac || 0)
                    setTop(contentTop + frac * pageRect.height
                        - (anchor.viewportDy || 0))
                } else if (anchor.kind === 'page') {
                    setTop(contentTop + (anchor.pageFrac || 0) * pageRect.height
                        - (anchor.viewportDy || 0))
                } else if (anchor.kind === 'gapAfter'
                    || anchor.kind === 'afterLast') {
                    setTop(pageBottom + (anchor.gapOffset || 0))
                } else if (anchor.kind === 'gapBefore') {
                    setTop(contentTop - (anchor.gapOffset || 0))
                }
            }
            this.#lastAnchorRestoreTop = container.scrollTop
            this.#anchorAppliedWidth = this.#columnRectWidth()
                || this.#anchorAppliedWidth
        } finally {
            this.#anchorApplyDepth--
        }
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
                // The page box owns CSS dimensions (aspect-ratio); the
                // bitmap follows at 100% so resizes need no inline writes.
                canvas.style.width = '100%'
                canvas.style.height = '100%'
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
                this.#drawPdfHighlightsForEntry(entry)
                this.#drawSearchMarksForEntry(entry)
                // Warm the canonical text cache for this page in the
                // background so selection anchoring/search on it is fast.
                if (!this.#textModels.has(entry.index)) {
                    this.#getPageTextModel(entry.index).catch(() => {})
                }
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
        entry.highlightLayer?.replaceChildren()
        entry.searchLayer?.replaceChildren()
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

        if (target && typeof target === 'object' && target.kind === 'pdf'
            && typeof target.page === 'number') {
            const entry = this.#pages[clampIndex(target.page)]
            if (entry) await this.#ensureDims(entry)
            if (!entry) return { index: 0 }
            const y = clamp01(typeof target.y === 'number' ? target.y : 0)
            return { index: entry.index, offsetPx: y * this.#cssHeight(entry) }
        }

        if (target && typeof target === 'object' && typeof target.page === 'number'
            && typeof target.start === 'number' && typeof target.end === 'number') {
            const entry = this.#pages[clampIndex(target.page)]
            if (entry) await this.#ensureDims(entry)
            if (!entry) return { index: 0 }
            const ry = target.rects?.[0]?.y
            return {
                index: entry.index,
                offsetPx: typeof ry === 'number' ? ry * this.#cssHeight(entry) : 0,
            }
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
        // No cosmetic inset here: a locator's y is saved from scrollTop
        // verbatim (see #emitProgressFromScroll), so subtracting even a
        // few px would drift the resume position on every open cycle.
        const top = this.#entryTop(entry) + Math.max(0, offsetPx || 0)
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
        // The programmatic scroll owns the position from here: invalidate
        // the frozen anchor at entry (not merely skipped while in flight)
        // so no relayout can restore the pre-jump position. Recapture
        // only after landing (finally timeout below).
        this.#scrollAnchor = null
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#anchorAppliedWidth = 0
        this.#clearBottomPin()
        if (this.#anchorCaptureRaf) {
            cancelAnimationFrame(this.#anchorCaptureRaf)
            this.#anchorCaptureRaf = 0
        }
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
                if (!this.#destroyed) {
                    this.#anchorFrozen = false
                    this.#captureScrollAnchor({ force: true })
                    this.#emitProgressFromScroll()
                }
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
            requestAnimationFrame(async () => {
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
                // PDF anchors are canonical page-text offsets + normalized
                // rects. No main-document CFI is minted for a PDF selection
                // (it cannot be resolved after the text layer re-renders);
                // the DOM range itself is handed to the reader only as an
                // in-memory popover/lookup anchor and is never persisted.
                let pdfAnchor = null
                try { pdfAnchor = await this.#anchorFromRange(range) } catch { pdfAnchor = null }
                if (this.#destroyed) return
                try {
                    const now = document.getSelection()
                    if (!now || now.isCollapsed || !now.rangeCount) return
                    const cur = now.getRangeAt(0)
                    if (cur.startContainer !== range.startContainer
                        || cur.startOffset !== range.startOffset
                        || cur.endContainer !== range.endContainer
                        || cur.endOffset !== range.endOffset) return
                } catch { return }
                this.#callbacks.onSelection?.({
                    text,
                    cfi: null,
                    range,
                    doc: document,
                    index: entry.index,
                    pdfAnchor,
                    pdfPage: entry.index,
                    fraction: pdfAnchor ? this.#fractionForAnchor(pdfAnchor) : undefined,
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
            if (!text) {
                const hit = this.#hitTestPdfHighlight(e.clientX, e.clientY)
                if (hit) {
                    e.preventDefault()
                    this.#openPdfAnnotationHit(hit)
                }
                return
            }
            if (!sel || sel.isCollapsed) return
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
            // Clicking a persisted PDF highlight opens its annotation
            // popover (hit-tested against normalized rects; the overlay
            // itself is pointer-events:none so text selection still works).
            const hit = this.#hitTestPdfHighlight(e.clientX, e.clientY)
            if (hit) {
                this.#openPdfAnnotationHit(hit)
                return
            }
            this.#callbacks.onPageClick?.(e)
        }
        container.addEventListener('click', this.#clickHandler, true)

        // Bottom-pin input clearing (observe-only, never preventDefault):
        // explicit up-scrolls unpin immediately so the container RO and
        // relayout bottom override cannot yank the reader back; down-
        // scrolls only flag user action, and the next stable capture
        // confirms bottom (re-pin, flag cleared) or unpins.
        this.#bottomPinWheelHandler = e => {
            if (this.#destroyed || e.ctrlKey || e.metaKey) return
            if (e.deltaY < 0) this.#clearBottomPin()
            else if (e.deltaY > 0) this.#bottomPinUserAction = true
        }
        container.addEventListener('wheel', this.#bottomPinWheelHandler,
            { passive: true })
        this.#bottomPinTouchStartHandler = e => {
            this.#bottomPinTouchY = e.touches?.[0]?.clientY ?? null
        }
        this.#bottomPinTouchMoveHandler = e => {
            if (this.#destroyed || (e.touches?.length || 0) !== 1) return
            const y = e.touches?.[0]?.clientY
            if (y == null || this.#bottomPinTouchY == null) return
            const dy = y - this.#bottomPinTouchY
            this.#bottomPinTouchY = y
            // Finger down = content scrolls up; finger up = down.
            if (dy > 2) this.#clearBottomPin()
            else if (dy < -2) this.#bottomPinUserAction = true
        }
        container.addEventListener('touchstart',
            this.#bottomPinTouchStartHandler, { passive: true })
        container.addEventListener('touchmove',
            this.#bottomPinTouchMoveHandler, { passive: true })
        // Window-level: reader keyboard scrolling targets the document,
        // not necessarily this container. Observe-only.
        this.#bottomPinKeyHandler = e => {
            if (this.#destroyed) return
            const t = e.target
            if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return
            if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') {
                this.#clearBottomPin()
            } else if (e.key === 'ArrowDown' || e.key === 'PageDown'
                || e.key === 'End' || e.key === ' ') {
                this.#bottomPinUserAction = true
            }
        }
        window.addEventListener('keydown', this.#bottomPinKeyHandler)

        // NOTE: no keydown forwarding to ReaderController here (its
        // document listener already receives page events); the handler
        // above only observes scroll-direction keys for the bottom pin.
    }

    #bindPinchZoom() {
        const container = this.#container
        this.#touchAbort = new AbortController()
        const { signal } = this.#touchAbort
        this.#createZoomBadge()

        // Chromium/Linux trackpad pinch is a wheel event with ctrlKey=true;
        // without preventDefault the browser zooms the whole page. Handle it
        // as PDF zoom, anchored at the pointer, and keep Ctrl+-/Ctrl++ native.
        this.#wheelHandler = e => {
            if (!e.ctrlKey || e.metaKey || this.#destroyed || this.#pinch) return
            if (e.target?.closest?.('.pdf-zoom-badge')) return
            e.preventDefault()
            e.stopPropagation()
            const unit = e.deltaMode === 1
                ? 16 : e.deltaMode === 2 ? container.clientHeight : 1
            const delta = (e.deltaY || -e.deltaX || 0) * unit
            if (!delta) return
            const factor = Math.exp(-delta / 100)
            let wheel = this.#wheelZoom
            if (!wheel) {
                const focal = this.#captureFocal(e.clientX, e.clientY)
                if (!focal) return
                wheel = this.#wheelZoom = {
                    startZoom: this.#zoom,
                    targetZoom: this.#zoom,
                    focal,
                    pages: focal.pages,
                }
                this.#container.classList.add('is-pinching')
                for (const item of wheel.pages) {
                    const style = item.entry.pageEl.style
                    style.transformOrigin = `${item.originX}px ${item.originY}px`
                    style.willChange = 'transform'
                }
            }
            wheel.targetZoom = Math.max(ZOOM_MIN,
                Math.min(ZOOM_MAX, wheel.targetZoom * factor))
            // Keep the focal client point current; fx/fy describe the page
            // fraction under the initial pointer and are restored on commit.
            wheel.focal.clientX = e.clientX
            wheel.focal.clientY = e.clientY
            const scale = wheel.targetZoom / wheel.startZoom
            const transform = `scale(${scale})`
            for (const item of wheel.pages) {
                item.entry.pageEl.style.transform = transform
            }
            this.#updateZoomBadge(wheel.targetZoom)
            this.#holdPinchUi()
            if (this.#wheelEndTimer) clearTimeout(this.#wheelEndTimer)
            this.#wheelEndTimer = setTimeout(() => {
                this.#wheelEndTimer = 0
                this.#endWheelZoom()
            }, 140)
        }
        container.addEventListener('wheel', this.#wheelHandler, {
            passive: false,
            signal,
        })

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
            if (this.#wheelZoom) this.#cancelWheelZoom()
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
            if (this.#wheelZoom) this.#cancelWheelZoom()
        }, { signal })
        document.addEventListener('visibilitychange', () => {
            if (document.hidden && this.#pinch) this.#cancelPinch()
            if (document.hidden && this.#wheelZoom) this.#cancelWheelZoom()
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
        badge.hidden = !(zoom > 1.001 || this.#pinch?.previewing || this.#wheelZoom)
    }

    #snapshotPinch(touches) {
        if (this.#wheelZoom) this.#cancelWheelZoom()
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

    #endWheelZoom() {
        const wheel = this.#wheelZoom
        if (!wheel) return
        this.#wheelZoom = null
        if (this.#wheelEndTimer) {
            clearTimeout(this.#wheelEndTimer)
            this.#wheelEndTimer = 0
        }
        for (const item of wheel.pages) {
            const style = item.entry.pageEl.style
            style.transform = ''
            style.transformOrigin = ''
            style.willChange = ''
        }
        this.#container.classList.remove('is-pinching')
        this.#holdPinchUi()
        this.#updateZoomBadge(wheel.targetZoom)
        if (Math.abs(wheel.targetZoom - this.#zoom) < 0.001) {
            this.#updateZoomBadge()
            return
        }
        this.#commitZoom(wheel.targetZoom, wheel.focal)
    }

    #cancelWheelZoom() {
        const wheel = this.#wheelZoom
        if (!wheel) return
        this.#wheelZoom = null
        if (this.#wheelEndTimer) {
            clearTimeout(this.#wheelEndTimer)
            this.#wheelEndTimer = 0
        }
        for (const item of wheel.pages) {
            const style = item.entry.pageEl.style
            style.transform = ''
            style.transformOrigin = ''
            style.willChange = ''
        }
        this.#container.classList.remove('is-pinching')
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
    #commitZoom(nextZoom, focal = null, { deferRender = false } = {}) {
        if (this.#destroyed || !this.#column || !this.#pages.length) return
        const target = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nextZoom))
        if (Math.abs(target - this.#zoom) < 0.001) {
            this.#updateZoomBadge()
            return
        }
        const container = this.#container
        // Zoom owns the position: clear any bottom pin up front. The
        // post-commit capture may re-pin if the focal landing is
        // genuinely at the bottom.
        this.#clearBottomPin()
        // The scroll changes below must not trigger the reader's header
        // auto-hide (and its 48px stage shift) right after the gesture.
        this.#holdPinchUi()

        this.#zoom = target
        this.#applyColumnWidth()
        const width = this.#column.getBoundingClientRect().width
        if (!width) return
        // The column's ResizeObserver will fire for this width change.
        // Claim the new metrics now so #relayout does not add a second,
        // top-of-viewport anchor restoration on top of the focal scroll.
        this.#lastColumnWidth = width
        this.#lastDpr = devicePixelRatio || 1
        this.#gapPx = this.#measureGap()
        // Page boxes reflow from CSS; update PDF.js layer geometry only
        // for mounted pages.
        for (const entry of this.#pages) {
            if (entry.rendered || entry.rendering) this.#applyEntrySize(entry)
        }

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
        // new zoom; the observer keeps owning the rest. Trackpad wheel
        // streams are coalesced so one pinch does not rerender every event.
        this.#retainNearViewport()
        if (deferRender) {
            if (this.#wheelRenderTimer) clearTimeout(this.#wheelRenderTimer)
            this.#wheelRenderTimer = setTimeout(() => {
                this.#wheelRenderTimer = 0
                if (this.#destroyed || this.#pinch?.previewing) return
                this.#renderZoomedPages()
            }, 140)
        } else {
            this.#renderZoomedPages()
        }
        this.#updateZoomBadge()
        // The focal scroll landed; rebase the frozen anchor here so the
        // next width relayout restores this position, not the pre-zoom one.
        // Ordering vs the ResizeObserver relayout this width change will
        // fire: width was claimed above (#lastColumnWidth), so that
        // relayout returns at the no-change guard before any restore;
        // if it ever passes the guard (gap/DPR change), the anchor it
        // restores is this post-zoom capture — idempotent, not a fight.
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#captureScrollAnchor({ force: true })
        this.#emitProgressFromScroll()
    }

    #renderZoomedPages() {
        if (this.#destroyed) return
        const container = this.#container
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
    }

    updateStyles(settings) {
        this.#settings = settings
        this.#applyColumnWidth()
        // The column ResizeObserver fires on the width change and
        // re-derives per-page sizes; call directly in case max-width
        // did not change the used width (e.g. window already narrower).
        this.#relayout()
    }

    // ---- Canonical page text + PDF anchors ----
    // Canonical text for a page: getTextContent items in order, each item's
    // str followed by '\n' when hasEOL (mirroring TextLayer's <br>), so DOM
    // selection offsets and canonical offsets share one coordinate system.
    async #getPageTextModel(index) {
        const resolved = this.#textModels.get(index)
        if (resolved) return resolved
        let pending = this.#textModelPromises.get(index)
        if (!pending) {
            pending = (async () => {
                const page = await this.#view.book.getPage(index)
                const { items = [] } = await page.getTextContent()
                let text = ''
                const modelItems = []
                for (const item of items) {
                    if (!item || item.str === undefined) continue
                    const start = text.length
                    text += item.str
                    if (item.hasEOL) text += '\n'
                    modelItems.push({
                        str: item.str, start, end: text.length, hasEOL: !!item.hasEOL,
                        transform: item.transform, width: item.width, height: item.height,
                        fontName: item.fontName, dir: item.dir,
                    })
                }
                const model = { page: index, text, items: modelItems, _normalized: null }
                this.#textModels.set(index, model)
                return model
            })()
            this.#textModelPromises.set(index, pending)
            pending.catch(() => {
                if (this.#textModelPromises.get(index) === pending) {
                    this.#textModelPromises.delete(index)
                }
            })
        }
        return pending
    }

    // ---- AI book-agent API ----
    // Stable, read-only context helpers for the browser-only AI agent.
    // They use the same canonical text models/cache as search and selection,
    // never render a page, and never touch the reader's search marks or UI.
    // Page indexes are zero-based everywhere.
    getPageCount() {
        return this.#pages.length || this.#view?.book?.pageCount || 0
    }

    getCurrentPage() {
        return this.#currentBookIndex
    }

    // Canonical text for one page. Fetches text content on demand (caching
    // it in #textModels) but never forces a canvas/text-layer render. Returns
    // '' for out-of-range pages, render failures and pages with no text layer
    // (scanned PDFs).
    async getPageText(pageIndex, options = {}) {
        const { maxChars = AI_PAGE_TEXT_MAX_CHARS } = options || {}
        const index = typeof pageIndex === 'string' && pageIndex.trim() !== ''
            ? Number(pageIndex) : pageIndex
        if (this.#destroyed || !Number.isInteger(index)
            || index < 0 || index >= this.#pages.length) return ''
        let model = null
        try { model = await this.#getPageTextModel(index) } catch { model = null }
        if (!model?.text || !model.text.trim()) return ''
        const cap = aiMaxChars(maxChars, AI_PAGE_TEXT_MAX_CHARS)
        return model.text.length > cap ? model.text.slice(0, cap) : model.text
    }

    // Current book + reading position, sized for one AI prompt. TOC page
    // numbers are resolved from the PDF outline (cached) and are zero-based
    // like currentPage. currentPageText is capped at 7k chars by default.
    async getAiContext(options = {}) {
        const { maxChars = AI_CONTEXT_TEXT_MAX_CHARS } = options || {}
        const book = this.#view?.book
        const metadata = book?.metadata || {}
        const pageCount = this.getPageCount()
        const currentPage = pageCount
            ? Math.max(0, Math.min(pageCount - 1, this.#currentBookIndex || 0))
            : 0
        const [toc, currentPageText] = await Promise.all([
            this.#destroyed ? Promise.resolve([]) : this.#getAiToc(),
            pageCount > 0 && !this.#destroyed
                ? this.getPageText(currentPage, { maxChars })
                : Promise.resolve(''),
        ])
        return {
            title: aiPlainText(metadata.title).trim(),
            author: aiPlainText(metadata.author).trim(),
            pageCount,
            currentPage,
            pageUnit: 'page',
            toc,
            currentPageText,
        }
    }

    // Flatten the PDF outline depth-first into the AI context shape. Labels
    // are whitespace-collapsed and capped; entries without a resolvable
    // destination omit `page`.
    #aiTocEntries() {
        const toc = this.#view?.book?.toc
        if (!Array.isArray(toc) || !toc.length) return []
        const entries = []
        const stack = []
        for (let i = toc.length - 1; i >= 0; i--) stack.push(toc[i])
        while (stack.length && entries.length < AI_TOC_MAX_ITEMS) {
            const item = stack.pop()
            if (!item) continue
            const label = aiCleanLabel(item.label)
            if (label) entries.push({ label, href: item.href })
            if (Array.isArray(item.subitems)) {
                for (let i = item.subitems.length - 1; i >= 0; i--) {
                    stack.push(item.subitems[i])
                }
            }
        }
        return entries
    }

    // Resolve an outline href (a JSON destination string for PDFs) to a
    // zero-based page index. Cached per book; unresolved destinations cache
    // null so a missing outline link is never retried on every AI turn.
    async #aiTocPage(href) {
        if (href == null || href === '') return null
        if (this.#aiTocPages.has(href)) return this.#aiTocPages.get(href)
        let page = null
        try {
            const resolved = await this.#view?.book?.resolveDestination?.(href)
            const index = resolved?.index
            const count = this.getPageCount()
            if (Number.isInteger(index) && index >= 0 && (!count || index < count)) {
                page = index
            }
        } catch { /* named destination that does not resolve */ }
        if (this.#destroyed) return null
        this.#aiTocPages.set(href, page)
        return page
    }

    async #getAiToc() {
        const entries = this.#aiTocEntries()
        if (!entries.length) return []
        const toc = new Array(entries.length)
        let cursor = 0
        const worker = async () => {
            while (cursor < entries.length && !this.#destroyed) {
                const i = cursor++
                const entry = entries[i]
                const page = await this.#aiTocPage(entry.href)
                toc[i] = page == null
                    ? { label: entry.label }
                    : { label: entry.label, page }
            }
        }
        await Promise.all(Array.from(
            { length: Math.min(AI_TOC_CONCURRENCY, entries.length) },
            () => worker(),
        ))
        return toc.filter(Boolean)
    }

    // Search the whole book's canonical text without using the reader's
    // search UI state. Case-insensitive phrase matching over
    // whitespace-collapsed text (so a phrase can span PDF line breaks).
    // Text models are cached; pages are scanned with bounded concurrency and
    // a macrotask yield between pages so scrolling stays responsive. A new
    // call (or an aborted AbortSignal) cancels the previous scan.
    async searchText(query, options = {}) {
        const { limit = AI_SEARCH_LIMIT, signal = null } = options || {}
        const q = String(query || '').replace(/\s+/g, ' ').trim()
        const total = this.#pages.length
        if (!q || !total || this.#destroyed || signal?.aborted) return []
        const token = ++this.#aiSearchToken
        const requestedLimit = limit == null ? AI_SEARCH_LIMIT : Number(limit)
        const maxHits = Number.isFinite(requestedLimit)
            ? Math.max(0, Math.floor(requestedLimit))
            : AI_SEARCH_LIMIT
        if (!maxHits) return []
        const qLower = stableLower(q)
        const results = []
        let cursor = 0
        const cancelled = () => this.#destroyed
            || token !== this.#aiSearchToken || !!signal?.aborted

        const collect = (pageIndex, model) => {
            const normalized = buildNormalizedText(model)
            const { text, starts, ends } = normalized
            if (!text) return
            const hay = buildNormalizedLower(normalized)
            let idx = hay.indexOf(qLower)
            let pageHits = 0
            while (idx >= 0) {
                // More than `maxHits` matches on one page cannot all be
                // returned; later pages cannot outrank them either.
                if (pageHits >= maxHits) return
                const canonStart = starts[idx]
                const canonEnd = ends[idx + qLower.length - 1]
                if (canonStart != null && canonEnd != null) {
                    results.push({
                        page: pageIndex,
                        pageNumber: pageIndex + 1,
                        text: text.slice(idx, idx + qLower.length),
                        excerpt: aiExcerpt(text, idx, qLower.length),
                        start: canonStart,
                        end: canonEnd,
                    })
                    pageHits++
                }
                idx = hay.indexOf(qLower, idx + 1)
            }
        }

        const worker = async () => {
            while (!cancelled() && cursor < total) {
                const pageIndex = cursor++
                let model = this.#textModels.get(pageIndex)
                if (!model) {
                    try { model = await this.#getPageTextModel(pageIndex) } catch { model = null }
                }
                if (cancelled()) return
                if (model?.text) collect(pageIndex, model)
                // Stop assigning new pages once enough hits exist. Pages
                // already in flight still finish and are sorted below, so
                // the earliest pages always win over later ones.
                if (results.length >= maxHits) cursor = total
                if (cancelled()) return
                // Yield to input/paint between pages even when PDF.js has
                // already cached the text and would otherwise answer in a
                // microtask-only loop.
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        }

        await Promise.all(Array.from(
            { length: Math.min(AI_SEARCH_CONCURRENCY, total) },
            () => worker(),
        ))
        results.sort((a, b) => (a.page - b.page) || (a.start - b.start))
        return results.slice(0, maxHits)
    }

    // Cancel an in-flight searchText() scan (the returned promise resolves
    // with the hits collected so far). Optional: pass an AbortSignal instead.
    cancelTextSearch() {
        this.#aiSearchToken++
    }

    // Match a stored segment against canonical text. Exact offsets win;
    // otherwise re-anchor by prefix/suffix context, then by the quote
    // (raw, then whitespace-normalized) closest to the stored start.
    #matchSegment(model, seg) {
        if (!model || !seg) return null
        const canon = model.text
        const { start, end } = seg
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end >= start
            && end <= canon.length
            && (seg.text == null || canon.slice(start, end) === seg.text)) {
            return { start, end }
        }
        const text = seg.text || ''
        if (text) {
            const needles = []
            if (seg.prefix && seg.suffix) needles.push([seg.prefix + text + seg.suffix, seg.prefix.length])
            if (seg.prefix) needles.push([seg.prefix + text, seg.prefix.length])
            if (seg.suffix) needles.push([text + seg.suffix, 0])
            for (const [needle, back] of needles) {
                const idx = canon.indexOf(needle)
                if (idx >= 0) return { start: idx + back, end: idx + back + text.length }
            }
            let best = null
            let idx = canon.indexOf(text)
            while (idx >= 0) {
                if (!best || Math.abs(idx - start) < Math.abs(best.start - start)) {
                    best = { start: idx, end: idx + text.length }
                }
                idx = canon.indexOf(text, idx + 1)
            }
            if (best) return best
        }
        return findNormalizedMatch(model, text, start)
    }

    // Resolve a stored segment to current offsets + (when the page is
    // rendered) a live DOM range and fresh normalized rects.
    async #resolveSegment(entry, seg) {
        if (!entry || !seg) return null
        let model = null
        try { model = await this.#getPageTextModel(entry.index) } catch { model = null }
        const match = model ? this.#matchSegment(model, seg) : null
        const start = match?.start ?? seg.start
        const end = match?.end ?? seg.end
        let range = null
        let rects = Array.isArray(seg.rects) && seg.rects.length ? seg.rects : null
        if (entry.rendered && Number.isFinite(start) && Number.isFinite(end)) {
            range = rangeFromDomOffsets(entry.textLayerEl, start, end)
            if (range) {
                const fresh = normalizeRectsFromRange(range, entry.pageEl)
                if (fresh.length) rects = fresh
            }
        }
        return { start, end, range, rects }
    }

    async #anchorFromRange(range) {
        const startEntry = this.#pageEntryForNode(range.startContainer)
        const endEntry = this.#pageEntryForNode(range.endContainer) || startEntry
        if (!startEntry) return null
        const quoteFallback = async entry => {
            try {
                await this.#ensureDims(entry)
                const model = await this.#getPageTextModel(entry.index)
                const matched = findNormalizedMatch(model, range.toString(), 0)
                if (!matched) return null
                const seg = {
                    page: entry.index, start: matched.start, end: matched.end,
                    text: model.text.slice(matched.start, matched.end),
                    prefix: model.text.slice(Math.max(0, matched.start - 32), matched.start),
                    suffix: model.text.slice(matched.end, matched.end + 32),
                    rects: normalizeRectsFromRange(range, entry.pageEl),
                    pageWidthPt: entry.dims?.width, pageHeightPt: entry.dims?.height,
                    rotation: entry.dims?.rotation || 0, userUnit: entry.dims?.userUnit || 1,
                }
                return { ...seg, restText: model.text.slice(seg.start) }
            } catch { return null }
        }
        const segments = []
        for (let i = startEntry.index; i <= endEntry.index; i++) {
            const entry = this.#pages[i]
            if (!entry) continue
            await this.#ensureDims(entry)
            const model = await this.#getPageTextModel(entry.index)
            let segStart = 0
            let segEnd = model.text.length
            if (entry.index === startEntry.index) {
                const off = domOffsetAt(entry.textLayerEl, range.startContainer, range.startOffset)
                if (off == null) return quoteFallback(startEntry)
                segStart = off
            }
            if (entry.index === endEntry.index) {
                const off = domOffsetAt(entry.textLayerEl, range.endContainer, range.endOffset)
                if (off == null) return quoteFallback(startEntry)
                segEnd = off
            }
            if (segEnd < segStart) [segStart, segEnd] = [segEnd, segStart]
            segments.push({
                page: entry.index, start: segStart, end: segEnd,
                text: model.text.slice(segStart, segEnd),
                prefix: model.text.slice(Math.max(0, segStart - 32), segStart),
                suffix: model.text.slice(segEnd, segEnd + 32),
                rects: normalizeRectsFromRange(range, entry.pageEl),
                pageWidthPt: entry.dims?.width, pageHeightPt: entry.dims?.height,
                rotation: entry.dims?.rotation || 0, userUnit: entry.dims?.userUnit || 1,
            })
        }
        // A selection can touch a page with no content (start/end exactly on
        // a boundary). Drop those empty segments so the first real page owns
        // the annotation and no draw pass retries a rect-less stub forever.
        const contentSegments = segments.filter(s => s.text || s.rects?.length)
        if (!contentSegments.length) return null
        const first = contentSegments[0]
        const firstModel = await this.#getPageTextModel(first.page)
        const anchor = { ...first, restText: firstModel.text.slice(first.start) }
        if (contentSegments.length > 1) anchor.segments = contentSegments
        return anchor
    }

    #fractionForAnchor(anchor) {
        const seg = anchor?.segments?.[0] || anchor
        if (!seg || typeof seg.page !== 'number') return undefined
        const y = clamp01(seg.rects?.[0]?.y ?? 0)
        const total = Math.max(1, this.#totalHeight())
        let before = 0
        for (const entry of this.#pages) {
            if (entry.index >= seg.page) break
            before += this.#slotHeight(entry)
        }
        const entry = this.#pages[seg.page]
        const h = entry ? Math.max(1, this.#cssHeight(entry)) : 1
        return Math.max(0, Math.min(1, (before + y * h) / total))
    }

    #annotationSegments(ann) {
        const base = ann?.anchor
        if (!base) return []
        if (Array.isArray(base.segments) && base.segments.length) return base.segments
        // Return the stored anchor object itself (not a copy) so rects
        // resolved lazily in #drawPdfHighlightsForEntry stick to it.
        return [base]
    }

    #clearFlashMarks() {
        for (const entry of this.#pages) {
            entry.searchLayer?.querySelectorAll('.pdf-flash-rect')
                .forEach(el => el.remove())
        }
    }

    #flashRects(entry, rects, kind) {
        if (!entry?.searchLayer || !rects?.length) return
        for (const r of rects) {
            const el = document.createElement('div')
            el.className = kind === 'search' ? 'pdf-flash-rect pdf-search-flash' : 'pdf-flash-rect'
            el.style.left = `${clamp01(r.x) * 100}%`
            el.style.top = `${clamp01(r.y) * 100}%`
            el.style.width = `${clamp01(r.w) * 100}%`
            el.style.height = `${clamp01(r.h) * 100}%`
            entry.searchLayer.append(el)
        }
    }

    async goToPdfAnchor(anchor, { select = false, flash = false, searchFlash = false } = {}) {
        if (this.#destroyed || !anchor) return
        const segments = Array.isArray(anchor.segments) && anchor.segments.length
            ? anchor.segments : [anchor]
        const first = segments[0]
        const pageIndex = typeof first.page === 'number' ? first.page : anchor.page
        if (typeof pageIndex !== 'number') return
        const entry = this.#pages[Math.max(0, Math.min(this.#pages.length - 1, pageIndex))]
        if (!entry) return
        this.#isProgrammaticScroll = true
        // Programmatic scroll owns the position (see goTo): invalidate
        // the frozen anchor at entry; recapture only after landing.
        this.#scrollAnchor = null
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#anchorAppliedWidth = 0
        this.#clearBottomPin()
        if (this.#anchorCaptureRaf) {
            cancelAnimationFrame(this.#anchorCaptureRaf)
            this.#anchorCaptureRaf = 0
        }
        try {
            await this.#ensureDims(entry)
            this.#applyEntrySize(entry)
            await this.#renderPage(entry)
            if (this.#destroyed) return
            const prev = this.#pages[entry.index - 1]
            const next = this.#pages[entry.index + 1]
            if (prev) this.#renderPage(prev).catch(() => {})
            if (next) this.#renderPage(next).catch(() => {})
            const resolvedFirst = await this.#resolveSegment(entry, first)
            const ry = resolvedFirst?.rects?.[0]?.y ?? first.rects?.[0]?.y
            const offsetPx = typeof ry === 'number' ? ry * this.#cssHeight(entry) : 0
            await this.#scrollToEntry(entry, offsetPx, false)
            if (this.#destroyed) return
            // At pinch zoom the page is wider than the stage; vertical
            // scrolling alone can leave the target off-screen horizontally.
            const firstRect = resolvedFirst?.rects?.[0] ?? first.rects?.[0]
            if (firstRect) this.#scrollToPdfRectX(entry, firstRect)
            this.#clearFlashMarks()
            for (const seg of segments) {
                const segEntry = this.#pages[seg.page] || entry
                const resolved = seg === first ? resolvedFirst : await this.#resolveSegment(segEntry, seg)
                const rects = resolved?.rects?.length ? resolved.rects : (seg.rects || [])
                if (flash || searchFlash) {
                    this.#flashRects(segEntry, rects, searchFlash ? 'search' : 'nav')
                }
                if (select && seg === first && resolved?.range) {
                    try {
                        const s = document.getSelection()
                        s?.removeAllRanges()
                        s?.addRange(resolved.range)
                    } catch { /* selection is best-effort */ }
                }
            }
            if (flash || searchFlash) {
                if (this.#flashTimer) clearTimeout(this.#flashTimer)
                this.#flashTimer = setTimeout(() => {
                    this.#flashTimer = null
                    if (!this.#destroyed) this.#clearFlashMarks()
                }, 2200)
            }
        } finally {
            setTimeout(() => {
                this.#isProgrammaticScroll = false
                if (!this.#destroyed) {
                    this.#anchorFrozen = false
                    this.#captureScrollAnchor({ force: true })
                    this.#emitProgressFromScroll()
                }
            }, 120)
        }
    }

    // Centre a normalized page-x rect in the stage when the page overflows
    // horizontally (zoom > 1). No-op at fit-width, where scrollLeft is 0.
    #scrollToPdfRectX(entry, rect) {
        if (!entry || !rect || !(rect.w > 0)) return
        const container = this.#container
        const pageRect = entry.pageEl.getBoundingClientRect()
        const containerRect = container.getBoundingClientRect()
        if (!pageRect.width) return
        const pageLeft = pageRect.left - containerRect.left + container.scrollLeft
        const centre = pageLeft + (rect.x + rect.w / 2) * pageRect.width
        const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth)
        const target = centre - container.clientWidth / 2
        container.scrollLeft = Math.max(0, Math.min(maxLeft, target))
    }

    async goToPdfHit(hit) {
        if (!hit) return
        return this.goToPdfAnchor(
            { ...hit, segments: [hit] },
            { select: true, flash: true, searchFlash: true })
    }

    // ---- PDF highlights (normalized-rect overlay) ----
    addAnnotation(ann) {
        if (this.#destroyed || !ann || ann.format !== 'pdf'
            || ann.type !== 'highlight' || !ann.id) return false
        let stored
        try {
            stored = typeof structuredClone === 'function'
                ? structuredClone(ann) : JSON.parse(JSON.stringify(ann))
        } catch { stored = { ...ann } }
        if (stored.anchor && stored.anchor.page == null && stored.page != null) {
            stored.anchor.page = stored.page
        }
        this.#pdfAnnotations.set(ann.id, stored)
        const pages = new Set(this.#annotationSegments(stored).map(s => s.page))
        if (ann.page != null) pages.add(ann.page)
        for (const page of pages) {
            const entry = this.#pages[page]
            if (entry?.rendered) this.#drawPdfHighlightsForEntry(entry)
        }
        return true
    }

    deleteAnnotation(key) {
        if (!key) return
        const ann = this.#pdfAnnotations.get(key)
        if (!ann) return
        this.#pdfAnnotations.delete(key)
        const pages = new Set(this.#annotationSegments(ann).map(s => s.page))
        if (ann.page != null) pages.add(ann.page)
        for (const page of pages) {
            const entry = this.#pages[page]
            if (entry) this.#drawPdfHighlightsForEntry(entry)
        }
    }

    #drawPdfHighlightsForEntry(entry) {
        const layer = entry?.highlightLayer
        if (!layer) return
        layer.replaceChildren()
        const token = entry.token
        for (const ann of this.#pdfAnnotations.values()) {
            for (const seg of this.#annotationSegments(ann)) {
                if (seg.page !== entry.index) continue
                if (!seg.rects?.length) {
                    // Rect-less anchor (e.g. migrated by quote): resolve once
                    // the page/DOM is available, then redraw with fresh rects.
                    if (!entry.rendered) continue
                    this.#resolveSegment(entry, seg).then(res => {
                        if (this.#destroyed || entry.token !== token) return
                        if (!this.#pdfAnnotations.has(ann.id) || !res?.rects?.length) return
                        seg.rects = res.rects
                        this.#drawPdfHighlightsForEntry(entry)
                    }).catch(() => {})
                    continue
                }
                const bg = hexToRgba(resolvePdfColorHex(ann.color), 0.38)
                for (const r of seg.rects) {
                    if (!r || !(r.w > 0) || !(r.h > 0)) continue
                    const el = document.createElement('div')
                    el.className = 'pdf-hl-rect'
                    el.dataset.annId = ann.id
                    el.style.left = `${clamp01(r.x) * 100}%`
                    el.style.top = `${clamp01(r.y) * 100}%`
                    el.style.width = `${clamp01(r.w) * 100}%`
                    el.style.height = `${clamp01(r.h) * 100}%`
                    el.style.background = bg
                    layer.append(el)
                }
            }
        }
    }

    #drawSearchMarksForEntry(entry) {
        const layer = entry?.searchLayer
        if (!layer || !entry.rendered) return
        layer.querySelectorAll('.pdf-search-mark').forEach(el => el.remove())
        const hits = this.#searchMatchesByPage.get(entry.index) || []
        for (const hit of hits) {
            const range = rangeFromDomOffsets(entry.textLayerEl, hit.start, hit.end)
            if (!range) continue
            for (const r of normalizeRectsFromRange(range, entry.pageEl)) {
                const el = document.createElement('div')
                el.className = 'pdf-search-mark'
                el.style.left = `${r.x * 100}%`
                el.style.top = `${r.y * 100}%`
                el.style.width = `${r.w * 100}%`
                el.style.height = `${r.h * 100}%`
                layer.append(el)
            }
        }
    }

    #hitTestPdfHighlight(clientX, clientY) {
        for (const entry of this.#pages) {
            if (!entry.rendered) continue
            const pr = entry.pageEl.getBoundingClientRect()
            if (!pr.width || !pr.height) continue
            if (clientX < pr.left || clientX > pr.right
                || clientY < pr.top || clientY > pr.bottom) continue
            const x = (clientX - pr.left) / pr.width
            const y = (clientY - pr.top) / pr.height
            const padX = 4 / pr.width
            const padY = 4 / pr.height
            const anns = [...this.#pdfAnnotations.values()].reverse()
            for (const ann of anns) {
                for (const seg of this.#annotationSegments(ann)) {
                    if (seg.page !== entry.index) continue
                    for (const r of seg.rects || []) {
                        if (x >= r.x - padX && x <= r.x + r.w + padX
                            && y >= r.y - padY && y <= r.y + r.h + padY) {
                            let range = null
                            try { range = rangeFromDomOffsets(entry.textLayerEl, seg.start, seg.end) } catch { range = null }
                            const rect = range ? range.getBoundingClientRect() : null
                            return {
                                annId: ann.id,
                                range,
                                doc: document,
                                rect: rect
                                    ? { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }
                                    : { left: pr.left + r.x * pr.width, top: pr.top + r.y * pr.height, right: pr.left + (r.x + r.w) * pr.width, bottom: pr.top + (r.y + r.h) * pr.height, width: r.w * pr.width, height: r.h * pr.height },
                            }
                        }
                    }
                }
            }
            return null
        }
        return null
    }

    #openPdfAnnotationHit(hit) {
        if (hit?.annId) {
            this.#callbacks.onShowPdfAnnotation?.(hit.annId, hit.range, hit.doc, hit.rect)
        }
    }

    // ---- PDF search ----
    // Same yield shapes ReaderController's EPUB path consumes:
    // {progress} | {index,label,subitems:[{pdfHit,excerpt}]} | 'done'.
    // Pages are fetched with bounded look-ahead (4) and yielded in order.
    async *search(query) {
        const token = ++this.#searchToken
        this.#searchMatchesByPage.clear()
        for (const entry of this.#pages) {
            entry.searchLayer?.querySelectorAll('.pdf-search-mark')
                .forEach(el => el.remove())
        }
        const q = (query || '').replace(/\s+/g, ' ').trim()
        const total = this.#pages.length
        if (!q || !total || this.#destroyed) { yield 'done'; return }
        const qLower = q.toLowerCase()
        const WINDOW = 4
        const inflight = new Map()
        const fetchPage = i => {
            if (!inflight.has(i)) {
                inflight.set(i, this.#getPageTextModel(i)
                    .then(model => ({ i, model }))
                    .catch(() => ({ i, model: null })))
            }
            return inflight.get(i)
        }
        for (let i = 0; i < total; i++) {
            if (this.#destroyed || token !== this.#searchToken) return
            for (let j = i + 1; j < Math.min(total, i + WINDOW); j++) fetchPage(j)
            const { model } = await fetchPage(i)
            inflight.delete(i)
            if (this.#destroyed || token !== this.#searchToken) return
            yield { progress: i / total }
            if (model && model.text) {
                const { text: normText, starts, ends } = buildNormalizedText(model)
                const hay = normText.toLowerCase()
                const hits = []
                let idx = hay.indexOf(qLower)
                while (idx >= 0) {
                    const canonStart = starts[idx]
                    const canonEnd = ends[idx + qLower.length - 1]
                    if (canonStart != null && canonEnd != null) {
                        const preSrc = normText.slice(0, idx)
                        const postSrc = normText.slice(idx + qLower.length)
                        const pre = preSrc.length > 50 ? `…${preSrc.slice(-50)}` : preSrc
                        const post = postSrc.length > 50 ? `${postSrc.slice(0, 50)}…` : postSrc
                        hits.push({
                            page: i,
                            start: canonStart,
                            end: canonEnd,
                            text: model.text.slice(canonStart, canonEnd),
                            excerpt: { pre, match: normText.slice(idx, idx + qLower.length), post },
                        })
                    }
                    idx = hay.indexOf(qLower, idx + 1)
                }
                if (hits.length) {
                    this.#searchMatchesByPage.set(i, hits)
                    const entry = this.#pages[i]
                    if (entry?.rendered) this.#drawSearchMarksForEntry(entry)
                    yield {
                        index: i,
                        label: `Page ${i + 1}`,
                        subitems: hits.map(hit => ({ pdfHit: hit, excerpt: hit.excerpt })),
                    }
                }
            }
            yield { progress: (i + 1) / total }
        }
        if (!this.#destroyed && token === this.#searchToken) yield 'done'
    }

    clearSearch() {
        this.#searchToken++
        this.#searchMatchesByPage.clear()
        this.#clearFlashMarks()
        for (const entry of this.#pages) {
            entry.searchLayer?.querySelectorAll('.pdf-search-mark')
                .forEach(el => el.remove())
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
        // Progress/fraction use the reading probe (100px below the stage
        // top); the resume locator uses the page fraction at the stage top
        // so #resolveTarget's `pageTop + y * height` restores exactly what
        // was saved instead of drifting by the probe offset.
        const probeFrac = Math.max(0, Math.min(1, (probeY - activeTop) / activeHeight))
        const locFrac = Math.max(0, Math.min(1, (scrollTop - activeTop) / activeHeight))
        const fraction = (before + probeFrac * activeHeight) / total

        this.#currentBookIndex = active.index

        // Page-level CFI (fake spine index), refined by the text under
        // the probe line when PDF.js has rendered it, so resume and
        // bookmarks keep intra-page precision like the iframe path did.
        let cfi = null
        try { cfi = this.#view.getCFI(active.index) } catch { /* ignore */ }
        let caretRange = null
        try {
            const containerRect = this.#container.getBoundingClientRect()
            const x = containerRect.left + containerRect.width / 2
            const y = containerRect.top + 100
            const range = document.caretRangeFromPoint?.(x, y)
            if (range && this.#pageEntryForNode(range.startContainer) === active) {
                caretRange = range
                const exact = this.#view.getCFI(active.index, range)
                if (exact) cfi = exact
            }
        } catch { /* fall back to the page CFI */ }
        this.#currentCfi = cfi

        // Page-based locator: the PDF resume/bookmark source of truth.
        // textOffset is included only when the canonical model for the
        // active page is already cached (never fetched on scroll).
        let pdfLocation = null
        try {
            let textOffset
            const model = this.#textModels.get(active.index)
            if (caretRange && model) {
                const off = domOffsetAt(active.textLayerEl, caretRange.startContainer, caretRange.startOffset)
                if (off != null) textOffset = off
            }
            pdfLocation = {
                v: 1, kind: 'pdf', page: active.index,
                y: Math.round(locFrac * 1e6) / 1e6,
                ...(textOffset != null ? { textOffset } : {}),
            }
        } catch { pdfLocation = null }
        this.#currentPdfLocation = pdfLocation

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
            pdfLocation,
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
        if (this.#wheelHandler) {
            this.#container.removeEventListener('wheel', this.#wheelHandler)
            this.#wheelHandler = null
        }
        if (this.#wheelRenderTimer) {
            clearTimeout(this.#wheelRenderTimer)
            this.#wheelRenderTimer = 0
        }
        if (this.#relayoutRenderTimer) {
            clearTimeout(this.#relayoutRenderTimer)
            this.#relayoutRenderTimer = 0
        }
        if (this.#anchorCaptureRaf) {
            cancelAnimationFrame(this.#anchorCaptureRaf)
            this.#anchorCaptureRaf = 0
        }
        this.#scrollAnchor = null
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#anchorAppliedWidth = 0
        this.#clearBottomPin()
        this.#containerResizeObs?.disconnect()
        this.#containerResizeObs = null
        if (this.#bottomPinWheelHandler) {
            this.#container.removeEventListener('wheel',
                this.#bottomPinWheelHandler)
            this.#bottomPinWheelHandler = null
        }
        if (this.#bottomPinTouchStartHandler) {
            this.#container.removeEventListener('touchstart',
                this.#bottomPinTouchStartHandler)
            this.#bottomPinTouchStartHandler = null
        }
        if (this.#bottomPinTouchMoveHandler) {
            this.#container.removeEventListener('touchmove',
                this.#bottomPinTouchMoveHandler)
            this.#bottomPinTouchMoveHandler = null
        }
        if (this.#bottomPinKeyHandler) {
            window.removeEventListener('keydown', this.#bottomPinKeyHandler)
            this.#bottomPinKeyHandler = null
        }
        this.#bottomPinTouchY = null
        this.#cancelWheelZoom()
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
        this.#textModels.clear()
        this.#textModelPromises.clear()
        this.#pdfAnnotations.clear()
        this.#searchMatchesByPage.clear()
        this.#searchToken++
        this.#aiSearchToken++
        this.#aiTocPages.clear()
        this.#scrollAnchor = null
        this.#anchorFrozen = false
        this.#lastAnchorRestoreTop = null
        this.#anchorAppliedWidth = 0
        this.#clearBottomPin()
        if (this.#flashTimer) { clearTimeout(this.#flashTimer); this.#flashTimer = null }
        this.#currentPdfLocation = null
        this.#pages = []
        this.#column = null
        this.#zoomBadge = null
        this.#container.replaceChildren()
    }
}
