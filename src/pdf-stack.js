import { HIGHLIGHT_COLORS } from './themes.js'
import { isPdfLocator, pdfLocatorPage } from './utils.js'

export { isPdfLocator, pdfLocatorPage }

// First-class PDF surface: a single scroll container holding one
// main-DOM <section> per PDF page (canvas + PDFium text layer + link
// layer + highlight SVG). This replaces the old per-page blob:iframe path.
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
// Pinch: this class owns the whole gesture lifecycle itself with
// capture-phase touch listeners (client-space midpoint/distance,
// touchend commits, touchcancel cancels) so a commit never depends on
// an external manager having seen the two-finger start or not mistaking
// a cancellation for an end; the stage CSS (touch-action: pan-x pan-y)
// already suppresses native pinch-zoom. Movement is previewed with a
// CSS transform on the visible page boxes and committed once on pinch
// end, when page/column geometry, focal scroll and canvases update.
//
// Sharpness at high zoom: a full-page canvas backing store is capped
// (PIXEL_CAP below), so past ~3.7x at DPR 1 a 980px-wide page would be
// upscaled and visibly soft. The visible region is therefore re-rendered
// into a sharp overlay canvas (#renderSharpClip) on top of the capped
// base canvas whenever the full page does not fit the cap at the device
// pixel ratio. Sharp clips use the client's opt-in region mode
// (worker renders only the clip region; transparent crop fallback,
// typed render-too-large handled in #renderSharpClip); clips are
// gated to unrotated pages — everything else keeps the capped base.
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

const DISCOVERY_CONCURRENCY = 2
// Dimension discovery is windowed around the reading position instead of
// walking the whole book: far pages get real dims from #ensureDims when
// they actually approach the viewport.
const DISCOVERY_WINDOW = 40
// Prefix-sum geometry is only trusted for finding the active page and
// retention; precise anchor capture/restore still use live rects.
const CACHE_MAX_PAGES = 8
const CACHE_MAX_PIXELS = 24_000_000
// Canonical text models (text + items + normalized index arrays) are
// far cheaper than canvases but unbounded retention across a 1,376pp
// book still grows to hundreds of MB; LRU-cap the resolved models.
// A single sequential search touches each page once, so eviction
// behind the scan window costs no refetches within that search.
const TEXT_MODEL_CACHE_MAX = 96
// Primary bound is total cached text (chars), entries are secondary:
// a dense page's model+normalized arrays dwarf a sparse one's.
const TEXT_MODEL_CACHE_MAX_CHARS = 4_000_000
// Bound UI-search memory/DOM: a common term in a 1,376pp book yields
// thousands of hits; without caps #searchMatchesByPage and the
// per-page search marks grow without limit. Collection stops at the
// caps; the generator still completes (yields 'done').
const SEARCH_MAX_HITS_PER_PAGE = 50
const SEARCH_MAX_HITS_TOTAL = 2000
const FALLBACK_DIMS = { width: 612, height: 792, rotation: 0 }

const ZOOM_MIN = 1
const ZOOM_MAX = 5
// Our own dead-band: without one, a device pixel of finger jitter
// starts a pinch. Once crossed, the gesture rebases at the activation
// distance, so activation itself never pops the preview scale. See
// #updatePinchZoom.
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
// Hard cap on a single canvas/bitmap edge. OffscreenCanvas/canvas backing
// stores above this fail (or return blank) in Chromium on absurd page
// dimensions (e.g. a 1000x2,000,000pt MediaBox); the stack and worker
// both enforce it and fit the render inside the cap while keeping aspect.
const RENDER_MAX_EDGE = 16_384
// PdfPageStack's PDFium text layer is normalized to a fixed reference
// font size (in --scale-factor units) and then scaled on BOTH axes to
// the run's PDFium display box. A large reference font keeps the
// measured advance/height precise and removes any dependence on
// FPDFText_GetFontSize (which is the raw nominal font size and can be
// wildly unscaled for text inside Form XObjects / CTMs, e.g. 240 vs an
// actual 10pt glyph box). Keeping the reference font-size proportional
// to --scale-factor preserves the CSS-only zoom/relayout rescale.
const PDFIUM_TEXT_REF_FONT_SIZE = 100
const PDFIUM_TEXT_SCALE_MIN = 0.02
const PDFIUM_TEXT_SCALE_MAX = 50
// How far past the viewport a sharp clip is rendered, tried in order
// until the clip fits SHARP_PIXEL_CAP at the desired output scale.
const SHARP_CLIP_MARGINS = [640, 360, 180, 0]
// Retention window around the viewport (matches the observer's
// rootMargin). Rendered pages outside it are unloaded synchronously on
// zoom commits and debounced scrolls, not whenever the observer's
// callback happens to run.
const RETENTION_MARGIN = 1200
// Base-raster concurrency cap: the PDFium client serializes work
// per document, so unbounded render starts only stack work behind
// whichever raster the reader is actually waiting on. Two in flight
// keeps the worker fed without letting a scroll burst queue dozens
// of rasters whose pages have already scrolled away (see the render
// scheduler in #acquireBaseRenderSlot).
const MAX_CONCURRENT_BASE_RENDERS = 2

// ---- PDF locator / canonical-text helpers ----
// isPdfLocator/pdfLocatorPage live in utils.js (imported/re-exported above)
// so the reader does not need this module loaded for plain EPUB visits.

const clamp01 = v => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))

// PDFium needs no layer stylesheet: the text/link layer DOM below is
// styled inline (positioning in % of the page box, font size via the
// per-page --scale-factor custom property).

// Rasterizing beyond 2x buys almost nothing on a fit-width column but
// costs 4x the pixels of 2x on DPR-4 devices.
const OUTPUT_SCALE_CAP = 2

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
// This mirrors how the canonical text is built from PDFium runs
// (run.str, plus '\n' after hasEOL runs, matching the <br> after them).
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
// Only rects from text nodes inside this page's .textLayer are kept, so a
// range spanning pages cannot pick up full-page layer/canvas boxes from
// elements that happen to sit between its endpoints. Rects whose centre
// lies outside pageEl are skipped (multi-page ranges), as are huge
// non-text-shaped rects (>= 95% of the page area).
const normalizeRectsFromRange = (range, pageEl) => {
    if (!range || !pageEl) return []
    const pr = pageEl.getBoundingClientRect()
    if (!pr.width || !pr.height) return []
    const textLayer = pageEl.querySelector?.('.textLayer')
    if (!textLayer) return []
    const pageArea = pr.width * pr.height
    const out = []
    const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node) {
        const value = node.nodeValue || ''
        if (value.length) {
            let intersects = false
            try { intersects = range.intersectsNode(node) } catch { intersects = false }
            if (intersects && !node.parentElement?.closest?.('.endOfContent')) {
                let startOff = 0
                let endOff = value.length
                if (range.startContainer === node) {
                    startOff = Math.max(0, Math.min(value.length, range.startOffset))
                }
                if (range.endContainer === node) {
                    endOff = Math.max(0, Math.min(value.length, range.endOffset))
                }
                if (endOff > startOff) {
                    const sub = document.createRange()
                    try {
                        sub.setStart(node, startOff)
                        sub.setEnd(node, endOff)
                        for (const rect of sub.getClientRects()) {
                            if (!rect.width || !rect.height) continue
                            if (rect.width * rect.height >= pageArea * 0.95) continue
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
                    } catch { /* skip detached/invalid text range */ }
                }
            }
        }
        node = walker.nextNode()
    }
    return mergePdfRects(out)
}

// Zero-width characters are invisible for search matching even if a
// future extractor/heuristic leaves one in canonical text.
const isZeroWidthNorm = ch =>
    ch === '\u200B' || ch === '\u200C' || ch === '\u200D'
    || ch === '\u2060' || ch === '\uFEFF'

const isWordNorm = ch => {
    const c = ch.charCodeAt(0)
    if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
        return true
    }
    if (c < 0x80) return false
    return /[\p{L}\p{N}\p{M}]/u.test(ch)
}

// Collapse whitespace to single spaces, ignore zero-width chars, and
// treat a word-internal '-' followed by whitespace as a soft line-break
// hyphenation (so "compres-\nsion" / "compres- sion" normalize to
// "compression", matching pdftotext word joins). Returns canonical
// offset maps when withMap is true; starts/ends have one entry per
// normalized code unit, exactly like the old collapse loop.
const scanNormalizedText = (input, withMap = false) => {
    const canon = String(input ?? '')
    let text = ''
    const starts = withMap ? [] : null
    const ends = withMap ? [] : null
    let i = 0
    let lastWasWord = false
    while (i < canon.length) {
        const ch = canon[i]
        if (isZeroWidthNorm(ch)) { i++; continue }
        if (/\s/.test(ch)) {
            let j = i + 1
            while (j < canon.length) {
                const cj = canon[j]
                if (isZeroWidthNorm(cj) || /\s/.test(cj)) { j++; continue }
                break
            }
            if (text.length) {
                text += ' '
                if (withMap) { starts.push(i); ends.push(j) }
            }
            lastWasWord = false
            i = j
            continue
        }
        if (ch === '-' && lastWasWord) {
            let j = i + 1
            while (j < canon.length && isZeroWidthNorm(canon[j])) j++
            if (j < canon.length && /\s/.test(canon[j])) {
                // Soft-break hyphen: drop '-' and the following
                // whitespace run without emitting a separator.
                while (j < canon.length
                    && (isZeroWidthNorm(canon[j]) || /\s/.test(canon[j]))) j++
                i = j
                continue
            }
        }
        text += ch
        if (withMap) { starts.push(i); ends.push(i + 1) }
        lastWasWord = isWordNorm(ch)
        i++
    }
    if (text.endsWith(' ')) {
        text = text.slice(0, -1)
        if (withMap) { starts.pop(); ends.pop() }
    }
    return withMap ? { text, starts, ends } : { text }
}

const normalizeSearchText = value => scanNormalizedText(value, false).text

// Whitespace/soft-break collapsed view of canonical text with an offset
// map back to canonical offsets (for search and quote re-anchoring).
const buildNormalizedText = model => {
    if (model._normalized) return model._normalized
    const scanned = scanNormalizedText(model.text, true)
    model._normalized = {
        text: scanned.text, starts: scanned.starts, ends: scanned.ends,
        lower: null,
    }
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

// Whitespace/soft-break-normalized context match: find
// prefix+text+suffix in the model's normalized index and return the
// canonical {start,end} of the TEXT portion only, choosing the
// occurrence closest to `near`. Boundaries inside a whitespace/soft
// break run can be off by that run; anchors tolerate it (the range
// still covers the quote's core).
const findNormalizedContextMatch = (model, prefix, text, suffix, nearCanonStart) => {
    const rawNeedle = `${prefix}${text}${suffix}`
    const mapped = scanNormalizedText(rawNeedle, true)
    const normNeedle = mapped.text
    if (!normNeedle || !text) return null
    const normalized = buildNormalizedText(model)
    const { starts, ends } = normalized
    const hay = buildNormalizedLower(normalized)
    const needleLower = stableLower(normNeedle)
    if (!needleLower) return null
    // Map rawNeedle's prefix/text boundaries onto the normalized needle
    // using the same scan that produced it (soft-break hyphens / ignored
    // zero-width chars change raw lengths).
    const textStart = prefix.length
    const textEnd = textStart + (text?.length || 0)
    let normBack = 0
    while (normBack < mapped.starts.length && mapped.starts[normBack] < textStart) {
        normBack++
    }
    let normTextEnd = normBack
    while (normTextEnd < mapped.starts.length && mapped.starts[normTextEnd] < textEnd) {
        normTextEnd++
    }
    if (!(normTextEnd > normBack)) return null
    const near = Number.isFinite(nearCanonStart) ? nearCanonStart : 0
    let best = null
    let idx = hay.indexOf(needleLower)
    while (idx >= 0) {
        const tsIdx = idx + normBack
        const teIdx = idx + normTextEnd - 1
        const candStart = starts[tsIdx]
        const candEnd = ends[teIdx]
        if (candStart != null && candEnd != null
            && (!best || Math.abs(candStart - near) < Math.abs(best.start - near))) {
            best = { start: candStart, end: candEnd }
        }
        idx = hay.indexOf(needleLower, idx + 1)
    }
    return best
}

const findNormalizedMatch = (model, needle, nearCanonStart) => {
    const normNeedle = normalizeSearchText(needle || '')
    if (!normNeedle) return null
    const normalized = buildNormalizedText(model)
    const { starts, ends } = normalized
    // stableLower on both sides: plain toLowerCase can change string
    // length (e.g. İ) and misalign indexes against starts/ends.
    const hay = buildNormalizedLower(normalized)
    const needleLower = stableLower(normNeedle)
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
// legacy array destination's fit parameters, or null when it carries no
// Y position. New PDFium destinations are { page, top } objects and do
// not pass through here (see #withDestOffset).
const destTopPoints = dest => {
    if (!Array.isArray(dest) || dest.length < 3) return null
    const fit = fitNameOf(dest)
    if (fit === 'XYZ' || fit === 'FitH' || fit === 'FitBH') {
        const top = dest[3] ?? dest[2]
        return typeof top === 'number' && Number.isFinite(top) ? top : null
    }
    return null
}

// Zero-based page index carried by a resolved destination, across the
// shapes the client/wrapper may return: { index, dest:{page,top} },
// { dest:{page,top} }, or a bare { page, top } destination.
const resolvedDestIndex = resolved => {
    if (!resolved || typeof resolved !== 'object') return null
    if (Number.isInteger(resolved.index)) return resolved.index
    if (Number.isInteger(resolved.page)) return resolved.page
    if (Number.isInteger(resolved.dest?.page)) return resolved.dest.page
    return null
}

// ---- PDFium geometry / canonical text model ----
// The PDFium client returns text chars and link rects in unrotated PDF
// user space: origin bottom-left, y up, x0/y0/x1/y1 per glyph. The page
// box, bitmap and DOM layers all live in DISPLAY space (origin top-left,
// y down, width/height swapped for 90/270 rotations, matching the old
// scale-1 viewport semantics). These helpers map between the two.
// The worker reports rotation as a quadrant index (0..3, from
// FPDFPage_GetRotation); the fixed client API describes degrees
// (0/90/180/270, viewport semantics). Accept both spellings and
// always normalize to degrees here.
const pdfiumRotationOf = rotation => {
    const r = Number(rotation)
    if (!Number.isFinite(r)) return 0
    if (r === 1 || r === 2 || r === 3) return r * 90
    const deg = ((Math.round(r) % 360) + 360) % 360
    return (Math.round(deg / 90) % 4) * 90
}

const pdfiumDisplayDims = (pageW, pageH, rotation) =>
    (rotation === 90 || rotation === 270)
        ? { width: pageH, height: pageW }
        : { width: pageW, height: pageH }

// Map an unrotated user-space rect to display space (y from top),
// normalized so x0<=x1 and y0<=y1. Rotation is the page rotation applied
// clockwise for display (PDF /Rotate semantics).
const pdfiumDisplayRect = (rx0, ry0, rx1, ry1, pageW, pageH, rotation) => {
    const x0 = Math.min(rx0, rx1)
    const x1 = Math.max(rx0, rx1)
    const y0 = Math.min(ry0, ry1)
    const y1 = Math.max(ry0, ry1)
    switch (rotation) {
        case 90: return { x0: y0, y0: x0, x1: y1, y1: x1 }
        case 180: return { x0: pageW - x1, y0: y0, x1: pageW - x0, y1: y1 }
        case 270: return { x0: pageH - y1, y0: pageW - x1, x1: pageH - y0, y1: pageW - x0 }
        default: return { x0, y0: pageH - y1, x1, y1: pageH - y0 }
    }
}

// Sanitize one PDFium Unicode code point for the canonical text model.
// PDFium emits U+0002 as the generated hyphen at a line break; map it to
// a literal '-' so canonical text matches old pdf.js ('compres-\nsion').
// U+000B/U+000C/U+0001 etc. C0 controls (except tab/newline/CR) are
// dropped from canonical text; the builders handle CR/LF line breaks
// before calling this. U+200B and U+FEFF are extraction artifacts and
// are dropped so canonical text/DOM/search agree.
const pdfiumModelChar = u => {
    if (u === 0x02) return '-'
    if (u === 0 || u === 0x200B || u === 0xFEFF) return null
    if (u < 0x20 && u !== 0x09 && u !== 0x0A && u !== 0x0D) return null
    try { return String.fromCodePoint(u) } catch { return null }
}

// Build the canonical page-text model from PDFium chars.
//
// `data` is the client shape { chars: [{u,x0,y0,x1,y1,fs}], pageW,
// pageH, rotation } with pageW/pageH the UNROTATED page size; a bare
// chars array is also accepted (fallbackDims then supplies the size).
//
// Canonical text for rotation 0: chars in stream order; unicode 13/10
// are line breaks (a CRLF pair collapses to one '\n'); unicode 0
// (unknown glyph) is skipped. Space chars stay in the stream (at the
// end of the run they merge into), so canonical offsets and DOM
// text-node lengths agree exactly. Runs group consecutive chars on one
// line (cross-axis overlap > 50% of the smaller glyph, or cross centres
// within fs*0.5) with equal fs (+-0.01) and no break between; a large
// along-line gap (> 2*fs, e.g. a column jump on the same baseline) also
// starts a new run so multi-column pages keep separate spans.
// Rotated pages (rotation != 0) use the geometric ordering helper below
// instead; rotation 0 stays on this original stream-order path.
//
// Each run/item keeps the old model shape { str, start, end, hasEOL,
// transform, width, height, fs, x0,y0,x1,y1 } with x0..y1 in DISPLAY
// points (y from top) and transform [fs,0,0,fs,x0,dispH-y0]. Only
// str/start/end/hasEOL are consumed outside this file (search, AI,
// anchors); transform and the display rect are kept for shape parity.
// An empty item (str '') represents a break with no run before it, so
// canonical '\n' count always equals the DOM <br> count.
const buildRotatedPdfiumTextModel = ({ chars, pageW, pageH, rotation, dispW, dispH }) => {
    const entries = []
    let rawIndex = 0
    for (const ch of chars) {
        rawIndex++
        if (!ch) continue
        let u = typeof ch.u === 'number' ? ch.u
            : (typeof ch.ch === 'string' && ch.ch ? ch.ch.codePointAt(0) : NaN)
        if (!Number.isFinite(u)) continue
        if (u === 13 || u === 10) continue
        const str = pdfiumModelChar(u)
        if (str == null) continue
        const { x0: rx0, y0: ry0, x1: rx1, y1: ry1 } = ch
        if (!Number.isFinite(rx0) || !Number.isFinite(ry0)
            || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue
        const d = pdfiumDisplayRect(rx0, ry0, rx1, ry1, pageW, pageH, rotation)
        entries.push({
            rawIndex, u, str,
            fs: Number.isFinite(Number(ch.fs)) && Number(ch.fs) > 0 ? Number(ch.fs) : 0,
            isSpace: /\s/.test(str),
            d,
        })
    }
    if (!entries.length) {
        return { text: '', items: [], runs: [], pageW, pageH, dispW, dispH, rotation }
    }

    // Infer whether local text advances along display Y or display X
    // from glyph box aspect (quarter-turn rotated text has boxes wider
    // than tall; upright Latin text is taller than wide in its glyph
    // boxes because PDFium's box is the loose line-height box).
    let sumW = 0
    let sumH = 0
    for (const e of entries) {
        if (e.isSpace) continue
        const w = e.d.x1 - e.d.x0
        const h = e.d.y1 - e.d.y0
        if (w > 0 && h > 0) { sumW += w; sumH += h }
    }
    let axis
    if (sumW > sumH * 1.15) axis = 'y'
    else if (sumH > sumW * 1.15) axis = 'x'
    else axis = (rotation === 90 || rotation === 270) ? 'y' : 'x'

    // Reading direction sign along that axis: consecutive glyphs from
    // the raw stream that are close together on the same line advance
    // in the local text direction; chunk reordering / line jumps are
    // filtered out by the distance + cross-axis alignment limits.
    let posWeight = 0
    let negWeight = 0
    for (let i = 1; i < entries.length; i++) {
        const a = entries[i - 1]
        const b = entries[i]
        if (a.isSpace || b.isSpace) continue
        const aw = a.d.x1 - a.d.x0
        const ah = a.d.y1 - a.d.y0
        const bw = b.d.x1 - b.d.x0
        const bh = b.d.y1 - b.d.y0
        if (!(aw > 0 && ah > 0 && bw > 0 && bh > 0)) continue
        const acx = (a.d.x0 + a.d.x1) / 2
        const acy = (a.d.y0 + a.d.y1) / 2
        const bcx = (b.d.x0 + b.d.x1) / 2
        const bcy = (b.d.y0 + b.d.y1) / 2
        let delta
        if (axis === 'x') {
            if (Math.abs(bcy - acy) > Math.max(0.7 * Math.max(ah, bh), 2)) continue
            delta = bcx - acx
            if (Math.abs(delta) > Math.max(4 * Math.max(ah, bh), 25)) continue
        } else {
            if (Math.abs(bcx - acx) > Math.max(0.7 * Math.max(aw, bw), 2)) continue
            delta = bcy - acy
            if (Math.abs(delta) > Math.max(4 * Math.max(aw, bw), 25)) continue
        }
        if (Math.abs(delta) < 1e-4) continue
        if (delta > 0) posWeight += Math.abs(delta)
        else negWeight += Math.abs(delta)
    }
    const sign = posWeight >= negWeight ? 1 : -1

    // Logical upright frame: u along the local reading direction,
    // v down the lines (local +y = rotate rd 90deg clockwise).
    for (const e of entries) {
        const d = e.d
        let u0, u1, v0, v1
        if (axis === 'x') {
            if (sign > 0) {
                u0 = d.x0; u1 = d.x1
                v0 = d.y0; v1 = d.y1
            } else {
                u0 = -d.x1; u1 = -d.x0
                v0 = -d.y1; v1 = -d.y0
            }
        } else if (sign > 0) {
            u0 = d.y0; u1 = d.y1
            v0 = -d.x1; v1 = -d.x0
        } else {
            u0 = -d.y1; u1 = -d.y0
            v0 = d.x0; v1 = d.x1
        }
        e.u0 = u0; e.u1 = u1; e.uMid = (u0 + u1) / 2
        e.v0 = v0; e.v1 = v1; e.vMid = (v0 + v1) / 2
        e.hu = Math.max(0, u1 - u0)
        e.hv = Math.max(0, v1 - v0)
    }

    const nonspace = entries.filter(e => !e.isSpace)
    const heights = nonspace.map(e => e.hv).filter(h => h > 0).sort((a, b) => a - b)
    const medH = heights.length ? Math.max(1, heights[Math.floor(heights.length / 2)]) : 10

    // Cluster non-space glyphs into visual rows by logical v centre.
    // Rows span columns initially; the horizontal gap split below
    // separates left/right column line segments.
    const sortedV = nonspace.slice().sort((a, b) => (a.vMid - b.vMid) || (a.rawIndex - b.rawIndex))
    const rows = []
    for (const e of sortedV) {
        const row = rows[rows.length - 1]
        // Use the smaller of the row's / glyph's own box height, capped by
        // the page median, so tightly stacked small figure labels don't
        // merge into one row while a tall outlier can't merge body lines.
        const eh = e.hv > 0 ? e.hv : medH
        let refH = Math.min(medH, eh)
        if (row) refH = Math.max(1, Math.min(refH, row.hSum / row.count))
        const rowTol = Math.max(refH * 0.55, 1.5)
        // Also keep a glyph on the same visual line when its box overlaps
        // (>50% of the smaller vertical span) a horizontally nearby glyph
        // already in the row. This keeps slanted/tightly stacked figure
        // labels (e.g. the diagonal 'PCB' tag) in one run even when the
        // row's average vMid is pulled by a body-text line in another
        // column; non-overlapping stacked labels stay separate.
        let overlapSameLine = false
        if (row && Math.abs(e.vMid - row.vMid) > rowTol) {
            for (const o of row.entries) {
                const uOverlap = Math.min(e.u1, o.u1) - Math.max(e.u0, o.u0)
                const minU = Math.max(0.01, Math.min(e.hu, o.hu))
                if (uOverlap < 0.5 * minU) continue
                const vOverlap = Math.min(e.v1, o.v1) - Math.max(e.v0, o.v0)
                const minV = Math.max(0.01, Math.min(e.hv, o.hv))
                if (vOverlap > 0.5 * minV) { overlapSameLine = true; break }
            }
        }
        if (!row || (Math.abs(e.vMid - row.vMid) > rowTol && !overlapSameLine)) {
            rows.push({
                entries: [e], sumV: e.vMid, count: 1, vMid: e.vMid,
                hSum: Math.max(1, e.hv),
            })
        } else {
            row.entries.push(e)
            row.sumV += e.vMid
            row.count++
            row.vMid = row.sumV / row.count
            row.hSum += Math.max(1, e.hv)
        }
    }
    const splitGap = Math.max(6, medH * 1.2)
    const rawSegments = []
    for (const row of rows) {
        const es = row.entries.slice().sort((a, b) => (a.u0 - b.u0) || (a.rawIndex - b.rawIndex))
        let seg = []
        let maxU = -Infinity
        for (const e of es) {
            if (seg.length && e.u0 - maxU > splitGap) {
                rawSegments.push(seg)
                seg = []
                maxU = -Infinity
            }
            seg.push(e)
            if (e.u1 > maxU) maxU = e.u1
            if (e.u0 > maxU) maxU = e.u0
        }
        if (seg.length) rawSegments.push(seg)
    }
    const segs = rawSegments.map(es => {
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity
        for (const e of es) {
            if (e.u0 < u0) u0 = e.u0
            if (e.u1 > u1) u1 = e.u1
            if (e.v0 < v0) v0 = e.v0
            if (e.v1 > v1) v1 = e.v1
        }
        return {
            entries: es, u0, u1, v0, v1,
            uMid: (u0 + u1) / 2, vMid: (v0 + v1) / 2,
        }
    })

    // Attach EVERY whitespace entry to its nearest line segment by line
    // distance (v gap first, then u gap) without dropping any: PDFium's
    // spaces have zero-area box points and can sit slightly off the line
    // box; a hard distance cutoff loses real spaces between labels on
    // rotated pages. Per-segment logical ordering is done below.
    for (const e of entries) {
        if (!e.isSpace || !segs.length) continue
        let best = null
        let bestDv = Infinity
        let bestDu = Infinity
        for (const sg of segs) {
            const dv = e.vMid < sg.v0 ? sg.v0 - e.vMid
                : (e.vMid > sg.v1 ? e.vMid - sg.v1 : 0)
            const du = e.u0 < sg.u0 ? sg.u0 - e.u0
                : (e.u0 > sg.u1 ? e.u0 - sg.u1 : 0)
            if (!best || dv < bestDv - 1e-9
                || (Math.abs(dv - bestDv) <= 1e-9 && du < bestDu)) {
                best = sg
                bestDv = dv
                bestDu = du
            }
        }
        if (best) best.entries.push(e)
    }

    // Recursive XY-cut over line segments in logical coords: prefer a
    // vertical column gutter, then horizontal whitespace, then fall
    // back to top-to-bottom/left-to-right. This keeps two-column body
    // text column-major while still putting full-width headings in
    // reading order around it.
    const mergedGaps = (list, loKey, hiKey) => {
        const ints = list
            .map(s => [s[loKey], s[hiKey]])
            .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]))
        const merged = []
        for (const [a, b] of ints) {
            if (!merged.length || a > merged[merged.length - 1][1] + 1e-6) {
                merged.push([a, b])
            } else if (b > merged[merged.length - 1][1]) {
                merged[merged.length - 1][1] = b
            }
        }
        const gaps = []
        for (let i = 1; i < merged.length; i++) {
            const gap = merged[i][0] - merged[i - 1][1]
            if (gap > 0.01) gaps.push({ gap, cut: (merged[i - 1][1] + merged[i][0]) / 2 })
        }
        return gaps
    }
    const vCutMin = Math.max(5, medH * 0.9)
    const hCutMin = Math.max(2, medH * 0.3)
    const orderSegments = list => {
        if (list.length <= 1) return list
        let bestV = null
        for (const g of mergedGaps(list, 'u0', 'u1')) {
            if (g.gap >= vCutMin && (!bestV || g.gap > bestV.gap)) bestV = g
        }
        if (bestV) {
            const left = []
            const right = []
            for (const sg of list) (sg.uMid < bestV.cut ? left : right).push(sg)
            if (left.length && right.length) {
                return [...orderSegments(left), ...orderSegments(right)]
            }
        }
        let bestH = null
        for (const g of mergedGaps(list, 'v0', 'v1')) {
            if (g.gap >= hCutMin && (!bestH || g.gap > bestH.gap)) bestH = g
        }
        if (bestH) {
            const top = []
            const bottom = []
            for (const sg of list) (sg.vMid < bestH.cut ? top : bottom).push(sg)
            if (top.length && bottom.length) {
                return [...orderSegments(top), ...orderSegments(bottom)]
            }
        }
        return list.slice().sort((a, b) => (a.vMid - b.vMid) || (a.uMid - b.uMid))
    }
    const orderedSegments = orderSegments(segs)

    // Emit runs per ordered segment. Sort non-space glyphs by logical u0
    // (tie-break rawIndex) rather than PDFium rawIndex: /Rotate 180 emits
    // figure/quote labels in reverse/reordered raw indices. Each space is
    // placed at the gap between its raw-stream glyph neighbours when that
    // pair is also adjacent in logical u order (preserves exact spaces
    // when PDFium's point lands inside the next glyph); otherwise it is
    // placed at the geometric gap position by logical u. For upside-down
    // /Rotate 180 content, synthetic zero-width fs=1 boundary/no-gap
    // spaces are dropped and missing word gaps are restored, keeping
    // words/spaces identical to the unrotated model. Runs split only on
    // vertical glyph-style changes (super/subscript).
    const runsBySegment = []
    for (const sg of orderedSegments) {
        const glyphs = sg.entries.filter(e => !e.isSpace)
            .sort((a, b) => (a.u0 - b.u0) || (a.rawIndex - b.rawIndex))
        const spaces = sg.entries.filter(e => e.isSpace)
            .sort((a, b) => (a.rawIndex - b.rawIndex))
        const inserts = Array.from({ length: glyphs.length + 1 }, () => [])
        const occupied = new Set()
        // Map a space to the pair of glyphs it sits between in the raw
        // stream when that pair is also adjacent in logical u order.
        // That is exact for upright/stream-clean rotated content (and for
        // PDFium space points that land inside the following glyph box);
        // fall back to geometric gap position for reordered chunks.
        const glyphIndexByRaw = new Map(glyphs.map((g, i) => [g.rawIndex, i]))
        const rawSorted = sg.entries.slice()
            .sort((a, b) => a.rawIndex - b.rawIndex)
        const prevGlyph = new Map()
        const nextGlyph = new Map()
        let lastGlyph = null
        for (const e of rawSorted) {
            if (!e.isSpace) lastGlyph = e
            else prevGlyph.set(e.rawIndex, lastGlyph)
        }
        let nextGlyphRef = null
        for (let i = rawSorted.length - 1; i >= 0; i--) {
            const e = rawSorted[i]
            if (!e.isSpace) nextGlyphRef = e
            else nextGlyph.set(e.rawIndex, nextGlyphRef)
        }
        // PDFium's rotated text extraction synthesizes zero-width fs=1
        // space entries at line/chunk boundaries (81 extra on yang p0
        // /Rotate 180); when the page content is upside-down in display
        // (rotation 180 with inferred reading sign < 0) drop those
        // synthetic edge/no-gap entries but keep real word-gap spaces.
        const dropSyntheticSpaces = rotation === 180 && sign < 0
        for (const sp of spaces) {
            const spU = sp.u0 + sp.hu / 2
            let k = -1
            const pg = prevGlyph.get(sp.rawIndex)
            const ng = nextGlyph.get(sp.rawIndex)
            if (pg && ng) {
                const pi = glyphIndexByRaw.get(pg.rawIndex)
                const ni = glyphIndexByRaw.get(ng.rawIndex)
                if (pi != null && ni != null && ni === pi + 1) k = ni
            } else if (pg) {
                const pi = glyphIndexByRaw.get(pg.rawIndex)
                if (pi === glyphs.length - 1) k = glyphs.length
            } else if (ng) {
                const ni = glyphIndexByRaw.get(ng.rawIndex)
                if (ni === 0) k = 0
            }
            if (k < 0) {
                k = 0
                while (k < glyphs.length && glyphs[k].uMid < spU - 1e-6) k++
            }
            if (dropSyntheticSpaces && sp.u === 32 && sp.hu < 1e-6
                && Math.abs(sp.fs - 1) < 0.1) {
                const mid = k > 0 && k < glyphs.length
                const gapW = mid ? glyphs[k].u0 - glyphs[k - 1].u1 : Infinity
                // A zero-width fs=1 space whose point is wildly outside
                // the segment (>=5 line heights) is a displaced original
                // boundary space from PDFium's stream order; keep it.
                // Edge spaces at/near the glyph box are synthetic chunk
                // cuts, as are zero-gap spaces inside a word.
                const edgeDist = mid || !glyphs.length ? 0
                    : Math.min(Math.abs(spU - glyphs[0].u0),
                        Math.abs(spU - glyphs[glyphs.length - 1].u1))
                const keepFarEdge = !mid && glyphs.length > 0
                    && edgeDist >= medH * 5
                if (!keepFarEdge && (!mid || gapW < 0.2)) continue
            }
            inserts[k].push(sp)
            occupied.add(k)
        }
        // PDFium also drops a few real spaces on rotated pages (e.g.
        // d→L, comma→Q, .→1 gaps of ~2.2-2.8pt). If a pair of real
        // glyphs on the same sorted segment has an unspaced word-sized
        // gap, restore one logical space there. Zero-width characters
        // (U+200B) are excluded so their decorative gap is untouched.
        for (let i = 0; i < glyphs.length - 1; i++) {
            const k = i + 1
            if (occupied.has(k)) continue
            const g1 = glyphs[i]
            const g2 = glyphs[i + 1]
            if (!(g1.hu > 1e-6) || !(g2.hu > 1e-6)) continue
            if (g2.u0 - g1.u1 >= 2.0) {
                inserts[k].push({ isSpace: true, str: ' ', u: 32, rawIndex: -1 })
                occupied.add(k)
            }
        }
        const rawOrdered = []
        for (let i = 0; i <= glyphs.length; i++) {
            for (const sp of inserts[i]) rawOrdered.push(sp)
            if (i < glyphs.length) rawOrdered.push(glyphs[i])
        }
        const segRuns = []
        let pendingSpaces = ''
        let cur = null
        for (const e of rawOrdered) {
            if (e.isSpace) {
                if (cur) cur.str += e.str
                else pendingSpaces += e.str
                continue
            }
            const hv = e.hv
            const verticalCompatible = cur && cur.hv > 0 && hv > 0
                && Math.abs(hv - cur.hv) <= Math.max(0.25 * Math.max(hv, cur.hv), 0.5)
                && Math.abs(e.vMid - cur.vMid) <= Math.max(0.35 * Math.max(hv, cur.hv), 0.8)
            const refH = Math.max(1, cur ? cur.hv : hv, hv)
            const gap = cur ? e.u0 - cur.uEnd : 0
            const chunkJump = cur
                && (gap < -Math.max(1.5 * refH, 1.5)
                    || gap > Math.max(4 * refH, 20))
            if (!cur || !verticalCompatible || chunkJump) {
                if (cur) segRuns.push(cur)
                cur = {
                    str: pendingSpaces + e.str,
                    fs: e.fs > 0 ? e.fs : 10,
                    hv, vMid: e.vMid, styleCount: 1,
                    uStart: e.u0, uEnd: e.u1, rawStart: e.rawIndex,
                    x0: e.d.x0, y0: e.d.y0, x1: e.d.x1, y1: e.d.y1,
                }
                pendingSpaces = ''
            } else {
                cur.str += e.str
                if (e.u1 > cur.uEnd) cur.uEnd = e.u1
                if (e.d.x0 < cur.x0) cur.x0 = e.d.x0
                if (e.d.y0 < cur.y0) cur.y0 = e.d.y0
                if (e.d.x1 > cur.x1) cur.x1 = e.d.x1
                if (e.d.y1 > cur.y1) cur.y1 = e.d.y1
                const n = cur.styleCount
                cur.vMid = (cur.vMid * n + e.vMid) / (n + 1)
                cur.hv = (cur.hv * n + hv) / (n + 1)
                cur.styleCount = n + 1
            }
        }
        if (cur) segRuns.push(cur)
        // Reorder chunks (e.g. /Rotate 180 PDFium chunk order) by their
        // display/logical u start; raw order is the tie-break.
        segRuns.sort((a, b) => (a.uStart - b.uStart) || (a.rawStart - b.rawStart))
        if (segRuns.length) runsBySegment.push(segRuns)
    }

    // Build canonical text and item offsets in the SAME order as the
    // runs above; DOM emits one span per item.str and one <br> per
    // hasEOL item, so offsets/DOM stay 1:1.
    const items = []
    let text = ''
    for (let si = 0; si < runsBySegment.length; si++) {
        const segRuns = runsBySegment[si]
        for (let ri = 0; ri < segRuns.length; ri++) {
            const r = segRuns[ri]
            if (!r.str) continue
            const start = text.length
            text += r.str
            const hasEOL = ri === segRuns.length - 1 && si < runsBySegment.length - 1
            if (hasEOL) text += '\n'
            items.push({
                str: r.str, start, end: text.length, hasEOL,
                transform: [r.fs, 0, 0, r.fs, r.x0, dispH - r.y0],
                width: r.x1 - r.x0, height: r.y1 - r.y0, fs: r.fs,
                x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1,
            })
        }
    }
    return { text, items, runs: items, pageW, pageH, dispW, dispH, rotation }
}


const buildPdfiumTextModel = (data, fallbackDims = null) => {
    const chars = Array.isArray(data) ? data : (data?.chars || [])
    let rotation = pdfiumRotationOf(
        Array.isArray(data) ? fallbackDims?.rotation : data?.rotation)
    let pageW = Array.isArray(data) ? NaN : Number(data?.pageW)
    let pageH = Array.isArray(data) ? NaN : Number(data?.pageH)
    if (!(pageW > 0) || !(pageH > 0)) {
        if (fallbackDims && fallbackDims.width > 0 && fallbackDims.height > 0) {
            const swapped = rotation === 90 || rotation === 270
            pageW = swapped ? fallbackDims.height : fallbackDims.width
            pageH = swapped ? fallbackDims.width : fallbackDims.height
        } else {
            pageW = 0
            pageH = 0
            for (const ch of chars) {
                if (Number.isFinite(ch?.x1)) pageW = Math.max(pageW, Math.abs(ch.x1))
                if (Number.isFinite(ch?.y1)) pageH = Math.max(pageH, Math.abs(ch.y1))
            }
        }
    }
    const disp = pdfiumDisplayDims(pageW, pageH, rotation)
    const dispW = disp.width
    const dispH = disp.height
    const swapped = rotation === 90 || rotation === 270
    if (rotation !== 0) {
        return buildRotatedPdfiumTextModel({
            chars, pageW, pageH, rotation, dispW, dispH,
        })
    }

    let text = ''
    const items = []
    let cur = null // {str,start,fs,x0,y0,x1,y1, cross0,cross1, sEnd,lastFs}
    let skipNextLF = false

    const finalizeRun = hasEOL => {
        if (!cur) return
        if (hasEOL) text += '\n'
        items.push({
            str: cur.str, start: cur.start, end: text.length, hasEOL: !!hasEOL,
            transform: [cur.fs, 0, 0, cur.fs, cur.x0, dispH - cur.y0],
            width: cur.x1 - cur.x0, height: cur.y1 - cur.y0, fs: cur.fs,
            x0: cur.x0, y0: cur.y0, x1: cur.x1, y1: cur.y1,
        })
        cur = null
    }
    const emitEmptyBreak = () => {
        const start = text.length
        text += '\n'
        items.push({
            str: '', start, end: text.length, hasEOL: true,
            transform: [0, 0, 0, 0, 0, dispH],
            width: 0, height: 0, fs: 0, x0: 0, y0: 0, x1: 0, y1: 0,
        })
    }

    for (const ch of chars) {
        if (!ch) continue
        let u = typeof ch.u === 'number' ? ch.u
            : (typeof ch.ch === 'string' && ch.ch ? ch.ch.codePointAt(0) : NaN)
        if (!Number.isFinite(u)) continue
        if (u === 13 || u === 10) {
            if (u === 10 && skipNextLF) { skipNextLF = false; continue }
            skipNextLF = u === 13
            if (cur) finalizeRun(true); else emitEmptyBreak()
            continue
        }
        skipNextLF = false
        const str = pdfiumModelChar(u)
        if (str == null) continue
        const { x0: rx0, y0: ry0, x1: rx1, y1: ry1 } = ch
        if (!Number.isFinite(rx0) || !Number.isFinite(ry0)
            || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue
        const d = pdfiumDisplayRect(rx0, ry0, rx1, ry1, pageW, pageH, rotation)
        let fs = Number(ch.fs)
        if (!(fs > 0)) {
            // Glyph height is across the line: unrotated y for 0/180,
            // unrotated x for 90/270.
            fs = swapped ? Math.abs(rx1 - rx0) : Math.abs(ry1 - ry0)
        }
        if (!(fs > 0)) fs = cur?.fs || 10
        // Cross-axis range (line identity) and along-axis reading
        // coordinate (gaps / backwards jumps), in display space.
        const cross0 = swapped ? d.x0 : d.y0
        const cross1 = swapped ? d.x1 : d.y1
        let s0, s1
        if (rotation === 90) { s0 = d.y0; s1 = d.y1 }
        else if (rotation === 180) { s0 = -d.x1; s1 = -d.x0 }
        else if (rotation === 270) { s0 = -d.y1; s1 = -d.y0 }
        else { s0 = d.x0; s1 = d.x1 }

        if (cur) {
            const crossOverlap = Math.min(cross1, cur.cross1)
                - Math.max(cross0, cur.cross0)
            const crossMinLen = Math.max(0.01,
                Math.min(cross1 - cross0, cur.cross1 - cur.cross0))
            const crossCentreDelta = Math.abs(
                (cross0 + cross1) / 2 - (cur.cross0 + cur.cross1) / 2)
            const refFs = Math.max(cur.fs, fs)
            const sameLine = crossOverlap > 0.5 * crossMinLen
                || crossCentreDelta <= refFs * 0.5
            const sameFs = Math.abs(fs - cur.fs) <= 0.01
            const gap = s0 - cur.sEnd
            if (!sameLine || !sameFs || gap > 2 * refFs || gap < -refFs) {
                // PDFium does not reliably emit CR/LF chars between
                // lines: on ANY line change, synthesize the EOL so
                // canonical text and the DOM <br> count still break
                // lines. (Narrowed from requiring a backwards jump:
                // the stream order is reading order, so a cross-line
                // char is a new line even when it starts forward —
                // e.g. the next column's first line after a short
                // previous line. Superscript/subscript splits may
                // gain a spurious break; normalized search is
                // whitespace-insensitive, so impact is cosmetic.)
                // When the stream DID emit a break char, the run was
                // already finalized and no split happens.
                const synthEOL = !sameLine
                finalizeRun(synthEOL)
            }
        }
        if (!cur) {
            cur = {
                str: '', start: text.length, fs,
                x0: d.x0, y0: d.y0, x1: d.x1, y1: d.y1,
                cross0, cross1, sEnd: s1,
            }
        }
        cur.str += str
        text += str
        cur.x0 = Math.min(cur.x0, d.x0); cur.y0 = Math.min(cur.y0, d.y0)
        cur.x1 = Math.max(cur.x1, d.x1); cur.y1 = Math.max(cur.y1, d.y1)
        cur.cross0 = Math.min(cur.cross0, cross0)
        cur.cross1 = Math.max(cur.cross1, cross1)
        cur.sEnd = s1
    }
    if (cur) finalizeRun(false)
    return {
        text, items, runs: items,
        pageW, pageH, dispW, dispH, rotation,
    }
}

export class PdfPageStack {
    #container
    #view
    #settings
    #callbacks
    // [{ index, sectionEl, pageEl, canvas, sharpCanvas, scratchCanvas,
    //    clip, clipCapable, clipToken, clipTask, clipRendering,
    //    textLayerEl, linkLayerEl, zoomIdleHandle, zoomIdleKind,
    //    overlayer, renderTask, dims, rendered, rendering, token,
    //    canvasPainted, sharpIdleHandle, sharpIdleKind, textLayerDone,
    //    linkLayerDone, canvasReadyPromise, lastScale }]
    // `rendered` = text/link layers landed (selection/search gate
    // on it); `canvasPainted` = base raster landed (stash/positioning
    // gate on it). They deliberately diverge during the async layer
    // phase after a raster paints.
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
    #dprQuery = null
    #dprQueryHandler = null
    // Held across the frame that delivers scroll events caused by internal
    // scrollTop writes (#relayout / #restoreScrollAnchor / bottom-pin RO) so
    // the reader's header auto-hide can ignore them via isRelayouting() /
    // isRestoringScroll(). Released on the next rAF (after scroll events
    // fire for writes made in the previous task/frame).
    #relayoutingCount = 0
    #restoringScrollCount = 0
    #relayoutingReleaseRaf = 0
    #restoringScrollReleaseRaf = 0
    #reportScrollTimer = 0
    #renderFailureNotified = false
    #baseWidth = 0
    #gapPx = 22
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
    #textModels = new Map() // page index -> canonical text model (resolved, LRU)
    #textModelChars = 0 // sum of cached model.text.length (primary LRU bound)
    #textModelGeneration = 0 // bumped on open/destroy; stale fetches must not re-cache
    // Detached rendered subtrees for recently unloaded pages (LRU):
    // index -> { canvas, textLayerEl, linkLayerEl, width, height, lastScale }
    #bitmapCache = new Map()
    #bitmapCachePixels = 0
    // Prefix-sum page geometry (content coords), recomputed arithmetically
    // when dims/width change; used for active-page search + retention so
    // scroll handling does not read rects for every page.
    #layoutDirty = true
    #layoutTops = null
    #layoutHeights = null
    #layoutTotal = 0
    #layoutPadTop = 0
    #padTopCache = null // getComputedStyle paddingTop, cached until #relayout
    #dimsUniform = false
    #textModelPromises = new Map() // page index -> Promise<model>
    #renderQueue = [] // [{ entry, token, urgent, resolve }] waiting for a base-render slot
    #activeBaseRenders = 0
    #sharpClipRaf = 0
    #pdfAnnotations = new Map() // annotation id -> stored PDF highlight clone
    #searchToken = 0
    #searchMatchesByPage = new Map() // page index -> [pdfHit]
    #flashTimer = null
    #aiSearchToken = 0 // cancels superseded AI text searches only
    #aiTocPages = new Map() // TOC href -> zero-based page index (or null)
    // Set once a links fetch fails for this book: links are decorative,
    // so stop paying a failing worker round-trip per page (the layer
    // simply stays empty). Reset on open().
    #linksUnavailable = false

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

    // True while this surface is writing scrollTop itself (relayout anchor
    // restore, bottom-pin re-assert, page dims compensation, zoom focal
    // placement, programmatic goTo). The reader's header auto-hide checks
    // this (alongside isRelayouting) to ignore scroll events that are not
    // user intent. Held through the next animation frame so the async
    // scroll event caused by the write still observes the flag.
    isRestoringScroll() {
        return this.#restoringScrollCount > 0 || this.#anchorApplyDepth > 0
    }

    // True while #relayout is applying a layout change (held through the
    // next frame for the same scroll-event ordering reason).
    isRelayouting() {
        return this.#relayoutingCount > 0
    }

    #markRestoringScroll() {
        this.#restoringScrollCount++
        if (this.#restoringScrollReleaseRaf) return
        this.#restoringScrollReleaseRaf = requestAnimationFrame(() => {
            this.#restoringScrollReleaseRaf = 0
            this.#restoringScrollCount = 0
        })
    }

    #markRelayouting() {
        this.#relayoutingCount++
        if (this.#relayoutingReleaseRaf) return
        this.#relayoutingReleaseRaf = requestAnimationFrame(() => {
            this.#relayoutingReleaseRaf = 0
            this.#relayoutingCount = 0
        })
    }

    #cancelReportScroll() {
        if (this.#reportScrollTimer) {
            clearTimeout(this.#reportScrollTimer)
            this.#reportScrollTimer = 0
        }
    }

    #scheduleReportScroll() {
        this.#cancelReportScroll()
        this.#reportScrollTimer = setTimeout(() => {
            this.#reportScrollTimer = 0
            this.#runScrollSettle()
        }, 90)
    }

    // Shared body of the 90ms scroll-settle debounce and the synchronous
    // flushProgress() handoff used by the reader before close/pagehide.
    #runScrollSettle({ force = false, progressOnly = false } = {}) {
        if (this.#destroyed || !this.#pages.length) return
        if (!force && this.#isProgrammaticScroll) return
        if (!force && this.#anchorApplyDepth > 0) return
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
        if (!progressOnly) {
            // Free far canvases promptly after fast scrolls and keep the
            // sharp overlay covering the visible region at high zoom.
            // Both are no-ops while a pinch preview is transforming.
            this.#retainNearViewport()
            this.#ensureSharpClips()
        }
        this.#emitProgressFromScroll()
    }

    // Reader/app handoff: drain the pending scroll-settle debounce now and
    // capture/emit the current position synchronously (used before close /
    // pagehide so persisted progress is never 90ms stale).
    flushProgress() {
        if (this.#destroyed || !this.#pages.length) return
        this.#cancelReportScroll()
        if (this.#anchorCaptureRaf) {
            cancelAnimationFrame(this.#anchorCaptureRaf)
            this.#anchorCaptureRaf = 0
        }
        this.#runScrollSettle({ force: true, progressOnly: true })
    }

    async open(startTarget = null) {
        this.#bitmapCache.clear()
        this.#bitmapCachePixels = 0
        this.#layoutDirty = true
        this.#dimsUniform = false
        this.#renderFailureNotified = false
        this.#cancelReportScroll()
        const book = this.#view.book
        // A fresh surface always starts at fit-width; a previous book's
        // zoom (or a pinch in flight across a re-open) must not leak in.
        if (this.#pinch) this.#cancelPinch()
        this.#zoom = 1
        this.#zoomBadge = null
        this.#currentPdfLocation = null
        this.#textModels.clear()
        this.#textModelPromises.clear()
        this.#textModelChars = 0
        this.#textModelGeneration++
        // Queued renders belong to the previous book's entries; drop
        // them (granted renders still settle and release their slots).
        for (const job of this.#renderQueue.splice(0)) job.resolve(false)
        this.#pdfAnnotations.clear()
        this.#searchMatchesByPage.clear()
        this.#searchToken++
        this.#aiSearchToken++
        this.#aiTocPages.clear()
        this.#linksUnavailable = false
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
            firstDims = await this.#getBookDims(0)
            // Normalize quadrant-index rotation to degrees (see
            // #setEntryDims); page 1's dims seed every placeholder.
            if (firstDims) {
                firstDims = { ...firstDims, rotation: pdfiumRotationOf(firstDims.rotation) }
            }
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
            // Lite shell: canvas/layers are created lazily by #ensurePageDom
            // when the page first renders. A 1,000-page book starts as
            // 2 nodes/page instead of 8, and open() stops paying for DOM
            // nobody will look at yet.
            sectionEl.append(pageEl)
            column.append(sectionEl)

            return {
                index,
                sectionEl,
                pageEl,
                canvas: null,
                sharpCanvas: null,
                scratchCanvas: null,
                zoomIdleHandle: null,
                zoomIdleKind: null,
                clip: null,
                clipCapable: false,
                clipToken: 0,
                clipTask: null,
                clipRendering: null,
                textLayerEl: null,
                linkLayerEl: null,
                highlightLayer: null,
                searchLayer: null,
                overlayer: null,
                renderTask: null,
                dims: index === 0 ? firstDims : null,
                estimatedDims: firstDims,
                rendered: false,
                rendering: null,
                token: 0,
                canvasPainted: false,
                sharpIdleHandle: null,
                sharpIdleKind: null,
                textLayerDone: false,
                linkLayerDone: false,
                canvasReadyPromise: null,
                forcePendingPromise: null,
                forcePendingUrgent: false,
                lastScale: 0,
            }
        })

        this.#gapPx = this.#measureGap()
        // Read the column width ONCE before styling pages: #applyEntrySize
        // writes styles, so calling #columnWidth() per page forced a full
        // style/layout recalc per page (~700-2600ms on a 1,376pp book).
        const initialWidth = this.#columnWidth()
        for (const entry of this.#pages) this.#applyEntrySize(entry, initialWidth)

        this.#observer = new IntersectionObserver(intersecting => {
            // Nearest pages first: the single PDF.js worker is FIFO, so
            // enqueue order is render order.
            const sorted = [...intersecting].sort((a, b) =>
                Math.abs(a.boundingClientRect.top) - Math.abs(b.boundingClientRect.top))
            for (const io of sorted) {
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
            rootMargin: '900px 0px',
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
                this.#markRestoringScroll()
                this.#container.scrollTop = max
                this.#lastAnchorRestoreTop = this.#container.scrollTop
            }
            this.#bottomPinMaxScroll = max
        })
        this.#containerResizeObs.observe(this.#container)

        this.#resizeHandler = () => this.#relayout()
        window.addEventListener('resize', this.#resizeHandler)

        this.#scrollHandler = () => {
            if (this.#destroyed) return
            this.#callbacks.onScrollStart?.()
            this.#scheduleReportScroll()
            // Light capture on the next frame so a resize landing right
            // after a scroll (before the 90ms settle) still has a fresh
            // anchor: page/gap fraction only, no caret/segment reads.
            // The settle capture above refines it to a text anchor.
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
                        this.#captureScrollAnchor({ force: true, light: true })
                    }
                })
            }
        }
        this.#container.addEventListener('scroll', this.#scrollHandler, { passive: true })

        this.#bindContainerEvents()
        this.#bindPinchZoom()
        this.#bindDprWatcher()

        // Position at the resume/TOC target before background discovery
        // starts moving placeholders around.
        const resolved = startTarget != null
            ? await this.#resolveTarget(startTarget)
            : { index: 0 }
        const startEntry = this.#pages[resolved.index] || this.#pages[0]
        if (startEntry) {
            await this.#ensureDims(startEntry)
            this.#applyEntrySize(startEntry)
            // Urgent: dequeues ahead of observer/zoom renders; resolves
            // at canvasPainted so positioning never waits on text.
            await this.#renderPage(startEntry, { urgent: true })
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
    #cssSizeFor(entry, widthOverride = null) {
        const dims = entry.dims || entry.estimatedDims || FALLBACK_DIMS
        // #columnWidth() already includes the zoom multiplier. Multiplying
        // by #zoom here would make future pinch zoom scale quadratically.
        const width = widthOverride != null ? widthOverride : this.#columnWidth()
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

    #applyEntrySize(entry, widthOverride = null) {
        // The page box is about to change size; any sharp clip rendered
        // for the old box would be misaligned until its re-render lands.
        this.#hideSharp(entry)
        const { width, dims } = this.#cssSizeFor(entry, widthOverride)
        // Page boxes are CSS aspect-ratio boxes. Rewriting width/height on
        // every page during resize/sidebar animation was the main jank.
        entry.pageEl.style.removeProperty('width')
        entry.pageEl.style.removeProperty('height')
        entry.pageEl.style.setProperty('--pdf-aspect', `${dims.width} / ${dims.height}`)
        // Our text-layer spans size themselves from these custom
        // properties: `--scale-factor` is CSS px per DISPLAY point
        // (column width / display dims.width, which already includes
        // /UserUnit and the 90/270 swap), and span font sizes are
        // `calc(fs * var(--scale-factor) * 1px)`. Updating this var on
        // relayout/zoom rescales every mounted span with no DOM rebuild.
        entry.pageEl.style.setProperty('--scale-factor', String(width / dims.width))
        entry.pageEl.style.setProperty('--user-unit', String(dims.userUnit || 1))
        entry.pageEl.dataset.rotation = String(dims.rotation || 0)
        // Never stamp data-main-rotation here: the old viewer stylesheet
        // rotated every element carrying it, and the page box already has
        // rotated dimensions; our spans bake rotation into their own
        // inline transforms instead.
    }

    // --- PDFium client adapters ---
    // The book wrapper exposes the PdfiumBook surface as
    // book.renderPageToCanvas / book.getTextContentData /
    // book.getLinks / book.getPageDims (delegating to book.pdfium).
    // Prefer the wrapper methods; fall back to book.pdfium.* so a
    // half-wired wrapper degrades instead of throwing on every page.
    async #getBookDims(index) {
        const book = this.#view.book
        if (typeof book?.getPageDims === 'function') return book.getPageDims(index)
        if (typeof book?.pdfium?.getPageDims === 'function') {
            return book.pdfium.getPageDims(index)
        }
        throw new Error('PDFium page-dims API unavailable')
    }

    async #fetchPdfiumText(index) {
        const book = this.#view.book
        if (typeof book?.getTextContentData === 'function') {
            return book.getTextContentData(index)
        }
        if (typeof book?.pdfium?.getText === 'function') {
            return book.pdfium.getText(index)
        }
        if (typeof book?.getText === 'function') return book.getText(index)
        throw new Error('PDFium text API unavailable')
    }

    // Draw the page bitmap into `canvas` (already sized by the caller to
    // outW x outH). Sharp-clip contract: fullW/fullH are the FULL page
    // size in output px at the clip's scale and region {x,y,w,h} (same
    // output px) opts into the worker's region render (matrix clip
    // for rotation 0, transparent full-size crop fallback otherwise,
    // typed render-too-large over caps). offsetX/offsetY still name
    // the crop window as fallback. For a base render fullW/outW and
    // fullH/outH are the same size, offset 0, no region.
    async #renderPdfiumPage(index, canvas, { outW, outH, offsetX = 0, offsetY = 0, fullW, fullH, region }) {
        const book = this.#view.book
        const opts = {
            outW, outH, offsetX, offsetY, offsetXPx: offsetX, offsetYPx: offsetY,
        }
        if (fullW > 0) opts.fullW = Math.round(fullW)
        if (fullH > 0) opts.fullH = Math.round(fullH)
        if (region && typeof region === 'object') {
            opts.region = {
                x: Math.round(region.x || 0), y: Math.round(region.y || 0),
                w: Math.round(region.w || outW), h: Math.round(region.h || outH),
            }
        }
        if (typeof book?.renderPageToCanvas === 'function') {
            return book.renderPageToCanvas(index, canvas, opts)
        }
        if (typeof book?.pdfium?.renderPage === 'function') {
            return book.pdfium.renderPage(index, canvas, opts)
        }
        if (typeof book?.renderPage === 'function') {
            return book.renderPage(index, canvas, opts)
        }
        throw new Error('PDFium render API unavailable')
    }

    // Link annotations for a page: [{ rect:[x0,y0,x1,y1], url?, dest? }]
    // with rects in unrotated user space. PDF annotations' own
    // appearances are already painted into the bitmap by PDFium, so
    // only links need DOM (for hit-testing/clicks). Falls back to
    // filtering the client's annotation list to Link subtypes.
    async #fetchPdfiumLinks(index) {
        const book = this.#view.book
        let links = null
        if (typeof book?.getLinks === 'function') links = await book.getLinks(index)
        else if (typeof book?.pdfium?.getLinks === 'function') {
            links = await book.pdfium.getLinks(index)
        }
        if (Array.isArray(links)) return links
        if (Array.isArray(links?.links)) return links.links
        let anns = null
        if (typeof book?.getAnnotations === 'function') anns = await book.getAnnotations(index)
        else if (typeof book?.pdfium?.getAnnotations === 'function') {
            anns = await book.pdfium.getAnnotations(index)
        }
        if (!Array.isArray(anns)) return []
        return anns.filter(a =>
            a && (a.subtype === 'Link' || a.url || a.dest))
    }

    async #ensureDims(entry) {
        if (entry.dims) return entry.dims
        if (this.#dimsUniform && entry.estimatedDims) {
            // Sampled pages all shared page 1's aspect: skip the worker
            // round-trip entirely (the box is identical either way).
            this.#setEntryDims(entry, { ...entry.estimatedDims })
            return entry.dims
        }
        let dims
        try {
            dims = await this.#getBookDims(entry.index)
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
    // Returns true when the assigned box is identical to the box the
    // page already reserves (fast path or same-object), so callers
    // like #applyDiscoveredDims can skip a redundant force re-render.
    #setEntryDims(entry, dims) {
        if (!entry || !dims) return false
        if (entry.dims === dims) return true
        // Normalize rotation to degrees at ingress: the worker
        // reports quadrants (0..3), older engines report degrees;
        // entry.dims.rotation is degrees everywhere below this point.
        if (pdfiumRotationOf(dims.rotation) !== (dims.rotation || 0)) {
            dims = { ...dims, rotation: pdfiumRotationOf(dims.rotation) }
        }
        const container = this.#container
        const trackAnchor = this.#positioned && !this.#destroyed
        // Effective old box: before the first real assignment the
        // reserved box is driven by estimatedDims (#cssSizeFor falls
        // back to it), so the fast path must compare against that —
        // comparing only entry.dims (null) made it unreachable for
        // exactly the first assignments it exists for.
        const oldDims = entry.dims || entry.estimatedDims
        // Identical-box fast path: width AND height equal (rotation and
        // userUnit ride along in scale-1 viewport dims — a different
        // rotation/userUnit would change them) means aspect,
        // --scale-factor and reserved height are all unchanged, so
        // style writes and rect reads are pure waste. This is the
        // uniform-book discovery path: hundreds of pages assigned
        // page-1-shaped copies. Assign + layoutDirty only; the
        // compensation delta is zero by construction and a frozen
        // anchor's fractions stay valid against the identical box, so
        // no anchor invalidation either. Aspect equal but absolute
        // dims different does NOT take this path: --scale-factor
        // (column width / dims.width) changes, so #applyEntrySize must
        // still run below (its arithmetic delta is still zero).
        if (oldDims && oldDims.width === dims.width
            && oldDims.height === dims.height
            && (oldDims.rotation || 0) === (dims.rotation || 0)
            && (oldDims.userUnit || 1) === (dims.userUnit || 1)) {
            entry.dims = dims
            this.#layoutDirty = true
            const section = this.#view.book.sections?.[entry.index]
            if (section) section.size = Math.round(1000 * dims.height / dims.width)
            return true
        }
        // Arithmetic before-geometry: prefix-sum layout top + aspect
        // height at the current column width. The compensation delta
        // is newHeight-oldHeight at the SAME column width, so it needs
        // no live rects — #cssSizeFor derives both sides from
        // entry.dims (old before assign, new after), and the reserved
        // box is exactly that aspect box. EXCEPT near the boundary:
        // arithmetic tops are exact only when every page at/above this
        // one has real dims, and the above-viewport test below is only
        // safe far from it. When the entry is within 2 pages of the
        // page at scrollTop, or any page at/above it still carries
        // estimated dims, re-read live top/height for the condition
        // (the delta itself stays arithmetic-after minus live-before,
        // subpixel apart). Far-above bulk discovery with all-real
        // dims above keeps the arithmetic path.
        let beforeTop = 0
        let beforeHeight = 0
        const scrollTop = trackAnchor ? container.scrollTop : 0
        if (trackAnchor) {
            this.#ensureLayout()
            beforeTop = this.#layoutTops?.[entry.index] || 0
            beforeHeight = this.#cssSizeFor(entry).height
            const atScroll = this.#entryAtY(scrollTop)
            let useLive = atScroll ? entry.index >= atScroll.index - 2 : true
            if (!useLive) {
                for (let i = 0; i <= entry.index; i++) {
                    if (!this.#pages[i]?.dims) { useLive = true; break }
                }
            }
            if (useLive) {
                beforeTop = this.#entryTop(entry)
                beforeHeight = entry.pageEl.getBoundingClientRect().height
            }
        }

        entry.dims = dims
        this.#layoutDirty = true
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

        if (!trackAnchor) return false
        const afterHeight = this.#cssSizeFor(entry).height
        const delta = afterHeight - beforeHeight
        if (delta && beforeTop + beforeHeight <= scrollTop + 1) {
            this.#markRestoringScroll()
            container.scrollTop = scrollTop + delta
        }
        return false
    }

    async #discoverDims(nearIndex) {
        // Windowed discovery: sample the nearest pages first; if they all
        // share page 1's aspect the book is uniform-sized and further
        // discovery is wasted worker round-trips. Non-uniform books only
        // discover a window around the reading position — pages further
        // away get real dims via #ensureDims when they render.
        const near = this.#pages
            .filter(entry => !entry.dims
                && Math.abs(entry.index - nearIndex) <= DISCOVERY_WINDOW)
            .map(entry => entry.index)
            .sort((a, b) => Math.abs(a - nearIndex) - Math.abs(b - nearIndex))
        const sample = near.slice(0, 8)
        if (sample.length) {
            const first = this.#pages[0]?.dims || this.#pages[0]?.estimatedDims
            let uniform = !!first
            for (const index of sample) {
                if (index === 0) continue
                const entry = this.#pages[index]
                try { await this.#ensureDims(entry) } catch { uniform = false }
                const d = entry?.dims
                if (!d || d.width !== first.width || d.height !== first.height
                    || (d.rotation || 0) !== (first.rotation || 0)) uniform = false
            }
            if (uniform) {
                this.#dimsUniform = true
                return
            }
        }
        const pending = near.filter(index => !this.#pages[index]?.dims)
        let cursor = 0
        const worker = async () => {
            while (!this.#destroyed && cursor < pending.length) {
                const index = pending[cursor++]
                const entry = this.#pages[index]
                if (!entry || entry.dims) continue
                let dims
                try {
                    dims = await this.#getBookDims(index)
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
        const identical = this.#setEntryDims(entry, dims)
        // Identical box: the bitmap was already rendered at exactly
        // this scale, so a force re-render would only repaint the
        // same pixels.
        if (!identical && (entry.rendered || entry.rendering)) {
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
        this.#markRelayouting()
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
        this.#layoutDirty = true
        this.#padTopCache = null
        // A width change also invalidates detached bitmap snapshots:
        // their pixel size no longer matches any future render.
        for (const index of [...this.#bitmapCache.keys()]) this.#dropBitmap(index)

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
                        this.#markRestoringScroll()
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
    // `light` (per-scroll-frame rAF captures): page/gap fraction only,
    // no caret probe or segment walk; the 90ms settle capture (full)
    // refines it to a text-line anchor at rest.
    #captureScrollAnchor({ force = false, light = false } = {}) {
        if (this.#destroyed || !this.#pages.length) return this.#scrollAnchor
        if (this.#anchorApplyDepth > 0) return this.#scrollAnchor
        if (!force && this.#anchorFrozen) return this.#scrollAnchor
        // Pinch/wheel previews transform page boxes; rects are not layout.
        if (this.#pinch?.previewing || this.#wheelZoom) {
            return this.#scrollAnchor
        }
        const container = this.#container
        const scrollTop = container.scrollTop
        // Light rAF captures exist to keep the CONTAINTER position fresh
        // for a resize landing mid-scroll. If a full (settle) capture
        // already anchored this exact position as a text anchor, a
        // light page-fraction capture would only downgrade it — skip.
        if (light && this.#scrollAnchor?.kind === 'text'
            && this.#scrollAnchor.scrollTopAtCapture != null
            && Math.abs(scrollTop - this.#scrollAnchor.scrollTopAtCapture) <= 2) {
            return this.#scrollAnchor
        }
        const maxScroll = Math.max(0,
            container.scrollHeight - container.clientHeight)
        let anchor = null
        if (scrollTop <= 0.5) {
            anchor = { kind: 'top' }
        } else if (scrollTop >= maxScroll - 1) {
            anchor = { kind: 'bottom' }
        } else {
            const contRect = container.getBoundingClientRect()
            // Bounded discovery (capture runs on scroll frames): 1) seed
            // by binary search over the prefix-sum layout, verified
            // against live rects at the seed and its +-1 neighbors; 2-4)
            // hit test / window / full scan only as fallbacks. Arithmetic
            // tops drift from live tops deep in a book (per-page rounding
            // and undiscovered aspects accumulate), so agreement is NOT
            // checked against the layout top — it is checked live: a
            // candidate is accepted only when the probe lies within its
            // live page+gap span (a couple px tolerance), which makes the
            // #anchorAroundEntry classification trustworthy. A seed off
            // by more than the +-1 window fails every candidate and
            // falls through. Restore math stays live-rect based either
            // way: seeding only picks the candidate.
            const seed = this.#entryAtY(scrollTop + 2)
            if (seed) {
                for (const cand of [seed, this.#pages[seed.index - 1],
                    this.#pages[seed.index + 1]]) {
                    if (!cand) continue
                    const candRect = cand.pageEl.getBoundingClientRect()
                    if (!candRect.height) continue
                    const liveTop = candRect.top - contRect.top + scrollTop
                    const liveBottom = liveTop + candRect.height
                    if (scrollTop < liveTop - this.#gapPx - 2
                        || scrollTop > liveBottom + 2) continue
                    anchor = this.#anchorAroundEntry(cand, scrollTop, contRect, light, candRect)
                    if (anchor) break
                }
            }
            // 2) Fallback: page actually under the stage-top point.
            if (!anchor) {
                const probeX = Math.max(contRect.left + 1,
                    Math.min(contRect.right - 1, contRect.left + contRect.width / 2))
                let hitEntry = null
                try {
                    const hitEl = document.elementFromPoint(probeX, contRect.top + 2)
                    if (hitEl) hitEntry = this.#pageEntryForNode(hitEl)
                } catch { /* fall through to the window search */ }
                if (hitEntry) anchor = this.#anchorAroundEntry(hitEntry, scrollTop, contRect, light)
            }
            // 3) Neighbors of the last emitted page (hit test missed:
            //    gap/padding at the probe point, or stage top offscreen).
            if (!anchor) {
                const cur = Math.max(0, Math.min(this.#pages.length - 1,
                    this.#currentBookIndex || 0))
                anchor = this.#anchorInRange(
                    Math.max(0, cur - 2),
                    Math.min(this.#pages.length - 1, cur + 2),
                    scrollTop, contRect, light)
            }
            // 4) Rare fallback: full scan (stale layout tops after a jump
            //    whose seed/hit test/windows all missed).
            if (!anchor) anchor = this.#anchorInRange(0, this.#pages.length - 1, scrollTop, contRect, light)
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
    #anchorAroundEntry(entry, scrollTop, contRect, light = false, knownRect = null) {
        // knownRect: the seed-verification read of this same element in
        // the same frame (no writes since) — reuse instead of re-reading.
        const pageRect = knownRect || entry.pageEl.getBoundingClientRect()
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
                    scrollTop, prevRect.top - contRect.top + scrollTop, light)
            }
            const after = scrollTop - prevBottom
            const before = top - scrollTop
            return after <= before
                ? { kind: 'gapAfter', pageIndex: prev.index, gapOffset: after }
                : { kind: 'gapBefore', pageIndex: entry.index, gapOffset: before }
        }
        return this.#anchorForPageAtTop(entry, pageRect, contRect, scrollTop, top, light)
    }

    // Same classification over an index range (window search, then the
    // full-scan fallback). Returns null when the probe is outside the
    // range instead of guessing a boundary anchor.
    #anchorInRange(start, end, scrollTop, contRect, light = false) {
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
                    entry, pageRect, contRect, scrollTop, top, light)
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
    #anchorForPageAtTop(entry, pageRect, contRect, scrollTop, pageTop, light = false) {
        const page = {
            kind: 'page',
            pageIndex: entry.index,
            pageFrac: (scrollTop - pageTop) / pageRect.height,
            viewportDy: 0,
        }
        // Light (per-scroll-frame) capture: page fraction only. The
        // caret probe and segment walk below cost DOM geometry reads
        // on every frame; the 90ms settle capture re-derives the
        // text-line anchor at rest. A relayout landing inside the
        // frame-to-settle window restores from this fraction (same
        // restore math; only sub-line precision is deferred to settle).
        if (light) return page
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
        this.#markRestoringScroll()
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
                        this.#markRestoringScroll()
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

    // --- PDFium text/link layer DOM ---
    // One <span> per canonical run, absolutely positioned in % of the
    // page box. Spans use a fixed reference font-size
    // `calc(100 * var(--scale-factor) * 1px)` (the var is set per page
    // in #applyEntrySize, so zoom/relayout rescales mounted spans with
    // no rebuild) and are then transformed on BOTH axes to the run's
    // display box. The raw FPDFText_GetFontSize is not trusted for CSS
    // sizing (nominal/unscaled for Form XObject text). Because every
    // span's reference size and target box scale by the same
    // --scale-factor, the computed scaleX/scaleY stay valid across
    // zoom without rebuilding the DOM. Span text is never mutated after
    // insertion, and each hasEOL run is followed by a <br>:
    // domOffsetAt/collectTextSegments count a <br> as the one canonical
    // '\n' and text-node lengths match run.str lengths, so selection
    // offsets, search marks and anchors keep working. Spaces between
    // runs live inside run.str (see the model builder), so no synthetic
    // space nodes are needed.
    #buildTextDom(entry, model) {
        const layer = entry.textLayerEl
        if (!layer || !model) return
        layer.replaceChildren()
        const { dispW, dispH, rotation } = model
        const pct = v => `${Math.max(0, Math.min(100, (Number.isFinite(v) ? v : 0) * 100))}%`
        const runSpans = [] // { span, boxW, boxH, rotate } for the box-fit pass below
        for (const item of model.items || []) {
            if (item.str) {
                const span = document.createElement('span')
                span.className = 'pdf-text-run'
                // Rotation: the run's display rect is already rotated;
                // rotate the span about its origin corner so its line
                // runs along the rect's long axis (see the quadrant map
                // in pdfiumDisplayRect).
                let left = item.x0
                let top = item.y0
                let rotate = ''
                if (rotation === 90) { left = item.x1; rotate = 'rotate(90deg)' }
                else if (rotation === 180) { left = item.x1; top = item.y1; rotate = 'rotate(180deg)' }
                else if (rotation === 270) { top = item.y1; rotate = 'rotate(-90deg)' }
                // Static presentation lives in the .pdf-text-run rule
                // (src/reader.css): position/z-index/whiteSpace/lineHeight/
                // color/cursor/fontSize/transform-origin. Only the two
                // per-run position values are inline, so the browser does
                // not re-parse a dozen style properties per span.
                span.style.left = pct(dispW > 0 ? left / dispW : 0)
                span.style.top = pct(dispH > 0 ? top / dispH : 0)
                span.textContent = item.str
                layer.append(span)
                // Display-space box of this run (x/y sizes in display
                // points, y from top). The second pass scales the span's
                // measured local text box onto this box on both axes.
                runSpans.push({
                    span,
                    boxW: item.x1 - item.x0,
                    boxH: item.y1 - item.y0,
                    rotate,
                })
            }
            if (item.hasEOL) {
                const br = document.createElement('br')
                br.setAttribute('aria-hidden', 'true')
                br.style.position = 'absolute'
                layer.append(br)
            }
        }
        // Box-fit pass: measure each span's layout box at the fixed
        // reference font size (offsetWidth/offsetHeight ignore transforms)
        // and scale BOTH axes so the transformed span matches the run's
        // PDFium display box exactly. For horizontal runs (0/180) the
        // local text advance is display X and local height is display Y;
        // for quarter-turn runs (90/270) the local advance maps to
        // display Y and local height to display X. rotate() comes FIRST
        // in the transform list, so scaleX/scaleY apply along the text's
        // own axes before rotation. Reads and writes are BATCHED (all
        // offsetWidth/Height reads first, then all transform writes):
        // interleaving them forces one full style/layout flush per span,
        // which is the dominant cost of a dense page's text layer on a
        // slow CPU. The target box uses the same CSS px per display point
        // as --scale-factor (#applyEntrySize), so the scale ratios remain
        // valid when zoom/relayout updates --scale-factor and rescales
        // every mounted span.
        const cssPerPt = dispW > 0
            ? (entry.pageEl.clientWidth || layer.clientWidth || 0) / dispW : 0
        if (cssPerPt > 0) {
            const n = runSpans.length
            const measured = new Float32Array(n * 2)
            for (let i = 0; i < n; i++) {
                const span = runSpans[i].span
                measured[i * 2] = span.offsetWidth
                measured[i * 2 + 1] = span.offsetHeight
            }
            const quarterTurn = rotation === 90 || rotation === 270
            for (let i = 0; i < n; i++) {
                const { span, boxW, boxH, rotate } = runSpans[i]
                const measuredW = measured[i * 2]
                const measuredH = measured[i * 2 + 1]
                if (!(measuredW > 0) || !(measuredH > 0)) continue
                const cssW = Math.max(0, boxW) * cssPerPt
                const cssH = Math.max(0, boxH) * cssPerPt
                // Local X extent (text advance) maps to display Y for
                // 90/270; local Y extent (line height/glyph box) maps to
                // display X.
                const targetLocalW = quarterTurn ? cssH : cssW
                const targetLocalH = quarterTurn ? cssW : cssH
                let scaleX = targetLocalW / measuredW
                let scaleY = targetLocalH / measuredH
                if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY)) continue
                // Sanity net only: legitimate CTM-scaled figure labels can
                // be ~100x smaller/larger than the reference font, and
                // tiny zero-box spaces clamp near zero rather than huge.
                scaleX = Math.max(PDFIUM_TEXT_SCALE_MIN,
                    Math.min(PDFIUM_TEXT_SCALE_MAX, scaleX))
                scaleY = Math.max(PDFIUM_TEXT_SCALE_MIN,
                    Math.min(PDFIUM_TEXT_SCALE_MAX, scaleY))
                span.style.transform = rotate
                    ? `${rotate} scaleX(${scaleX}) scaleY(${scaleY})`
                    : `scaleX(${scaleX}) scaleY(${scaleY})`
            }
        }
        // Mirror the old fix-up: a trailing endOfContent lets selection
        // extend to the bottom of the text layer. The dom helpers skip
        // it; expanding it to the full layer while selecting (the old
        // stylesheet did this via .selecting) is done inline here. It
        // must stay inert to hit-testing/selection (pointer-events:none,
        // user-select:none, z-index:0) because spans are z-index:1 and
        // the box covers them while expanded; otherwise it intercepts
        // the drag/mouseup and collapses every mouse selection.
        const endOfContent = document.createElement('div')
        endOfContent.className = 'endOfContent'
        endOfContent.setAttribute('aria-hidden', 'true')
        endOfContent.style.position = 'absolute'
        endOfContent.style.left = '0'
        endOfContent.style.right = '0'
        endOfContent.style.top = '100%'
        endOfContent.style.height = '1px'
        endOfContent.style.zIndex = '0'
        endOfContent.style.pointerEvents = 'none'
        endOfContent.style.userSelect = 'none'
        endOfContent.style.webkitUserSelect = 'none'
        layer.append(endOfContent)
        // Links must not swallow the drag that starts a selection
        // (the old stylesheet disabled annotation sections while
        // .textLayer.selecting). The link rects carry inline
        // pointer-events:auto, which a parent `none` does not
        // override, so toggle the children themselves. Cleanup also
        // listens on window + pointercancel: releasing a drag outside
        // the layer or a touch scroll taking over (pointercancel) must
        // not leave links disabled / the layer stuck in selecting.
        const setLinksPointerEvents = value => {
            const linkLayer = entry.linkLayerEl
            if (!linkLayer) return
            for (const el of linkLayer.children) el.style.pointerEvents = value
        }
        let selectionGesture = false
        const resetSelectionGesture = () => {
            if (!selectionGesture) return
            selectionGesture = false
            window.removeEventListener('pointerup', resetSelectionGesture, true)
            window.removeEventListener('pointercancel', resetSelectionGesture, true)
            layer.classList.remove('selecting')
            endOfContent.style.top = '100%'
            endOfContent.style.height = '1px'
            setLinksPointerEvents('auto')
            // Restore the link layer's creation value explicitly (not
            // ''): the layer itself stays pointer-events:none and only
            // its rect children re-enable hits.
            if (entry.linkLayerEl) entry.linkLayerEl.style.pointerEvents = 'none'
        }
        layer.onpointerdown = e => {
            if (e.button !== 0) return
            if (selectionGesture) resetSelectionGesture()
            selectionGesture = true
            window.addEventListener('pointerup', resetSelectionGesture, true)
            window.addEventListener('pointercancel', resetSelectionGesture, true)
            layer.classList.add('selecting')
            endOfContent.style.top = '0'
            endOfContent.style.height = '100%'
            setLinksPointerEvents('none')
        }
        layer.onpointerup = resetSelectionGesture
        layer.onpointercancel = resetSelectionGesture
        // Let #unloadPage/destroy remove any active window gesture
        // listeners (pointerdown can be followed by page unload/destroy
        // before pointerup/pointercancel ever arrives).
        entry.releaseSelectionGesture?.()
        entry.releaseSelectionGesture = resetSelectionGesture
    }

    // Link rect divs over the page (% positioned, like highlights).
    // Clicks are intercepted by the container handler via
    // data-pdf-link-url / data-pdf-dest. Only http(s)/mailto URLs may
    // leave the app; the handler enforces that, other schemes stay
    // inert. Rects arrive in unrotated user space and are mapped
    // through the same display transform as text chars.
    #buildLinkLayer(entry, links, geom) {
        const layer = entry.linkLayerEl
        if (!layer) return
        layer.replaceChildren()
        if (!Array.isArray(links) || !links.length || !geom) return
        const { pageW, pageH, rotation, dispW, dispH } = geom
        if (!(dispW > 0) || !(dispH > 0)) return
        for (const link of links) {
            if (!link) continue
            const r = link.rect || link.bbox
            const [rx0, ry0, rx1, ry1] = Array.isArray(r)
                ? r : [r?.x0, r?.y0, r?.x1, r?.y1]
            if (!Number.isFinite(rx0) || !Number.isFinite(ry0)
                || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue
            const d = pdfiumDisplayRect(rx0, ry0, rx1, ry1, pageW, pageH, rotation)
            const x = clamp01(d.x0 / dispW)
            const y = clamp01(d.y0 / dispH)
            const w = clamp01(d.x1 / dispW) - x
            const h = clamp01(d.y1 / dispH) - y
            if (!(w > 0) || !(h > 0)) continue
            const url = typeof link.url === 'string' ? link.url
                : typeof link.uri === 'string' ? link.uri
                    : typeof link.href === 'string' ? link.href : ''
            const el = document.createElement('div')
            el.className = 'pdf-link'
            if (url) {
                el.dataset.pdfLinkUrl = url
                el.title = url
            }
            if (link.dest != null) {
                try { el.dataset.pdfDest = JSON.stringify(link.dest) } catch { /* inert */ }
            }
            if (!el.dataset.pdfLinkUrl && !el.dataset.pdfDest) continue
            el.style.position = 'absolute'
            el.style.left = `${x * 100}%`
            el.style.top = `${y * 100}%`
            el.style.width = `${w * 100}%`
            el.style.height = `${h * 100}%`
            el.style.cursor = 'pointer'
            el.style.pointerEvents = 'auto'
            layer.append(el)
        }
    }

    // Reusable offscreen scratch canvas for rasterizing into: base
    // and sharp-clip renders paint HERE first, and the visible
    // canvas is resized+copied only when the bitmap lands (same
    // task), so a zoom re-render never blanks the page while its
    // round-trip queues in the single worker. Never in the DOM,
    // never stashed (stash gate is canvasPainted, reset at render
    // start), never the sharp canvas. One per entry, created
    // lazily; freed (width=0) on unload/destroy.
    #ensureScratch(entry) {
        if (!entry.scratchCanvas) {
            entry.scratchCanvas = document.createElement('canvas')
        }
        return entry.scratchCanvas
    }

    #freeScratch(entry) {
        const scratch = entry?.scratchCanvas
        if (!scratch) return
        try { scratch.width = 0; scratch.height = 0 } catch { /* detached */ }
    }

    // --- Detached bitmap LRU (scroll-back fast path) ---
    #dropBitmap(index) {
        const snap = this.#bitmapCache.get(index)
        if (!snap) return
        this.#bitmapCache.delete(index)
        this.#bitmapCachePixels -= snap.width * snap.height
        try { snap.canvas.width = 0; snap.canvas.height = 0 } catch { /* detached */ }
    }

    #stashBitmap(entry) {
        // canvasPainted (not `rendered`) is the gate: a page scrolled
        // away mid-text-phase still owns a finished raster worth
        // keeping. Completeness is recorded on the snapshot so adopt
        // knows whether text/link layers are still owed.
        if (!entry.canvas || !entry.canvasPainted) return
        const { canvas, textLayerEl, linkLayerEl } = entry
        const width = canvas.width
        const height = canvas.height
        if (!width || !height) return
        this.#dropBitmap(entry.index)
        canvas.remove()
        textLayerEl?.remove()
        linkLayerEl?.remove()
        this.#bitmapCache.set(entry.index, {
            canvas, textLayerEl, linkLayerEl, width, height,
            // Only a fully landed layer pair may adopt back as
            // `rendered`; a canvas-only snapshot re-renders its layers
            // on adopt instead of claiming selection-ready DOM. The
            // per-layer flags let a snapshot taken between the text
            // and link phases keep whichever layer already landed.
            complete: entry.rendered && !entry.rendering,
            textLayerDone: !!entry.textLayerDone,
            linkLayerDone: !!entry.linkLayerDone,
        })
        this.#bitmapCachePixels += width * height
        while (this.#bitmapCache.size > CACHE_MAX_PAGES
            || this.#bitmapCachePixels > CACHE_MAX_PIXELS) {
            const oldest = this.#bitmapCache.keys().next().value
            if (oldest === undefined || oldest === entry.index) break
            this.#dropBitmap(oldest)
        }
    }

    #adoptBitmap(entry, snap) {
        this.#bitmapCache.delete(entry.index)
        this.#bitmapCachePixels -= snap.width * snap.height
        const sharpCanvas = document.createElement('canvas')
        sharpCanvas.className = 'pdf-canvas pdf-canvas-sharp'
        sharpCanvas.style.visibility = 'hidden'
        const highlightLayer = document.createElement('div')
        highlightLayer.className = 'pdf-highlight-layer'
        const searchLayer = document.createElement('div')
        searchLayer.className = 'pdf-highlight-layer pdf-search-layer'
        snap.canvas.style.width = '100%'
        snap.canvas.style.height = '100%'
        entry.pageEl.append(
            snap.canvas, sharpCanvas, snap.textLayerEl, snap.linkLayerEl,
            highlightLayer, searchLayer)
        Object.assign(entry, {
            canvas: snap.canvas,
            sharpCanvas,
            textLayerEl: snap.textLayerEl,
            linkLayerEl: snap.linkLayerEl,
            highlightLayer,
            searchLayer,
            // Adopted spans are %-positioned with --scale-factor font
            // sizes, so a complete adopted layer pair stays correct at
            // any later zoom/relayout with no rebuild (unlike the old
            // pixel-positioned vendor layer). Incomplete snapshots
            // keep textLayerDone=false so the shared phase rebuilds.
            textLayerDone: snap.textLayerDone ?? (snap.complete !== false),
            linkLayerDone: snap.linkLayerDone ?? (snap.complete !== false),
        })
    }

    // Create the canvas/layer DOM for a lite shell on first render.
    #ensurePageDom(entry) {
        if (entry.canvas) return entry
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
        // No layer stylesheet is injected for PDFium; the essentials
        // of the old vendor text-layer box go inline here.
        textLayerEl.style.position = 'absolute'
        textLayerEl.style.inset = '0'
        textLayerEl.style.overflow = 'hidden'
        textLayerEl.style.lineHeight = '1'
        textLayerEl.style.colorScheme = 'only light'
        textLayerEl.style.textAlign = 'initial'
        const linkLayerEl = document.createElement('div')
        linkLayerEl.className = 'pdf-link-layer'
        linkLayerEl.style.position = 'absolute'
        linkLayerEl.style.inset = '0'
        linkLayerEl.style.width = '100%'
        linkLayerEl.style.height = '100%'
        // Transparent to the page: only the link rects themselves are
        // clickable, text selection underneath keeps working.
        linkLayerEl.style.pointerEvents = 'none'
        // Normalized-rect highlight/search overlays (never the vendored
        // Overlayer: its rects are owner-document viewport coords and
        // would drift under scroll/zoom in the main document). Rects are
        // % positioned, so they track every zoom/DPR with no redraw.
        const highlightLayer = document.createElement('div')
        highlightLayer.className = 'pdf-highlight-layer'
        const searchLayer = document.createElement('div')
        searchLayer.className = 'pdf-highlight-layer pdf-search-layer'
        entry.pageEl.append(canvas, sharpCanvas, textLayerEl, linkLayerEl, highlightLayer, searchLayer)
        Object.assign(entry, {
            canvas, sharpCanvas, textLayerEl, linkLayerEl, highlightLayer, searchLayer,
        })
        return entry
    }

    // The returned promise resolves when the base canvas is painted
    // (entry.canvasPainted), NOT when the text/link layers land:
    // those finish asynchronously afterwards (entry.rendering) so
    // open()/goTo() positioning never waits on the text fetch.
    // entry.rendered keeps its old meaning (layers complete) and still
    // gates selection/search/anchor capture.
    #renderPage(entry, { force = false, urgent = false } = {}) {
        if (this.#destroyed || !entry) return Promise.resolve(entry)
        if (entry.rendering) {
            // Never render one canvas twice at once; a forced re-render
            // (new width/aspect) chains after the in-flight one settles.
            // Coalesce: ONE pending-force promise per entry. Repeated
            // zoom/dims forces during a single render must not stack
            // one chained re-render per caller; later forces join the
            // same promise (urgent sticks). #unloadPage clears the slot
            // and the identity check below cancels the chain.
            if (!force) {
                if (urgent) this.#boostQueuedRender(entry)
                return entry.canvasReadyPromise || entry.rendering
            }
            if (!entry.forcePendingPromise) {
                entry.forcePendingUrgent = urgent
                let pendingPromise
                pendingPromise = entry.rendering.then(() => {
                    if (entry.forcePendingPromise !== pendingPromise) return entry
                    entry.forcePendingPromise = null
                    const pendingUrgent = entry.forcePendingUrgent
                    entry.forcePendingUrgent = false
                    return this.#destroyed ? entry
                        : this.#renderPage(entry, { force: true, urgent: pendingUrgent })
                })
                entry.forcePendingPromise = pendingPromise
            } else if (urgent) {
                entry.forcePendingUrgent = true
            }
            return entry.forcePendingPromise
        }
        if (entry.rendered && !force) return Promise.resolve(entry)

        const token = ++entry.token
        entry.forcePendingPromise = null
        entry.forcePendingUrgent = false
        // A fresh raster supersedes the painted state until it lands:
        // canvasPainted is the stash gate, so it must not claim the old
        // bitmap (or a mid-raster partial) is stashable. A pending idle
        // sharp callback from the previous render is likewise dead.
        entry.canvasPainted = false
        this.#cancelSharpIdle(entry)
        let resolveCanvasReady
        const canvasReadyPromise = new Promise(resolve => { resolveCanvasReady = resolve })
        entry.canvasReadyPromise = canvasReadyPromise
        // Supersede any in-flight sharp-clip render for this entry. Clear
        // the promise slot too: the superseded render's finally block is
        // token-guarded and will not clear it (or a newer one) itself.
        // PDFium renders are not cancelable; the clip's token guard
        // keeps a late paint from becoming visible.
        entry.clipToken++
        entry.clipTask = null
        entry.clipRendering = null
        this.#hideSharp(entry)
        const stale = () => this.#destroyed || entry.token !== token

        entry.rendering = (async () => {
            let slotHeld = false
            const releaseSlot = () => {
                if (!slotHeld) return
                slotHeld = false
                this.#releaseBaseRenderSlot()
            }
            try {
                await this.#ensureDims(entry)
                if (stale()) return entry
                // Base-raster scheduler: at most
                // MAX_CONCURRENT_BASE_RENDERS rasters in flight. Queued
                // jobs are dequeued nearest-viewport-first and dropped
                // once their entry leaves the retention window. The slot
                // is released the moment the raster paints (below), so
                // the async text phase never blocks the raster queue.
                const granted = await this.#acquireBaseRenderSlot(entry, token, urgent)
                if (!granted || stale()) return entry
                slotHeld = true

                // pageEl already carries the current column width and zoom.
                // Do not multiply by #zoom here: the column itself grows when
                // pinch zoom lands. dims are DISPLAY dims (rotation swap
                // included, userUnit 1), so the scale-1 viewport the old
                // code measured is now just dims itself: the CSS-scale
                // size is dims * cssScale on each axis.
                const targetWidth = entry.pageEl.clientWidth
                    || this.#cssSizeFor(entry).width
                const dims = entry.dims
                const cssScale = targetWidth / dims.width
                const cssW = dims.width * cssScale
                const cssH = dims.height * cssScale
                // Keep HiDPI text sharp without exceeding a safe canvas area.
                // A fixed 2x cap made 3x phones softer than the old renderer.
                const fullArea = Math.max(1, cssW * cssH)
                const desiredOutput = Math.min(devicePixelRatio || 1, OUTPUT_SCALE_CAP)
                const pixelCap = Math.sqrt(PIXEL_CAP / fullArea)
                const fullOutput = Math.min(desiredOutput, pixelCap)
                // The full page fits the cap at device resolution: render
                // it there and no sharp overlay is needed. Past that the
                // capped base would be upscaled soft, so render the base
                // smaller and cover the visible region with a sharp clip
                // via the worker's region mode (clip-sized bitmap only;
                // its crop fallback re-checks the full-area cap and
                // throws typed render-too-large, caught in
                // #renderSharpClip as base-only for the page). Gate:
                // unrotated pages only (region matrix path is
                // validated for rotation 0; rotated pages keep the
                // capped base).
                const clipCapable = fullOutput < desiredOutput - 1e-6
                    && !(pdfiumRotationOf(dims.rotation) % 360)
                const outputScale = clipCapable
                    ? Math.min(desiredOutput, Math.sqrt(BASE_FALLBACK_CAP / fullArea))
                    : fullOutput
                entry.clipCapable = clipCapable
                let renderW = Math.ceil(cssW * outputScale)
                let renderH = Math.ceil(cssH * outputScale)
                // Fit inside the canvas max edge (absurd MediaBoxes such
                // as 1000x2,000,000pt produce 129600px-tall bitmaps that
                // OffscreenCanvas/transferToImageBitmap silently drop ->
                // blank page). Keep aspect; the bitmap is stretched by CSS
                // and the sharp overlay still renders its clip at 1:1.
                if (renderW > RENDER_MAX_EDGE || renderH > RENDER_MAX_EDGE) {
                    if (renderH >= renderW) {
                        const k = RENDER_MAX_EDGE / renderH
                        renderH = RENDER_MAX_EDGE
                        renderW = Math.max(1, Math.round(renderW * k))
                    } else {
                        const k = RENDER_MAX_EDGE / renderW
                        renderW = RENDER_MAX_EDGE
                        renderH = Math.max(1, Math.round(renderH * k))
                    }
                }

                // Scroll-back fast path: a detached bitmap+layers snapshot
                // at exactly this size is cheaper than any re-render.
                const cached = this.#bitmapCache.get(entry.index)
                if (cached
                    && cached.width === renderW
                    && cached.height === renderH) {
                    this.#applyEntrySize(entry)
                    entry.pageEl.dataset.rotation = String(dims.rotation || 0)
                    const complete = cached.complete !== false
                    this.#adoptBitmap(entry, cached)
                    entry.clipCapable = clipCapable
                    entry.canvasPainted = true
                    entry.lastScale = cssScale * outputScale
                    // The adopted canvas is already painted: free the
                    // raster slot and let positioning proceed now. A
                    // canvas-only snapshot still owes text/link layers,
                    // finished asynchronously in the shared phase below
                    // (entry.rendered gates them); adopted layer DOM is
                    // %-positioned, so #applyEntrySize above already
                    // rescaled it via --scale-factor.
                    releaseSlot()
                    resolveCanvasReady()
                    this.#drawPdfHighlightsForEntry(entry)
                    if (complete) {
                        entry.rendered = true
                        this.#drawSearchMarksForEntry(entry)
                        // The stashed sharp canvas was discarded on
                        // unload; re-cover the visible region when idle.
                        this.#scheduleSharpIdle(entry, cssScale, token)
                        return entry
                    }
                } else {
                    if (cached) this.#dropBitmap(entry.index)
                    this.#ensurePageDom(entry)

                    // Size the page box before measuring custom props.
                    // (Rotation is baked into the display dims and the
                    // PDFium bitmap; our layers map to the same box.)
                    this.#applyEntrySize(entry)
                    entry.pageEl.dataset.rotation = String(dims.rotation || 0)

                    const { canvas } = entry
                    // The page box owns CSS dimensions (aspect-ratio); the
                    // bitmap follows at 100% so resizes need no inline writes.
                    canvas.style.width = '100%'
                    canvas.style.height = '100%'
                    // NEVER resize the visible canvas before the new
                    // bitmap arrives: width assignment clears it, and
                    // the worker round-trip can queue behind every
                    // other page's zoom raster (blank flash). Rasterize
                    // into the scratch canvas instead; the old bitmap
                    // CSS-stretches to the new layout box meanwhile
                    // (soft but visible), then swap atomically below.
                    const scratch = this.#ensureScratch(entry)
                    scratch.width = renderW
                    scratch.height = renderH
                    await this.#renderPdfiumPage(entry.index, scratch, {
                        outW: renderW, outH: renderH, offsetX: 0, offsetY: 0,
                        fullW: renderW, fullH: renderH,
                    })
                    if (stale()) return entry
                    canvas.width = renderW
                    canvas.height = renderH
                    canvas.getContext('2d').drawImage(scratch, 0, 0)
                    // The base canvas is paintable from here on
                    // (canvasPainted): release the raster slot so the
                    // next queued raster starts now, resolve canvas
                    // awaiters for positioning, and let the text phase
                    // run async. The sharp overlay is a second full
                    // raster of the visible region; it stays deferred
                    // until after the text layer lands (see below) so
                    // it never delays first paint or selection.
                    entry.canvasPainted = true
                    this.#hideSharp(entry)
                    releaseSlot()
                    resolveCanvasReady()
                    this.#drawPdfHighlightsForEntry(entry)
                }
                if (stale()) return entry

                // Text/link phase (async after the canvas): started only
                // now that the raster has resolved and this entry is
                // still wanted. The text model comes from the same
                // cache search/AI use (#getPageTextModel), so a page's
                // chars are fetched once per book open.
                // entry.rendered is set only at the end of this phase, so
                // selection/search/anchors keep their old gating.
                //
                // Pure zoom/relayout repaints skip both rebuilds: the
                // spans are %-positioned and sized via --scale-factor,
                // which #applyEntrySize just refreshed, and the link
                // rects are %-positioned too.
                let dimsMismatch = false
                let model = null
                if (!entry.textLayerDone) {
                    model = await this.#getPageTextModel(entry.index)
                    if (stale()) return entry
                    // Render-time dims self-heal (replaces the old
                    // viewport check): #dimsUniform is concluded from
                    // only 8 sampled pages, so a mixed-size book could
                    // keep page-1 estimated boxes via the #ensureDims
                    // shortcut. The model's unrotated page size is
                    // independent worker geometry; when it disagrees
                    // with the reserved box, correct the dims now (the
                    // text DOM below is built from the model, so it is
                    // right in the corrected box) and force one raster
                    // repaint at the end of this phase.
                    if (model.dispW > 0 && model.dispH > 0
                        && (Math.abs(model.dispW - dims.width) > 1
                            || Math.abs(model.dispH - dims.height) > 1
                            || model.rotation !== (dims.rotation || 0))) {
                        this.#dimsUniform = false
                        this.#setEntryDims(entry, {
                            width: model.dispW, height: model.dispH,
                            rotation: model.rotation, userUnit: 1,
                        })
                        dimsMismatch = true
                    }
                    this.#buildTextDom(entry, model)
                    entry.textLayerDone = true
                }
                if (stale()) return entry

                if (!entry.linkLayerDone && !this.#linksUnavailable) {
                    // Links are decorative next to a painted, selectable
                    // page: a fetch failure (bad link annotation) must
                    // not fail the whole render or leave rendered=false
                    // with a finished text layer. Log, trip the circuit
                    // breaker, and continue. PDF annotations' own
                    // appearances are already in the bitmap, so no
                    // annotation DOM is needed.
                    try {
                        const links = await this.#fetchPdfiumLinks(entry.index)
                        if (stale()) return entry
                        if (!model) {
                            try { model = await this.#getPageTextModel(entry.index) } catch { model = null }
                        }
                        const geom = model && model.dispW > 0
                            ? model
                            : {
                                pageW: (pdfiumRotationOf(dims.rotation) % 180) ? dims.height : dims.width,
                                pageH: (pdfiumRotationOf(dims.rotation) % 180) ? dims.width : dims.height,
                                rotation: pdfiumRotationOf(dims.rotation),
                                dispW: dims.width, dispH: dims.height,
                            }
                        this.#buildLinkLayer(entry, links, geom)
                    } catch (err) {
                        this.#linksUnavailable = true
                        if (!stale()) {
                            console.warn(`PDF link layer failed for page ${entry.index + 1}`, err)
                        }
                    }
                    entry.linkLayerDone = true
                } else if (!entry.linkLayerDone) {
                    // Circuit-breaker tripped: keep gating semantics
                    // (rendered=true needs the phase settled) without
                    // another doomed fetch.
                    entry.linkLayerDone = true
                }
                if (stale()) return entry

                entry.rendered = true
                entry.canvasPainted = true
                entry.lastScale = cssScale * outputScale
                this.#drawPdfHighlightsForEntry(entry)
                this.#drawSearchMarksForEntry(entry)
                this.#scheduleSharpIdle(entry, cssScale, token)
                if (dimsMismatch && !this.#destroyed) {
                    // The bitmap above was rasterized at the stale
                    // aspect; repaint at the corrected dims. The
                    // force chains after this render settles.
                    this.#renderPage(entry, { force: true }).catch(() => {})
                }
                return entry
            } catch (err) {
                if (!stale()) {
                    this.#notifyRenderFailure(entry, err)
                }
                return entry
            } finally {
                releaseSlot()
                resolveCanvasReady()
                // Only the render that still owns the entry may clear its
                // bookkeeping; a stale render must not clobber a newer one.
                if (entry.token === token) {
                    entry.rendering = null
                    entry.renderTask = null
                }
            }
        })()
        // Canvas-phase promise (see method head): resolves at
        // canvasPainted, or on stale/error via the finally backstop.
        return canvasReadyPromise
    }

    // --- Base-render scheduler ---
    // At most MAX_CONCURRENT_BASE_RENDERS rasters run at once (the
    // slot is held from the render call until the raster paints, then
    // freed for the async text phase). Queued jobs dequeue nearest-to-
    // viewport first, evaluated NOW rather than at enqueue time, and
    // jobs whose entry left the retention window (or was superseded/
    // unloaded, which bumps its token) are dropped unresolved-to-
    // raster: their canvasReady awaiters still settle via the render
    // finally, and the observer re-queues if the page returns.
    #acquireBaseRenderSlot(entry, token, urgent) {
        return new Promise(resolve => {
            this.#renderQueue.push({ entry, token, urgent: !!urgent, resolve })
            this.#pumpRenderQueue()
        })
    }

    #releaseBaseRenderSlot() {
        if (this.#activeBaseRenders > 0) this.#activeBaseRenders--
        this.#pumpRenderQueue()
    }

    #pumpRenderQueue() {
        if (this.#destroyed) {
            for (const job of this.#renderQueue.splice(0)) job.resolve(false)
            return
        }
        while (this.#activeBaseRenders < MAX_CONCURRENT_BASE_RENDERS
            && this.#renderQueue.length) {
            const job = this.#dequeueNextRenderJob()
            if (!job) break
            this.#activeBaseRenders++
            job.resolve(true)
        }
    }

    #dequeueNextRenderJob() {
        while (this.#renderQueue.length) {
            let bestIdx = -1
            for (let i = 0; i < this.#renderQueue.length; i++) {
                if (this.#renderQueue[i].urgent) { bestIdx = i; break }
            }
            if (bestIdx < 0) {
                let bestDist = Infinity
                for (let i = 0; i < this.#renderQueue.length; i++) {
                    const dist = this.#renderJobDistance(this.#renderQueue[i].entry)
                    if (dist < bestDist) { bestDist = dist; bestIdx = i }
                }
            }
            const [job] = this.#renderQueue.splice(bestIdx, 1)
            if (this.#renderJobWanted(job)) return job
            job.resolve(false)
        }
        return null
    }

    #renderJobWanted(job) {
        if (this.#destroyed || !job.entry || job.entry.token !== job.token) return false
        // Urgent awaiters (open/goTo target) are heading to a viewport
        // that has not scrolled yet, so the retention test against the
        // CURRENT scroll position must not drop them.
        if (job.urgent) return true
        if (this.#entryInRetention(job.entry)) return true
        // Layout-drop recheck: arithmetic tops drift from live tops
        // deep in a book, and a wrongly-dropped entry that is actually
        // intersecting will never re-fire the IntersectionObserver
        // (it only reports transitions) — a blank visible page until
        // the next scroll. Recheck live against the observer's own
        // 900px rootMargin window before dropping.
        const top = this.#entryTop(job.entry)
        const height = job.entry.sectionEl.getBoundingClientRect().height
        if (!height) return false
        const lo = this.#container.scrollTop - 900
        const hi = this.#container.scrollTop + this.#container.clientHeight + 900
        return top + height >= lo && top <= hi
    }

    #entryInRetention(entry) {
        if (!entry || !this.#pages.length) return true
        this.#ensureLayout()
        const top = this.#layoutTops?.[entry.index]
        if (top == null) return true
        const height = Math.max(1, this.#layoutHeights[entry.index] || 1)
        const lo = this.#container.scrollTop - RETENTION_MARGIN
        const hi = this.#container.scrollTop + this.#container.clientHeight + RETENTION_MARGIN
        return top + height >= lo && top <= hi
    }

    #renderJobDistance(entry) {
        if (!entry) return Infinity
        this.#ensureLayout()
        const top = this.#layoutTops?.[entry.index]
        if (top == null) return Math.abs(entry.index - this.#currentBookIndex)
        const height = Math.max(1, this.#layoutHeights[entry.index] || 1)
        const centre = this.#container.scrollTop + this.#container.clientHeight / 2
        return Math.abs(top + height / 2 - centre)
    }

    #boostQueuedRender(entry) {
        let boosted = false
        for (const job of this.#renderQueue) {
            if (job.entry === entry && !job.urgent) { job.urgent = true; boosted = true }
        }
        if (boosted) this.#pumpRenderQueue()
    }

    #cancelQueuedRenders(entry) {
        for (let i = this.#renderQueue.length - 1; i >= 0; i--) {
            if (this.#renderQueue[i].entry === entry) {
                const [job] = this.#renderQueue.splice(i, 1)
                job.resolve(false)
            }
        }
    }

    // --- Sharp-clip idle scheduling ---
    // The idle handle is stored on the entry so unload/supersede can
    // cancel it (a fired-after-unload callback would raster a page
    // nobody is retaining). The callback itself re-checks
    // token/rendered and only renders when the page actually
    // intersects the viewport (layout tops); off-viewport pages wait
    // for a later settle pass (#ensureSharpClips).
    #scheduleSharpIdle(entry, cssScale, token) {
        this.#cancelSharpIdle(entry)
        if (this.#destroyed || !entry.clipCapable) return
        // The viewport gate is evaluated at fire time, not schedule
        // time: the reader may scroll during the idle wait.
        const gatedRun = () => {
            entry.sharpIdleHandle = null
            entry.sharpIdleKind = null
            if (this.#destroyed || this.#wheelZoom || this.#pinch?.previewing
                || entry.token !== token || !entry.rendered
                || !entry.canvasPainted) return
            if (!this.#entryIntersectsViewport(entry)) return
            // Re-derive scale at fire time (current clientWidth/dims):
            // the schedule-time cssScale argument is stale after any
            // width/zoom change during the idle wait.
            const scale = entry.dims ? entry.pageEl.clientWidth / entry.dims.width : (cssScale || 0)
            if (!(scale > 0)) return
            this.#renderSharpClip(entry, token).catch(() => {})
        }
        if (typeof requestIdleCallback === 'function') {
            entry.sharpIdleHandle = requestIdleCallback(gatedRun, { timeout: 250 })
            entry.sharpIdleKind = 'idle'
        } else {
            entry.sharpIdleHandle = setTimeout(gatedRun, 0)
            entry.sharpIdleKind = 'timeout'
        }
    }

    #cancelSharpIdle(entry) {
        const handle = entry.sharpIdleHandle
        if (handle == null) return
        entry.sharpIdleHandle = null
        const kind = entry.sharpIdleKind
        entry.sharpIdleKind = null
        try {
            if (kind === 'idle' && typeof cancelIdleCallback === 'function') {
                cancelIdleCallback(handle)
            } else {
                clearTimeout(handle)
            }
        } catch { /* already fired */ }
    }

    #entryIntersectsViewport(entry) {
        if (!entry || this.#destroyed || !this.#pages.length) return false
        this.#ensureLayout()
        const top = this.#layoutTops?.[entry.index]
        if (top == null) return false
        const height = Math.max(1, this.#layoutHeights[entry.index] || 1)
        const viewTop = this.#container.scrollTop
        const viewBottom = viewTop + this.#container.clientHeight
        return top + height > viewTop && top < viewBottom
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

    // Render the visible region of a page into the sharp overlay
    // canvas at full output scale: region mode asks the worker to
    // render only the clip (fullW/fullH still give the full-page
    // output scale; offsetX/offsetY retained as the crop-fallback
    // window), so the clip is pixel-identical to the corresponding
    // region of a full render without rasterizing the whole page.
    // Renders are not cancelable; the clip token guards visibility.
    // A typed render-too-large error (region bitmap over cap, or
    // the worker's crop fallback over its full-area cap) falls back
    // to the capped base for this page (clipCapable off) — the sharp
    // path must never fail the render itself.
    #renderSharpClip(entry, mainToken = null) {
        if (entry.clipRendering) return entry.clipRendering
        if (this.#destroyed || this.#pinch?.previewing || this.#wheelZoom) return Promise.resolve(null)
        const desiredOutput = Math.min(devicePixelRatio || 1, OUTPUT_SCALE_CAP)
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
        let painted = false
        entry.clipRendering = (async () => {
            try {
                const clipW = Math.max(1, Math.ceil(clip.w * clip.outScale))
                const clipH = Math.max(1, Math.ceil(clip.h * clip.outScale))
                canvas.style.left = `${clip.x}px`
                canvas.style.top = `${clip.y}px`
                canvas.style.width = `${clip.w}px`
                canvas.style.height = `${clip.h}px`
                canvas.style.visibility = 'hidden'
                const cssW = entry.pageEl.clientWidth
                const cssH = entry.pageEl.clientHeight
                const fullW = Math.ceil(cssW * clip.outScale)
                const fullH = Math.ceil(cssH * clip.outScale)
                const regionX = Math.round(clip.x * clip.outScale)
                const regionY = Math.round(clip.y * clip.outScale)
                // Same no-blank rule as base renders: rasterize into
                // the scratch canvas (never resize the visible sharp
                // canvas until its replacement bitmap has landed;
                // the capped base shows underneath while hidden).
                // A superseded clip may still paint scratch first —
                // the base render that superseded it repaints scratch
                // in full afterwards (worker calls serialize), and
                // the stale check below keeps it off the sharp canvas.
                const scratch = this.#ensureScratch(entry)
                scratch.width = clipW
                scratch.height = clipH
                await this.#renderPdfiumPage(entry.index, scratch, {
                    outW: clipW, outH: clipH,
                    fullW, fullH,
                    offsetX: regionX, offsetY: regionY,
                    region: { x: regionX, y: regionY, w: clipW, h: clipH },
                })
                if (stale()) return null
                canvas.width = clipW
                canvas.height = clipH
                canvas.getContext('2d').drawImage(scratch, 0, 0)
                entry.clip = clip
                canvas.style.visibility = 'visible'
                painted = true
                return clip
            } catch (err) {
                if (!stale()) {
                    const tag = `${err?.code ?? ''} ${err?.name ?? ''} ${err?.message ?? ''}`
                    if (/too.?large|dimension|edge|pixel|full.?render|24_?000_?000|16_?384/i.test(tag)) {
                        // Typed cap refusal (e.g. an all-white region made
                        // the worker fall back to a full-page crop that
                        // exceeds the area cap, or the canvas edge cap).
                        // Keep clipCapable: this clip is skipped for now
                        // and the next scroll settle recomputes a fresh
                        // viewport clip; permanently disabling sharp here
                        // left high-zoom pages blurry after visiting any
                        // blank region.
                        entry.clip = null
                        this.#hideSharp(entry)
                    } else {
                        console.warn(`PDF sharp render failed for page ${entry.index + 1}`, err)
                    }
                }
                return null
            } finally {
                if (entry.clipToken === clipToken) {
                    entry.clipRendering = null
                    entry.clipTask = null
                }
                // Revalidate coverage after a successful paint: if the
                // viewport moved while this clip was in flight, the scroll
                // settle that ran during the render skipped this entry
                // (clipRendering was busy), so schedule another sweep now.
                // Stable viewport -> ensureSharpClipsNow sees the clip
                // covers it and does nothing.
                if (painted && !this.#destroyed) this.#ensureSharpClips()
            }
        })()
        return entry.clipRendering
    }

    // Keep sharp clips covering the visible region as the reader pans
    // inside a zoomed page. A clip is refreshed when the visible part
    // of the page comes within half its render margin of the clip edge
    // (or has no clip yet); the capped base canvas shows underneath
    // while the refresh renders.
    // Coalesced settle pass: scroll-settle bursts call this repeatedly;
    // one rAF-scheduled sweep (which re-checks pinch/destroyed at fire
    // time) replaces the pile-up.
    #ensureSharpClips() {
        if (this.#destroyed || this.#sharpClipRaf) return
        this.#sharpClipRaf = requestAnimationFrame(() => {
            this.#sharpClipRaf = 0
            if (!this.#destroyed) this.#ensureSharpClipsNow()
        })
    }

    #ensureSharpClipsNow() {
        if (this.#destroyed || !this.#pages.length || this.#pinch?.previewing
            || this.#wheelZoom) return
        const contRect = this.#container.getBoundingClientRect()
        for (const entry of this.#pages) {
            // An entry with a pending idle sharp callback is already
            // covered (its fire-time viewport gate re-checks); do not
            // race a second raster for the same clip.
            if (!entry.rendered || entry.rendering || entry.clipRendering
                || entry.sharpIdleHandle != null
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
            this.#renderSharpClipForEntry(entry).catch(() => {})
        }
    }

    async #renderSharpClipForEntry(entry) {
        if (this.#destroyed || this.#wheelZoom || this.#pinch?.previewing
            || entry.rendering || entry.clipRendering) return
        // Capture the token and pass it as mainToken: a token bump
        // during the render (unload/re-render) must stale this clip,
        // not silently adopt the new token.
        const token = entry.token
        if (entry.token !== token || !entry.rendered) return
        // Re-derive cssScale now (current box/dims) rather than
        // trusting any settle-time value captured by the caller.
        const cssScale = entry.dims ? entry.pageEl.clientWidth / entry.dims.width : 0
        if (!(cssScale > 0)) return
        await this.#renderSharpClip(entry, token)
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
        this.#ensureLayout()
        for (const entry of this.#pages) {
            const top = this.#layoutTops[entry.index]
            const height = Math.max(1, this.#layoutHeights[entry.index])
            if (top + height < topLimit || top > bottomLimit) {
                this.#unloadPage(entry)
            } else {
                retained.add(entry)
            }
        }
        return retained
    }

    #unloadPage(entry) {
        // Pending idle sharp/zoom work and queued (not yet started)
        // renders for this entry are dead the moment it leaves
        // retention: cancel/resolve them before any stash bookkeeping.
        // The scratch canvas is freed here (never stashed): sizing it
        // back up is cheap, retaining a full-size buffer per unloaded
        // entry across a 1,376pp book is not.
        entry.releaseSelectionGesture?.()
        this.#cancelSharpIdle(entry)
        this.#cancelZoomIdle(entry)
        this.#freeScratch(entry)
        this.#cancelQueuedRenders(entry)
        // Cancel any force render chained on the in-flight one: the
        // pending promise's identity check will refuse to re-render
        // an entry that just left retention.
        entry.forcePendingPromise = null
        entry.forcePendingUrgent = false
        // A painted canvas is stashable even while its text layer is
        // still landing (the snapshot records completeness). A
        // MID-RASTER canvas is not: canvasPainted is reset at render
        // start, so a partial/blank raster never enters the cache.
        const canStash = entry.canvasPainted && !!entry.canvas
        entry.clipToken++
        entry.clipTask = null
        entry.clipRendering = null
        entry.clipCapable = false
        this.#hideSharp(entry)
        if (!entry.rendered && !entry.rendering && !entry.canvasPainted) {
            // Lite shell or never rendered: nothing mounted to release
            // (sharp/highlight/search nodes, if any, are cheap).
            entry.sharpCanvas?.remove()
            entry.highlightLayer?.remove()
            entry.searchLayer?.remove()
            entry.sharpCanvas = null
            entry.highlightLayer = null
            entry.searchLayer = null
            return
        }
        // Stash BEFORE flipping rendered/token: the snapshot detaches
        // canvas+text+link layers from the DOM. A mid-raster canvas may
        // be blank/partial and is never stashed (canStash gate above).
        // In-flight PDFium calls are not cancelable; the token bump
        // below stales them so a late paint is never adopted.
        if (canStash) this.#stashBitmap(entry)
        entry.token++
        entry.renderTask = null
        entry.rendering = null
        entry.forcePendingPromise = null
        entry.forcePendingUrgent = false
        entry.rendered = false
        entry.canvasPainted = false
        entry.textLayerDone = false
        entry.linkLayerDone = false
        entry.sharpCanvas?.remove()
        entry.highlightLayer?.remove()
        entry.searchLayer?.remove()
        entry.sharpCanvas = null
        entry.highlightLayer = null
        entry.searchLayer = null
        if (canStash && this.#bitmapCache.has(entry.index)) {
            entry.canvas = null
            entry.textLayerEl = null
            entry.linkLayerEl = null
        } else {
            entry.canvas?.remove()
            if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0 }
            entry.canvas = null
            entry.textLayerEl?.remove()
            entry.textLayerEl = null
            entry.linkLayerEl?.remove()
            entry.linkLayerEl = null
        }
        // Reserved height (pageEl aspect box) is kept, so scroll stays.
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
                const entry = this.#pages[resolvedDestIndex(resolved)]
                // Destination offsets are in page points; discover the
                // real aspect before converting one to a pixel offset.
                if (entry) await this.#ensureDims(entry)
                return this.#withDestOffset(resolved)
            }
            return { index: this.#currentBookIndex }
        }

        // A bare PDFium destination { page, top, left? } (e.g. from a
        // link click or a parsed TOC href): page is zero-based, top
        // is points from the top of the UNROTATED page, left (when
        // present) points from its left edge — see #withDestOffset
        // for the per-rotation table. A negative page is the
        // worker's "unresolved" sentinel: stay put.
        if (target && typeof target === 'object' && typeof target.page === 'number'
            && ('top' in target || 'topPt' in target)) {
            if (target.page < 0) return { index: this.#currentBookIndex }
            const entry = this.#pages[clampIndex(target.page)]
            if (!entry) return { index: this.#currentBookIndex }
            await this.#ensureDims(entry)
            return this.#withDestOffset({ index: entry.index, dest: target })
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

            // TOC hrefs are JSON { page, top } destinations: parse
            // locally so the intra-page top offset survives even if
            // the wrapper's href resolution returns only an index.
            try {
                const parsed = JSON.parse(target)
                if (parsed && typeof parsed === 'object'
                    && typeof parsed.page === 'number' && parsed.page >= 0
                    && ('top' in parsed || 'topPt' in parsed)) {
                    const entry = this.#pages[clampIndex(parsed.page)]
                    if (entry) {
                        await this.#ensureDims(entry)
                        return this.#withDestOffset({ index: entry.index, dest: parsed })
                    }
                }
            } catch { /* not a JSON destination: fall through */ }

            // Named destinations and other refs go through the book.
            try {
                const resolved = await book.resolveDestination(target)
                if (resolved) {
                    const entry = this.#pages[resolvedDestIndex(resolved)]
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

    // Landed contract: a PDFium dest's `top` is the distance in
    // points from the top of the UNROTATED page (client header: TOC
    // hrefs are {page, top} with top points-from-top of the unrotated
    // page; worker destTopPoints converts with the unrotated height;
    // vendor resolveDestination returns the same basis). `left`, when
    // a dest carries it (XYZ-style), is points from the unrotated
    // LEFT edge (XYZ/FitV dests; either may be null when the dest
    // carries no such coordinate).
    //
    // Display fraction (0 = top of the displayed page) by rotation:
    //   rot0:   frac = top / unrotH
    //   rot180: frac = 1 - top / unrotH (unrotated top edge is now the
    //           display bottom edge)
    //   rot90:  the unrotated top edge becomes the display RIGHT edge,
    //           so a top-only (FitH-style) dest pins a vertical line,
    //           not a vertical position: display Y is unrotated X, so
    //           frac = left / unrotW when left is known, else 0.
    //   rot270: display Y is unrotW - x, so frac = 1 - left / unrotW
    //           when left is known, else 0.
    // `topPt` is accepted as the same value as `top`. Legacy array
    // dests carry user-space y-from-bottom (and x for XYZ), converted
    // to the same unrotated points-from-top basis before the table.
    #withDestOffset(resolved) {
        const index = resolvedDestIndex(resolved)
        const entry = index != null ? this.#pages[index] : null
        if (!entry) return { index: this.#currentBookIndex }
        const dest = resolved?.dest ?? resolved
        const dims = entry.dims || entry.estimatedDims || FALLBACK_DIMS
        const rot = pdfiumRotationOf(dims.rotation)
        const swapped = rot === 90 || rot === 270
        // Fraction down the DISPLAYED page for an unrotated-basis
        // dest point (dTop = points from unrotated top edge,
        // left = points from unrotated left edge or null).
        const displayFrac = (dTop, left, unrotW, unrotH) => {
            if (rot === 180) {
                return unrotH > 0 ? clamp01(1 - dTop / unrotH) : 0
            }
            if (swapped) {
                if (typeof left !== 'number' || !Number.isFinite(left) || !(unrotW > 0)) return 0
                return rot === 90 ? clamp01(left / unrotW) : clamp01(1 - left / unrotW)
            }
            return unrotH > 0 ? clamp01(dTop / unrotH) : 0
        }
        if (Array.isArray(dest)) {
            // Legacy dest coordinates are in default user space;
            // /UserUnit scales that space but is already baked into
            // the display dims, so unscale before applying the table.
            const userUnit = dims.userUnit || 1
            const unrotW = (swapped ? dims.height : dims.width) / userUnit
            const unrotH = (swapped ? dims.width : dims.height) / userUnit
            const yFromBottom = destTopPoints(dest)
            const fit = fitNameOf(dest)
            const left = ((fit === 'XYZ' || fit === 'FitV' || fit === 'FitBV')
                && typeof dest[2] === 'number') ? dest[2] : null
            // Bail only when neither coordinate can place the dest:
            // a left-only dest (FitV/FitBV, XYZ with null top) on a
            // swapped page still lands via the left-derived frac.
            if (yFromBottom == null
                && !(swapped && typeof left === 'number' && Number.isFinite(left))) {
                return { index: entry.index }
            }
            const dTop = yFromBottom == null ? 0 : unrotH - yFromBottom
            const frac = displayFrac(dTop, left, unrotW, unrotH)
            return { index: entry.index, offsetPx: frac * this.#cssHeight(entry) }
        }
        const top = dest?.top ?? dest?.topPt ?? resolved?.top ?? resolved?.topPt
        const left = dest?.left ?? dest?.x ?? resolved?.left ?? resolved?.x ?? null
        // Bail only when neither coordinate can place the dest: on
        // swapped (90/270) pages a left-only dest (XYZ/FitV with
        // top null) still lands via the left-derived frac.
        if (!(typeof top === 'number' && Number.isFinite(top))
            && !(swapped && typeof left === 'number' && Number.isFinite(left))) {
            return { index: entry.index }
        }
        // PDFium dest tops are in the same (UserUnit-scaled) points
        // basis as the client dims, so no unscaling here.
        const unrotW = swapped ? dims.height : dims.width
        const unrotH = swapped ? dims.width : dims.height
        const frac = displayFrac(
            (typeof top === 'number' && Number.isFinite(top)) ? top : 0,
            left, unrotW, unrotH)
        return { index: entry.index, offsetPx: frac * this.#cssHeight(entry) }
    }

    // Page height plus the section gap from styles.css (.pdf-page-section
    // margin-bottom), so fraction math matches the real scroll length.
    #slotHeight(entry) {
        if (!this.#layoutDirty && this.#layoutHeights) {
            return this.#layoutHeights[entry.index] + this.#gapPx
        }
        return this.#cssHeight(entry) + this.#gapPx
    }

    #totalHeight() {
        if (!this.#layoutDirty && this.#layoutTops) return this.#layoutTotal
        return this.#pages.reduce((sum, entry) => sum + this.#slotHeight(entry), 0)
    }

    // Recompute prefix-sum tops/heights arithmetically (one column-width
    // read, no per-page rect reads). Tops are in scroll-content
    // coordinates anchored at the container's padding-top; callers that
    // need pixel-exact rects (anchor capture/restore) keep using
    // #entryTop, this is only for O(log n) page lookup + retention.
    #ensureLayout() {
        if (!this.#layoutDirty && this.#layoutTops) return
        const width = this.#columnWidth()
        // paddingTop only changes with layout/stylesheet changes, which
        // #relayout owns — cache it across recomputes instead of paying
        // a getComputedStyle (style recalc) on every discovery burst.
        let padTop = this.#padTopCache
        if (padTop == null) {
            padTop = 0
            try {
                padTop = parseFloat(getComputedStyle(this.#container).paddingTop) || 0
            } catch { /* keep 0 */ }
            this.#padTopCache = padTop
        }
        const tops = new Array(this.#pages.length)
        const heights = new Array(this.#pages.length)
        let acc = padTop
        for (let i = 0; i < this.#pages.length; i++) {
            const dims = this.#pages[i].dims || this.#pages[i].estimatedDims || FALLBACK_DIMS
            const h = width * (dims.height / dims.width)
            tops[i] = acc
            heights[i] = h
            acc += h + this.#gapPx
        }
        this.#layoutTops = tops
        this.#layoutHeights = heights
        this.#layoutPadTop = padTop
        this.#layoutTotal = Math.max(0, acc - this.#gapPx)
        this.#layoutDirty = false
    }

    // Binary search: last page whose content-top is <= y.
    #entryAtY(y) {
        this.#ensureLayout()
        const tops = this.#layoutTops
        if (!tops?.length) return null
        let lo = 0
        let hi = tops.length - 1
        let ans = 0
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            if (tops[mid] <= y) { ans = mid; lo = mid + 1 } else { hi = mid - 1 }
        }
        return this.#pages[ans]
    }

    async #scrollToEntry(entry, offsetPx = 0, smooth = false) {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        if (this.#destroyed) return
        // No cosmetic inset here: a locator's y is saved from scrollTop
        // verbatim (see #emitProgressFromScroll), so subtracting even a
        // few px would drift the resume position on every open cycle.
        const top = this.#entryTop(entry) + Math.max(0, offsetPx || 0)
        this.#markRestoringScroll()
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
            // Urgent + canvas-phase: the target page is outside the
            // current retention window until we scroll, and scroll
            // positioning must not wait for its text layer.
            await this.#renderPage(entry, { urgent: true })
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
        // destinations go through goTo (the {page,top} target shape),
        // and `#page=` hashes jump. PDFium links arrive as our own
        // rect divs (data-pdf-link-url / data-pdf-dest); the a[href]
        // branch below is kept for any stray anchors in page DOM.
        this.#clickHandler = e => {
            // The zoom badge handles its own clicks (reset zoom); do not
            // also treat them as page clicks that dismiss popovers. Its
            // click handler is on the badge itself (bubble), this
            // capture-phase guard runs first.
            if (e.target.closest?.('.pdf-zoom-badge')) return
            const linkEl = e.target.closest?.('[data-pdf-link-url],[data-pdf-dest]')
            if (linkEl && linkEl.closest('.pdf-page')) {
                e.preventDefault()
                e.stopPropagation()
                const url = linkEl.dataset.pdfLinkUrl || ''
                if (/^(?:https?:|mailto:)/i.test(url)) {
                    // Only http(s)/mailto may leave the app; anything
                    // else (javascript:/data:/file:) stays inert.
                    if (confirm(`Open external link?\n${url}`)) {
                        window.open(url, '_blank', 'noopener,noreferrer')
                    }
                    return
                }
                const pageMatch = url.match(/^#page=(\d+)/)
                if (pageMatch) {
                    this.goTo(parseInt(pageMatch[1], 10) - 1).catch(() => {})
                    return
                }
                if (linkEl.dataset.pdfDest) {
                    try {
                        const dest = JSON.parse(linkEl.dataset.pdfDest)
                        // {page,top} objects resolve locally; anything
                        // else (legacy arrays, named dests) goes through
                        // the string/array target paths of #resolveTarget.
                        this.goTo(dest).catch(err =>
                            console.warn('PDF internal link failed', err))
                    } catch { /* inert dest */ }
                    return
                }
                return
            }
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
                // Other internal anchors stay inert here (navigation
                // already prevented): PDFium internal links are the
                // rect divs handled above.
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

    // DPR-only changes (dragging the window between a 1x and HiDPI monitor)
    // fire no window resize and no column ResizeObserver notification;
    // listen to the resolution media query and re-run the relayout path so
    // the mounted canvases re-render at the new devicePixelRatio. Re-bound
    // on every change because the query string embeds the DPR value.
    #bindDprWatcher() {
        this.#unbindDprWatcher()
        if (typeof window === 'undefined'
            || typeof window.matchMedia !== 'function') return
        const dpr = devicePixelRatio || 1
        const query = window.matchMedia(`(resolution: ${dpr}dppx)`)
        const onDprChange = () => {
            this.#bindDprWatcher()
            if (this.#destroyed) return
            this.#relayout()
        }
        this.#dprQuery = query
        this.#dprQueryHandler = onDprChange
        try {
            if (typeof query.addEventListener === 'function') {
                query.addEventListener('change', onDprChange)
            } else if (typeof query.addListener === 'function') {
                query.addListener(onDprChange)
            }
        } catch { /* unsupported MediaQueryList events */ }
    }

    #unbindDprWatcher() {
        const query = this.#dprQuery
        const handler = this.#dprQueryHandler
        this.#dprQuery = null
        this.#dprQueryHandler = null
        if (!query || !handler) return
        try {
            if (typeof query.removeEventListener === 'function') {
                query.removeEventListener('change', handler)
            } else if (typeof query.removeListener === 'function') {
                query.removeListener(handler)
            }
        } catch { /* already detached */ }
    }

    // Surface render failures once as a user-visible toast plus console
    // warning instead of leaving a silent blank page.
    #notifyRenderFailure(entry, err) {
        console.warn(`PDF render failed for page ${entry?.index != null
            ? entry.index + 1 : '?'}`, err)
        if (this.#renderFailureNotified) return
        this.#renderFailureNotified = true
        const message = 'Could not render a PDF page at this size'
        try {
            if (typeof globalThis.folioApp?.toast === 'function') {
                globalThis.folioApp.toast(message)
                return
            }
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
        } catch { /* best-effort UI notice */ }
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

        // Capture phase on purpose: all focal math is client-space
        // from the start (page boxes, stage rect), and these listeners
        // own the whole lifecycle end points: touchend commits here,
        // touchcancel drops the preview (browser takeover, palm
        // rejection) instead of committing a cancelled gesture.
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
        // Capture-phase end/cancel so no later handler can re-enter
        // the gesture after it has settled exactly once.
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
        // No external touch manager: the stage CSS (touch-action:
        // pan-x pan-y) already excludes native pinch-zoom, and the
        // capture listeners above own the gesture end to end.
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

    #updatePinchZoom(distance, midX = null, midY = null) {
        const pinch = this.#pinch
        if (!pinch || this.#destroyed) return
        if (midX != null && midY != null) {
            pinch.currentClientX = midX
            pinch.currentClientY = midY
        }
        // Dead-band measured in client pixels from the gesture's initial
        // finger separation. Past the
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
        // The zoom changed the column width, so the cached prefix-sum
        // tops/heights are stale at the old width. Retention, active-
        // page lookup and the render scheduler's dequeue gating all
        // read them against the NEW scrollTop; without this they would
        // unload/drop every page. (The claimed width above makes the
        // coming #relayout return at its no-change guard, so nothing
        // else invalidates them.)
        this.#layoutDirty = true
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
                this.#markRestoringScroll()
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

    // Deferred zoom re-render for retained-but-off-viewport pages:
    // forcing every retained page at commit queued a serial raster
    // per page in the single worker, delaying the visible page's
    // sharp repaint by ~a second each. Off-viewport entries repaint
    // on idle instead (usually the observer/render guards have
    // already handled them by then); the fire-time rechecks make a
    // stale schedule a no-op. One pending schedule per entry.
    #scheduleZoomIdle(entry) {
        this.#cancelZoomIdle(entry)
        if (this.#destroyed) return
        const token = entry.token
        const gatedRun = () => {
            entry.zoomIdleHandle = null
            entry.zoomIdleKind = null
            if (this.#destroyed || this.#pinch?.previewing || this.#wheelZoom
                || entry.token !== token) return
            // Already handled (observer render, newer zoom commit, or
            // a render in flight whose force chain covers this zoom):
            // #renderPage's own guards dedupe, but skip the call when
            // the entry left retention meanwhile.
            if (!this.#entryInRetention(entry)) return
            this.#renderPage(entry, { force: true }).catch(() => {})
        }
        if (typeof requestIdleCallback === 'function') {
            entry.zoomIdleHandle = requestIdleCallback(gatedRun, { timeout: 250 })
            entry.zoomIdleKind = 'idle'
        } else {
            entry.zoomIdleHandle = setTimeout(gatedRun, 250)
            entry.zoomIdleKind = 'timeout'
        }
    }

    #cancelZoomIdle(entry) {
        const handle = entry.zoomIdleHandle
        if (handle == null) return
        entry.zoomIdleHandle = null
        const kind = entry.zoomIdleKind
        entry.zoomIdleKind = null
        try {
            if (kind === 'idle' && typeof cancelIdleCallback === 'function') {
                cancelIdleCallback(handle)
            } else {
                clearTimeout(handle)
            }
        } catch { /* already fired */ }
    }

    #renderZoomedPages() {
        if (this.#destroyed) return
        const container = this.#container
        const retained = this.#retainNearViewport()
        const viewTop = container.scrollTop - PINCH_PREVIEW_MARGIN
        const viewBottom = container.scrollTop + container.clientHeight
            + PINCH_PREVIEW_MARGIN
        // Nearest-to-viewport-centre first (layout tops): the visible
        // page's forced re-render should claim the first raster slot,
        // not whichever retained entry iteration reaches first. The
        // scheduler re-prioritizes at dequeue; this orders the pushes.
        const sorted = [...retained].sort((a, b) =>
            this.#renderJobDistance(a) - this.#renderJobDistance(b))
        for (const entry of sorted) {
            const top = this.#entryTop(entry)
            const height = this.#cssHeight(entry)
            const intersects = top + height > viewTop && top < viewBottom
            if (intersects || entry.rendering) {
                // Visible now, or already rendering (the force call
                // coalesces onto its chain): repaint immediately.
                this.#renderPage(entry, { force: true }).catch(() => {})
            } else if (entry.rendered) {
                // Retained but off-viewport: its bitmap stays visible
                // (CSS-stretched) until the idle repaint; forcing it
                // now would only queue worker time ahead of pages
                // the reader can actually see.
                this.#scheduleZoomIdle(entry)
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
    // Canonical text for a page: PDFium runs in stream order, each
    // run's str followed by '\n' when hasEOL (mirroring the <br> after
    // it in the text-layer DOM), so DOM selection offsets and
    // canonical offsets share one coordinate system. The model
    // builder (buildPdfiumTextModel) owns the char->run grouping.
    async #getPageTextModel(index) {
        const resolved = this.#textModels.get(index)
        if (resolved) {
            // LRU touch: reinsert as most-recently-used so the active
            // page and search window survive eviction.
            this.#textModels.delete(index)
            this.#textModels.set(index, resolved)
            return resolved
        }
        let pending = this.#textModelPromises.get(index)
        if (!pending) {
            // Generation guard: open()/destroy() bump the generation
            // and clear the caches; a fetch started under the old book
            // must not re-populate the new book's maps when it lands.
            const generation = this.#textModelGeneration
            pending = (async () => {
                const data = await this.#fetchPdfiumText(index)
                // Only fetch fallback dims when the client omitted the
                // unrotated page size (bare-chars-array shape).
                let fallbackDims = null
                if (Array.isArray(data) || !(Number(data?.pageW) > 0)
                    || !(Number(data?.pageH) > 0)) {
                    try { fallbackDims = await this.#getBookDims(index) } catch { fallbackDims = null }
                }
                const built = buildPdfiumTextModel(data, fallbackDims)
                const model = {
                    page: index, text: built.text, items: built.items,
                    runs: built.runs, pageW: built.pageW, pageH: built.pageH,
                    dispW: built.dispW, dispH: built.dispH,
                    rotation: built.rotation, _normalized: null,
                }
                if (!this.#destroyed && generation === this.#textModelGeneration) {
                    this.#textModels.set(index, model)
                    this.#textModelChars += model.text.length
                    while (this.#textModels.size > TEXT_MODEL_CACHE_MAX
                        || this.#textModelChars > TEXT_MODEL_CACHE_MAX_CHARS) {
                        const oldest = this.#textModels.keys().next().value
                        if (oldest === undefined || oldest === index) break
                        const evicted = this.#textModels.get(oldest)
                        this.#textModels.delete(oldest)
                        if (evicted) this.#textModelChars -= evicted.text.length
                    }
                }
                return model
            })()
            this.#textModelPromises.set(index, pending)
            // Drop the promise entry on settle (resolve OR reject): the
            // resolved model map is the cache from here on, and a
            // rejection must leave no stale promise blocking a retry.
            const dropPending = () => {
                if (this.#textModelPromises.get(index) === pending) {
                    this.#textModelPromises.delete(index)
                }
            }
            pending.then(dropPending, dropPending)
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
            const index = resolvedDestIndex(resolved)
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
        const q = normalizeSearchText(query || '')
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
    // otherwise re-anchor by context in widening-safety order: raw
    // prefix+text+suffix needles, whitespace-normalized context
    // needles (same order), then the bare quote (raw, then
    // whitespace-normalized) closest to the stored start. A null
    // return means unverified — callers must not rebuild rects from
    // the stored offsets then (see #resolveSegment).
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
            const near = Number.isFinite(start) ? start : 0
            const needles = []
            if (seg.prefix && seg.suffix) needles.push([seg.prefix + text + seg.suffix, seg.prefix.length])
            if (seg.prefix) needles.push([seg.prefix + text, seg.prefix.length])
            if (seg.suffix) needles.push([text + seg.suffix, 0])
            for (const [needle, back] of needles) {
                if (!needle) continue
                let bestForNeedle = null
                let idx = canon.indexOf(needle)
                while (idx >= 0) {
                    const candStart = idx + back
                    if (!bestForNeedle
                        || Math.abs(candStart - near) < Math.abs(bestForNeedle.start - near)) {
                        bestForNeedle = { start: candStart, end: candStart + text.length }
                    }
                    idx = canon.indexOf(needle, idx + 1)
                }
                if (bestForNeedle) return bestForNeedle
            }
            // Normalized context needles: same widening order, matched
            // through the whitespace-collapsed index (tolerates line-
            // wrap/space differences the raw needles missed), closest
            // occurrence to the stored start wins. Context-anchored
            // matches outrank the bare quote below.
            const contextTrio = [
                [seg.prefix || '', text, seg.suffix || ''],
                [seg.prefix || '', text, ''],
                ['', text, seg.suffix || ''],
            ]
            for (const [p, t, s] of contextTrio) {
                if (!p && !s) continue
                const m = findNormalizedContextMatch(model, p, t, s, start)
                if (m) return m
            }
            let best = null
            let idx = canon.indexOf(text)
            while (idx >= 0) {
                if (!best || Math.abs(idx - near) < Math.abs(best.start - near)) {
                    best = { start: idx, end: idx + text.length }
                }
                idx = canon.indexOf(text, idx + 1)
            }
            if (best) return best
        }
        return findNormalizedMatch(model, text, start)
    }

    // Resolve a stored segment to current offsets + (when the page is
    // rendered) a live DOM range and fresh normalized rects. Rects are
    // rebuilt from the DOM ONLY for a verified match (#matchSegment);
    // on no match the stored rects are returned with range null —
    // rebuilding from unverified stored offsets could paint a
    // highlight/selection over the wrong text after the canonical
    // text shifted (reader contract: never a wrong location).
    async #resolveSegment(entry, seg) {
        if (!entry || !seg) return null
        let model = null
        try { model = await this.#getPageTextModel(entry.index) } catch { model = null }
        const match = model ? this.#matchSegment(model, seg) : null
        const storedRects = Array.isArray(seg.rects) && seg.rects.length ? seg.rects : null
        if (!match) {
            return { start: seg.start, end: seg.end, range: null, rects: storedRects }
        }
        const { start, end } = match
        let range = null
        let rects = storedRects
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
            // Canvas-phase await (urgent): positioning/flash rects do
            // not need the text layer; selection below waits for it.
            await this.#renderPage(entry, { urgent: true })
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
            }
            // Selection and fresh flash rects need the text-layer DOM,
            // which lands after the canvas this navigation already
            // positioned on. Search hits carry no stored rects, so a
            // pre-text resolve cannot flash them (stored-anchor rects
            // already flashed above). If the layer phase is still
            // running, wait it out, then re-resolve: redraw flash rects
            // from live ranges and apply the selection range.
            const layersPromise = entry.rendering
            if ((select || flash || searchFlash) && layersPromise) {
                try { await layersPromise } catch { /* best-effort */ }
                if (!this.#destroyed) {
                    if (flash || searchFlash) {
                        this.#clearFlashMarks()
                        for (const seg of segments) {
                            const segEntry = this.#pages[seg.page] || entry
                            const resolved = await this.#resolveSegment(segEntry, seg)
                            const rects = resolved?.rects?.length ? resolved.rects : (seg.rects || [])
                            this.#flashRects(segEntry, rects, searchFlash ? 'search' : 'nav')
                        }
                    }
                    if (select) {
                        const resolvedSel = await this.#resolveSegment(entry, first)
                        if (resolvedSel?.range) {
                            try {
                                const s = document.getSelection()
                                s?.removeAllRanges()
                                s?.addRange(resolvedSel.range)
                            } catch { /* selection is best-effort */ }
                        }
                    }
                }
            } else if (select && resolvedFirst?.range) {
                try {
                    const s = document.getSelection()
                    s?.removeAllRanges()
                    s?.addRange(resolvedFirst.range)
                } catch { /* selection is best-effort */ }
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
        this.#markRestoringScroll()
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
    // {progress} | {index,label,subitems:[{pdfHit,excerpt}]}
    // | {progress:1, summary:{shown,truncated}} | 'done'.
    // Pages are fetched with bounded look-ahead (4) and yielded in order.
    async *search(query) {
        const token = ++this.#searchToken
        this.#searchMatchesByPage.clear()
        for (const entry of this.#pages) {
            entry.searchLayer?.querySelectorAll('.pdf-search-mark')
                .forEach(el => el.remove())
        }
        const q = normalizeSearchText(query || '')
        const total = this.#pages.length
        if (!q || !total || this.#destroyed) { yield 'done'; return }
        // stableLower (not toLowerCase) keeps query indexes aligned
        // with the cached stableLower haystack (see buildNormalizedLower).
        const qLower = stableLower(q)
        let totalHits = 0
        let truncated = false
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
            // Empty/whitespace-only pages build no normalized index:
            // there is nothing to match and no excerpt to slice.
            if (model && model.text && /\S/.test(model.text)) {
                const normalized = buildNormalizedText(model)
                const { text: normText, starts, ends } = normalized
                // Reuse the model's cached lower-cased index text
                // (stableLower keeps indexes aligned with starts/ends;
                // a fresh toLowerCase() per search both rebuilt it and
                // could misalign on length-changing folds).
                const hay = buildNormalizedLower(normalized)
                const hits = []
                let idx = hay.indexOf(qLower)
                while (idx >= 0 && hits.length < SEARCH_MAX_HITS_PER_PAGE
                    && totalHits + hits.length < SEARCH_MAX_HITS_TOTAL) {
                    const canonStart = starts[idx]
                    const canonEnd = ends[idx + qLower.length - 1]
                    if (canonStart != null && canonEnd != null) {
                        const matchEnd = idx + qLower.length
                        hits.push({
                            page: i,
                            start: canonStart,
                            end: canonEnd,
                            text: model.text.slice(canonStart, canonEnd),
                            excerpt: {
                                pre: (idx > 50 ? '…' : '')
                                    + normText.slice(Math.max(0, idx - 50), idx),
                                match: normText.slice(idx, matchEnd),
                                post: normText.slice(matchEnd, matchEnd + 50)
                                    + (matchEnd + 50 < normText.length ? '…' : ''),
                            },
                        })
                    }
                    idx = hay.indexOf(qLower, idx + 1)
                }
                // A cap stopped collection while another match remains
                // on this page: the shown total is a lower bound.
                if (idx >= 0 && (hits.length >= SEARCH_MAX_HITS_PER_PAGE
                    || totalHits + hits.length >= SEARCH_MAX_HITS_TOTAL)) {
                    truncated = true
                }
                if (hits.length) {
                    totalHits += hits.length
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
            // Hit caps reached: stop collecting/fetching here. If unseen
            // pages remain, the shown count is a lower bound (2000+).
            if (totalHits >= SEARCH_MAX_HITS_TOTAL) {
                if (i + 1 < total) truncated = true
                break
            }
            // Macrotask yield every 8 pages: the generator's own yields
            // only hand control to the consumer, but a 1,376-page scan
            // of awaited worker round-trips would otherwise starve
            // scroll/render tasks for the whole search duration.
            if ((i + 1) % 8 === 0 && i + 1 < total) {
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        }
        if (!this.#destroyed && token === this.#searchToken) {
            yield { progress: 1, summary: { shown: totalHits, truncated } }
            yield 'done'
        }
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
        const container = this.#container
        const scrollTop = container.scrollTop
        const probeY = scrollTop + 100

        this.#ensureLayout()
        const probeEntry = this.#entryAtY(probeY) || this.#pages[0]
        // Locator uses the page at the STAGE TOP (matching restore math:
        // entryTop + y * height). The 100px probe is kept only for the
        // progress fraction, so a boundary can report the previous page
        // for the locator while progress is already creeping forward.
        // +0.5 aligns with the reader's DOM rect tolerance at page tops.
        const locEntry = this.#entryAtY(scrollTop + 0.5) || this.#pages[0]
        const total = Math.max(1, this.#layoutTotal - this.#layoutPadTop)
        const probeTop = this.#layoutTops[probeEntry.index]
        const probeBefore = Math.max(0, probeTop - this.#layoutPadTop)
        const probeHeight = Math.max(1, this.#layoutHeights[probeEntry.index])
        const probeFrac = Math.max(0, Math.min(1,
            (probeY - probeTop) / probeHeight))
        let fraction = (probeBefore + probeFrac * probeHeight) / total
        const maxScroll = Math.max(0,
            container.scrollHeight - container.clientHeight)
        // At (or within 1px of) the bottom the bar is exactly 100%.
        if (maxScroll <= 0 || scrollTop >= maxScroll - 1) fraction = 1
        fraction = Math.max(0, Math.min(1, fraction))

        const locTop = this.#layoutTops[locEntry.index]
        const locHeight = Math.max(1, this.#layoutHeights[locEntry.index])
        // In a gap after a page (or in the top padding) the fraction
        // clamps to the nearest page edge, matching the reader's DOM
        // state: gap after page N -> page N at y = 1.
        const locFrac = Math.max(0, Math.min(1,
            (scrollTop - locTop) / locHeight))

        this.#currentBookIndex = locEntry.index

        // Page-level CFI (fake spine index), refined by text at the stage
        // top when the locator page has rendered, so resume and bookmarks
        // keep intra-page precision like the iframe path did.
        let cfi = null
        try { cfi = this.#view.getCFI(locEntry.index) } catch { /* ignore */ }
        let caretRange = null
        try {
            const containerRect = this.#container.getBoundingClientRect()
            const x = containerRect.left + containerRect.width / 2
            const y = containerRect.top + 1
            const range = document.caretRangeFromPoint?.(x, y)
            if (range && this.#pageEntryForNode(range.startContainer) === locEntry) {
                caretRange = range
                const exact = this.#view.getCFI(locEntry.index, range)
                if (exact) cfi = exact
            }
        } catch { /* fall back to the page CFI */ }
        this.#currentCfi = cfi

        // Page-based locator: the PDF resume/bookmark source of truth.
        // textOffset is included only when the canonical model for the
        // locator page is already cached (never fetched on scroll).
        let pdfLocation = null
        try {
            let textOffset
            let model = this.#textModels.get(locEntry.index)
            if (model) {
                // Touch-on-hit (map ops only, never a fetch): keep the
                // active page most-recently-used for scroll refinement.
                this.#textModels.delete(locEntry.index)
                this.#textModels.set(locEntry.index, model)
            }
            if (caretRange && model) {
                const off = domOffsetAt(locEntry.textLayerEl, caretRange.startContainer, caretRange.startOffset)
                if (off != null) textOffset = off
            }
            pdfLocation = {
                v: 1, kind: 'pdf', page: locEntry.index,
                y: Math.round(locFrac * 1e6) / 1e6,
                ...(textOffset != null ? { textOffset } : {}),
            }
        } catch { pdfLocation = null }
        this.#currentPdfLocation = pdfLocation

        let tocItem = null
        let pageItem = null
        try {
            const progress = this.#view.getProgressOf?.(probeEntry.index) || {}
            tocItem = progress.tocItem
            pageItem = progress.pageItem
        } catch { /* no outline progress available */ }

        this.#callbacks.onRelocate?.({
            fraction,
            tocItem,
            pageItem,
            cfi,
            pdfLocation,
            index: locEntry.index,
            sectionPos: locEntry.index,
            sectionCount: this.#pages.length,
        })
    }

    destroy() {
        this.#destroyed = true
        this.#unbindDprWatcher()
        this.#cancelReportScroll()
        if (this.#relayoutingReleaseRaf) {
            cancelAnimationFrame(this.#relayoutingReleaseRaf)
            this.#relayoutingReleaseRaf = 0
        }
        if (this.#restoringScrollReleaseRaf) {
            cancelAnimationFrame(this.#restoringScrollReleaseRaf)
            this.#restoringScrollReleaseRaf = 0
        }
        for (const index of [...this.#bitmapCache.keys()]) this.#dropBitmap(index)
        const pinch = this.#pinch
        this.#pinch = null
        this.#clearPinchPreview(pinch)
        this.#container.classList.remove('is-pinching')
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
        if (this.#sharpClipRaf) {
            cancelAnimationFrame(this.#sharpClipRaf)
            this.#sharpClipRaf = 0
        }
        for (const job of this.#renderQueue.splice(0)) job.resolve(false)
        this.#activeBaseRenders = 0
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
            entry.releaseSelectionGesture?.()
            entry.releaseSelectionGesture = null
            entry.token++
            entry.clipToken++
            // PDFium calls are not cancelable; the token bumps above
            // stale any in-flight paint/text/link work for this entry.
            entry.renderTask = null
            entry.clipTask = null
            this.#cancelSharpIdle(entry)
            this.#cancelZoomIdle(entry)
            this.#freeScratch(entry)
        }
        this.#textModels.clear()
        this.#textModelPromises.clear()
        this.#textModelChars = 0
        this.#textModelGeneration++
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
