// length for context in excerpts
const CONTEXT_LENGTH = 50

const normalizeWhitespace = str => str.replace(/\s+/g, ' ')

const makeExcerpt = (strs, { startIndex, startOffset, endIndex, endOffset }) => {
    const start = strs[startIndex]
    const end = strs[endIndex]
    const match = start === end
        ? start.slice(startOffset, endOffset)
        : start.slice(startOffset)
            + strs.slice(startIndex + 1, endIndex).join('')
            + end.slice(0, endOffset)
    const trimmedStart = normalizeWhitespace(start.slice(0, startOffset)).trimStart()
    const trimmedEnd = normalizeWhitespace(end.slice(endOffset)).trimEnd()
    const ellipsisPre = trimmedStart.length < CONTEXT_LENGTH ? '' : '…'
    const ellipsisPost = trimmedEnd.length < CONTEXT_LENGTH ? '' : '…'
    const pre = `${ellipsisPre}${trimmedStart.slice(-CONTEXT_LENGTH)}`
    const post = `${trimmedEnd.slice(0, CONTEXT_LENGTH)}${ellipsisPost}`
    return { pre, match, post }
}

const simpleSearch = function* (strs, query, options = {}) {
    const { locales = 'en', sensitivity } = options
    const matchCase = sensitivity === 'variant'
    const haystack = strs.join('')
    const lowerHaystack = matchCase ? haystack : haystack.toLocaleLowerCase(locales)
    const needle = matchCase ? query : query.toLocaleLowerCase(locales)
    const needleLength = needle.length
    if (!needleLength) return
    let index = -1
    let strIndex = -1
    let sum = 0
    do {
        index = lowerHaystack.indexOf(needle, index + 1)
        if (index > -1) {
            while (sum <= index && strIndex + 1 < strs.length) sum += strs[++strIndex].length
            const startIndex = strIndex
            const startOffset = index - (sum - strs[strIndex].length)
            const end = index + needleLength
            // guard: a match ending at the haystack end must stay on the
            // last string instead of advancing past it
            while (sum <= end && strIndex + 1 < strs.length) sum += strs[++strIndex].length
            const endIndex = strIndex
            const endOffset = end - (sum - strs[strIndex].length)
            const range = { startIndex, startOffset, endIndex, endOffset }
            yield { range, excerpt: makeExcerpt(strs, range) }
        }
    } while (index > -1)
}

const MARK_OR_FORMAT = /[\p{M}\p{Format}]/gu

const makeSegmenterCollator = (locales, granularity, sensitivity) => {
    try {
        return {
            segmenter: new Intl.Segmenter(locales, { usage: 'search', granularity }),
            collator: new Intl.Collator(locales, { sensitivity }),
        }
    } catch (e) {
        console.warn(e)
        return {
            segmenter: new Intl.Segmenter('en', { usage: 'search', granularity }),
            collator: new Intl.Collator('en', { sensitivity }),
        }
    }
}

// The original sliding-window segmenter scan, verbatim except that it
// yields bare ranges (callers add excerpts). Used both for the full-scan
// fallback and to verify candidate windows, so windowed results match
// full-scan results except possibly at window edges (see expandWindow).
const segmenterCore = function* (strs, query, segmenter, collator, queryLength) {
    // empty query: queryLength 0 would match the empty window and deref
    // substrArr[0]; yield nothing instead of throwing
    if (!queryLength) return
    const substrArr = []
    let strIndex = 0
    let segments = segmenter.segment(strs[strIndex])[Symbol.iterator]()
    main: while (strIndex < strs.length) {
        while (substrArr.length < queryLength) {
            const { done, value } = segments.next()
            if (done) {
                // the current string is exhausted
                // move on to the next string
                strIndex++
                if (strIndex < strs.length) {
                    segments = segmenter.segment(strs[strIndex])[Symbol.iterator]()
                    continue
                } else break main
            }
            const { index, segment } = value
            // ignore formatting characters
            if (!/[^\p{Format}]/u.test(segment)) continue
            // normalize whitespace
            if (/\s/u.test(segment)) {
                if (!/\s/u.test(substrArr[substrArr.length - 1]?.segment))
                    substrArr.push({ strIndex, index, segment: ' ' })
                continue
            }
            value.strIndex = strIndex
            substrArr.push(value)
        }
        const substr = substrArr.map(x => x.segment).join('')
        if (collator.compare(query, substr) === 0) {
            const endIndex = strIndex
            const lastSeg = substrArr[substrArr.length - 1]
            const endOffset = lastSeg.index + lastSeg.segment.length
            const startIndex = substrArr[0].strIndex
            const startOffset = substrArr[0].index
            const range = { startIndex, startOffset, endIndex, endOffset }
            yield range
        }
        substrArr.shift()
    }
}

// Fold text for the cheap prefilter only: lowercase, NFKD with combining
// marks and format chars stripped, whitespace runs collapsed to one space
// (mirroring what segmenterCore normalizes). This makes the prefilter
// accent-insensitive like collator sensitivities `base`/`case`, at the
// cost of per-code-point casing and of treating
// compatibility-equivalents (ligatures etc.) as candidates -- verification
// by segmenterCore decides every candidate, so folds can only affect
// recall, never precision, except at window edges.
const foldWithMap = (text, locales) => {
    const map = []
    const parts = []
    let lastWasSpace = false
    for (let i = 0; i < text.length;) {
        let char = text[i]
        let codePoint = char.charCodeAt(0)
        let folded
        if (codePoint < 128)
            folded = codePoint >= 65 && codePoint <= 90
                ? char.toLocaleLowerCase(locales)
                : codePoint === 32 || (codePoint >= 9 && codePoint <= 13) ? ' ' : char
        else {
            codePoint = text.codePointAt(i)
            char = String.fromCodePoint(codePoint)
            // fold curly quotes (U+2018-U+201D) to straight ones so
            // e.g. \u201Cdon\u2019t\u201D prefilters as "don't"
            if (codePoint >= 0x2018 && codePoint <= 0x201B) folded = "'"
            else if (codePoint >= 0x201C && codePoint <= 0x201D) folded = '"'
            // per-code-point lowering loses Greek final-sigma context;
            // Unicode case folding maps both sigma forms to \u03C3
            else if (codePoint === 0x03C2) folded = '\u03C3'
            else if (/\s/u.test(char)) folded = ' '
            else folded = char.normalize('NFKD')
                .replace(MARK_OR_FORMAT, '')
                .toLocaleLowerCase(locales)
                .replace(MARK_OR_FORMAT, '')
        }
        if (folded === ' ') {
            if (lastWasSpace) { i += char.length; continue }
            lastWasSpace = true
            parts.push(' ')
            map.push(i)
        } else if (folded) {
            lastWasSpace = false
            parts.push(folded)
            for (let j = 0; j < folded.length; j++) map.push(i)
        }
        i += char.length
    }
    // sentinel: folded index == folded.length maps to end of text
    map.push(text.length)
    return { folded: parts.join(''), map }
}

const charLengthAt = (text, i) =>
    text.codePointAt(i) > 0xFFFF ? 2 : 1

const isHangulJamo = codePoint =>
    (codePoint >= 0x1100 && codePoint <= 0x11FF)
    || (codePoint >= 0xA960 && codePoint <= 0xA97F)
    || (codePoint >= 0xD7B0 && codePoint <= 0xD7FF)

// Grow a candidate window so its edges do not split a grapheme cluster
// (combining marks, format/ZWJ sequences, surrogate pairs, Hangul jamo),
// do not cut a whitespace run in half, and -- for word granularity, where
// truncated words would false-positive -- extend to whitespace boundaries.
const prevCharStart = (text, i) => {
    let start = i - 1
    const code = text.charCodeAt(start)
    if (code >= 0xDC00 && code <= 0xDFFF && start > 0) start--
    return start
}

const expandWindow = (text, start, end, granularity) => {
    const word = granularity === 'word'
    // Each step moves only when the edge is *inside* a run/cluster/token,
    // so expansion stops at the boundary instead of cascading past it.
    while (start > 0) {
        const at = text.codePointAt(start)
        // split surrogate pair: step back to the pair's first half
        if (at >= 0xDC00 && at <= 0xDFFF) { start--; continue }
        const prevStart = prevCharStart(text, start)
        const prev = text.slice(prevStart, start)
        const charAt = text.slice(start, start + charLengthAt(text, start))
        const prevIsWs = /\s/u.test(prev)
        const charIsWs = /\s/u.test(charAt)
        if ((prevIsWs && charIsWs)
            || /[\p{M}\p{Format}]/u.test(charAt) || isHangulJamo(at)
            || prev === '\u200D'
            || (word && !prevIsWs && !charIsWs)) start = prevStart
        else break
    }
    while (end < text.length) {
        const at = text.codePointAt(end)
        if (at >= 0xDC00 && at <= 0xDFFF) { end++; continue }
        const charAt = text.slice(end, end + charLengthAt(text, end))
        const prev = end > 0 ? text.slice(prevCharStart(text, end), end) : ''
        const charIsWs = /\s/u.test(charAt)
        const prevIsWs = /\s/u.test(prev)
        if ((charIsWs && prevIsWs)
            || /[\p{M}\p{Format}]/u.test(charAt) || isHangulJamo(at)
            || prev === '\u200D'
            || (word && !charIsWs && !prevIsWs)) end += charAt.length
        else break
    }
    return [start, end]
}

const makeLocators = strs => {
    const starts = []
    let sum = 0
    for (const str of strs) { starts.push(sum); sum += str.length }
    const locate = (offset, isEnd) => {
        // start: str containing offset (largest start <= offset)
        // end: str containing the last matched char (largest start < offset),
        // so an end at a node boundary stays on the previous node
        let lo = 0, hi = starts.length - 1, index = 0
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            if (isEnd ? starts[mid] < offset : starts[mid] <= offset) {
                index = mid; lo = mid + 1
            } else hi = mid - 1
        }
        return [index, offset - starts[index]]
    }
    return { locateStart: offset => locate(offset, false), locateEnd: offset => locate(offset, true) }
}

const PREFILTER_MIN_LENGTH = 4096

// NOTE on chunking: this generator is drained synchronously --
// searchMatcher's func is pulled by textWalker's sync generator and
// view.#searchBook Array.from()s each section -- so it cannot yield
// progress/chunk markers (they would be read as results) or yield to the
// event loop without changing the sync generator contract in files this
// change does not own. Chunking is therefore structural: candidates are
// verified and yielded incrementally instead of scanning the whole
// section before the first match.
const segmenterSearch = function* (strs, query, options = {}) {
    const { locales = 'en', granularity = 'word', sensitivity = 'base' } = options
    const { segmenter, collator } = makeSegmenterCollator(locales, granularity, sensitivity)
    // canonical locale string (e.g. array/object locales resolved)
    const locale = segmenter.resolvedOptions().locale
    const queryLength = Array.from(segmenter.segment(query)).length
    const haystack = strs.join('')
    const fullScan = function* () {
        for (const range of segmenterCore(strs, query, segmenter, collator, queryLength))
            yield { range, excerpt: makeExcerpt(strs, range) }
    }
    if (haystack.length < PREFILTER_MIN_LENGTH) { yield* fullScan(); return }
    const { folded, map } = foldWithMap(haystack, locale)
    const needle = foldWithMap(query, locale).folded.trim()
    if (!needle) { yield* fullScan(); return }
    const slack = 24 + query.length
    const windows = []
    let index = -1
    do {
        index = folded.indexOf(needle, index + 1)
        if (index > -1) {
            const start = Math.max(0, map[index] - slack)
            const end = Math.min(haystack.length, map[index + needle.length] + slack)
            const [winStart, winEnd] = expandWindow(haystack, start, end, granularity)
            const lastWin = windows[windows.length - 1]
            if (lastWin && winStart <= lastWin[1]) lastWin[1] = Math.max(lastWin[1], winEnd)
            else windows.push([winStart, winEnd])
        }
    } while (index > -1)
    const covered = windows.reduce((sum, [s, e]) => sum + (e - s), 0)
    // Dense queries (or no candidates) gain nothing from windows: the
    // merged window would be most of the section. Fall back to the exact
    // full scan so those cases keep identical behavior, minus fold cost.
    if (!windows.length || covered > haystack.length / 2) { yield* fullScan(); return }
    const { locateStart, locateEnd } = makeLocators(strs)
    for (const [winStart, winEnd] of windows) {
        const text = haystack.slice(winStart, winEnd)
        for (const range of segmenterCore([text], query, segmenter, collator, queryLength)) {
            const [startIndex, startOffset] = locateStart(winStart + range.startOffset)
            const [endIndex, endOffset] = locateEnd(winStart + range.endOffset)
            const mapped = { startIndex, startOffset, endIndex, endOffset }
            yield { range: mapped, excerpt: makeExcerpt(strs, mapped) }
        }
    }
}

export const search = (strs, query, options) => {
    const { granularity = 'grapheme', sensitivity = 'base' } = options
    if (!Intl?.Segmenter || (granularity === 'grapheme'
    && (sensitivity === 'variant' || sensitivity === 'accent')))
        return simpleSearch(strs, query, options)
    return segmenterSearch(strs, query, options)
}

export const searchMatcher = (textWalker, opts) => {
    const { defaultLocale, matchCase, matchDiacritics, matchWholeWords, acceptNode } = opts
    return function* (doc, query) {
        const iter = textWalker(doc, function* (strs, makeRange) {
            for (const result of search(strs, query, {
                locales: doc.body.lang || doc.documentElement.lang || defaultLocale || 'en',
                granularity: matchWholeWords ? 'word' : 'grapheme',
                sensitivity: matchDiacritics && matchCase ? 'variant'
                : matchDiacritics && !matchCase ? 'accent'
                : !matchDiacritics && matchCase ? 'case'
                : 'base',
            })) {
                const { startIndex, startOffset, endIndex, endOffset } = result.range
                result.range = makeRange(startIndex, startOffset, endIndex, endOffset)
                yield result
            }
        }, acceptNode)
        for (const result of iter) yield result
    }
}
