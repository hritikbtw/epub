// EPUB context for the book agent.
//
// EPUBs are reflowable, so there are no fixed printed pages. We use the
// spine's section index as the stable "page" unit (1-indexed in the agent
// contract). It is deterministic across layouts and works for both the
// paginated reader and the continuous scroller. Citations jump to the start
// of the section.
//
// The adapter implements the same zero-based surface contract PdfPageStack
// exposes to AIPanel: getPageCount, getCurrentPage, getPageText, getAiContext,
// searchText, and goTo.

const DEFAULT_MAX_CHARS = 8000
const SEARCH_EXCERPT_RADIUS = 120
// Bounded LRU for section text (see #sectionEntry). Both caps apply: at
// most 32 sections, and at most ~8MB of retained string storage counted
// across every cached form (original + whitespace-collapsed + lowercased,
// 2 bytes per UTF-16 code unit). A whole-book scan therefore retains only
// the most recently touched sections instead of pinning every section's
// text for the lifetime of the context.
const TEXT_CACHE_MAX_ENTRIES = 32
const TEXT_CACHE_MAX_BYTES = 8_388_608
// Macrotask yield cadence for whole-book scans: every N sections, so a
// long scan stays responsive without a timer hop per section on
// thousand-section books (pdf-stack yields between pages the same way).
const SEARCH_YIELD_EVERY = 8

const emptyEntry = () => ({ text: '', searchText: '', searchLower: '', bytes: 0 })

const plainText = value => {
    if (value == null) return ''
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    if (Array.isArray(value)) return value.map(plainText).filter(Boolean).join(', ')
    if (typeof value === 'object') {
        return plainText(value.name ?? value.value ?? value['#text'] ?? '')
    }
    return ''
}

const normalizeText = value => String(value || '')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

// Case-fold one code point at a time, keeping the original character when
// its lowercase form changes length (e.g. Turkish İ, whose lowercase is
// two code units). Plain toLocaleLowerCase() would expand such characters
// and shift every later index in the lowercased haystack out of alignment
// with searchText, corrupting hit text/excerpt slices. Length-stable
// lowering keeps haystack, needle and searchText indexes interchangeable.
// Same semantics as pdf-stack's stableLower.
const stableLower = value => {
    let out = ''
    for (const ch of String(value)) {
        const lower = ch.toLowerCase()
        out += lower.length === ch.length ? lower : ch
    }
    return out
}

const clampText = (text, maxChars) => {
    const str = String(text || '')
    const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
        ? Math.trunc(Number(maxChars))
        : DEFAULT_MAX_CHARS
    return str.length <= cap ? str : str.slice(0, cap)
}

const excerptAround = (text, index, matchLength) => {
    const start = Math.max(0, index - SEARCH_EXCERPT_RADIUS)
    const end = Math.min(text.length, index + matchLength + SEARCH_EXCERPT_RADIUS)
    return `${start > 0 ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`
}

export class EpubAiContext {
    #book
    #getCurrentSection
    #goTo
    #textCache = new Map()
    #textCacheBytes = 0
    #tocCache = null
    #destroyed = false

    /**
     * @param {object} options
     * @param {object} options.book foliate-js book
     * @param {() => number} options.getCurrentSection current spine index
     * @param {(index: number) => Promise<void>} options.goTo navigate to a spine index
     */
    constructor({ book, getCurrentSection, goTo }) {
        this.#book = book || null
        this.#getCurrentSection = typeof getCurrentSection === 'function'
            ? getCurrentSection
            : () => 0
        this.#goTo = typeof goTo === 'function' ? goTo : async () => {}
    }

    #sections() {
        return Array.isArray(this.#book?.sections) ? this.#book.sections : []
    }

    getPageCount() {
        return this.#sections().length
    }

    getCurrentPage() {
        const count = this.getPageCount()
        if (!count) return 0
        const raw = Number(this.#getCurrentSection())
        if (!Number.isFinite(raw)) return 0
        return Math.max(0, Math.min(count - 1, Math.trunc(raw)))
    }

    // All cached forms of a section live in a single entry, so dropping
    // the entry evicts the original, collapsed and lowercased strings
    // together; the byte accounting drops with it.
    #dropCachedSection(index) {
        const entry = this.#textCache.get(index)
        if (!entry) return
        this.#textCache.delete(index)
        this.#textCacheBytes -= entry.bytes
    }

    #cacheSection(index, entry) {
        this.#dropCachedSection(index)
        // A single section larger than the whole budget is served to the
        // caller but never retained: caching it would evict everything
        // else and then itself.
        if (entry.bytes > TEXT_CACHE_MAX_BYTES) return
        this.#textCache.set(index, entry)
        this.#textCacheBytes += entry.bytes
        // Map order is insertion order and hits re-insert (see
        // #sectionEntry), so the front of the Map is least recently used.
        // The just-stored entry is newest and is evicted last; the loop
        // terminates once it is the only entry left, since its bytes are
        // within budget (checked above) and one entry is under the cap.
        while (this.#textCache.size > TEXT_CACHE_MAX_ENTRIES
            || this.#textCacheBytes > TEXT_CACHE_MAX_BYTES) {
            const oldest = this.#textCache.keys().next().value
            if (oldest === undefined || oldest === index) break
            this.#dropCachedSection(oldest)
        }
    }

    async #sectionEntry(index, signal = null) {
        if (this.#destroyed || signal?.aborted) return emptyEntry()
        const sections = this.#sections()
        if (!Number.isInteger(index) || index < 0 || index >= sections.length) return emptyEntry()
        const cached = this.#textCache.get(index)
        if (cached) {
            // Refresh recency so eviction drops least recently used first.
            this.#textCache.delete(index)
            this.#textCache.set(index, cached)
            return cached
        }
        let text = ''
        try {
            const doc = await sections[index].createDocument()
            if (!this.#destroyed && !signal?.aborted) {
                text = normalizeText(doc?.body?.innerText || doc?.body?.textContent || '')
            }
        } catch {
            text = ''
        }
        // The whitespace-collapsed and length-stably lowercased forms are
        // built exactly once, here, alongside the original text;
        // searchText() reuses them instead of re-normalizing and
        // re-lowercasing every section on every query. Empty sections
        // (including createDocument failures) are not cached: they carry
        // no search value, would
        // occupy LRU slots, and a later read retries createDocument.
        const searchText = text.replace(/\s+/g, ' ')
        const searchLower = stableLower(searchText)
        const entry = {
            text,
            searchText,
            searchLower,
            bytes: 2 * (text.length + searchText.length + searchLower.length),
        }
        if (!this.#destroyed && !signal?.aborted && text) this.#cacheSection(index, entry)
        return entry
    }

    async #sectionText(index, signal = null) {
        return (await this.#sectionEntry(index, signal)).text
    }

    /** Text for a zero-based spine section. */
    async getPageText(pageIndex, options = {}) {
        const index = Number(pageIndex)
        if (!Number.isInteger(index) || index < 0) return ''
        const text = await this.#sectionText(index, options?.signal || null)
        return clampText(text, options?.maxChars)
    }

    async #toc() {
        if (this.#tocCache) return this.#tocCache
        const raw = Array.isArray(this.#book?.toc) ? this.#book.toc : []
        if (!raw.length) {
            this.#tocCache = []
            return this.#tocCache
        }
        const flat = []
        const stack = []
        for (let i = raw.length - 1; i >= 0; i--) stack.push(raw[i])
        while (stack.length && flat.length < 240) {
            const item = stack.pop()
            if (!item) continue
            flat.push(item)
            const children = item.subitems || item.children
            if (Array.isArray(children)) {
                for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
            }
        }
        const entries = []
        for (const item of flat) {
            const label = normalizeText(item.label).replace(/\s+/g, ' ')
            if (!label) continue
            let index = null
            if (item.href != null && item.href !== '') {
                try {
                    const resolved = await this.#book.resolveHref?.(item.href)
                    if (Number.isInteger(resolved?.index)) index = resolved.index
                } catch { /* unresolved TOC href */ }
            }
            entries.push(index == null
                ? { label }
                : { label, page: index })
        }
        this.#tocCache = entries
        return entries
    }

    async getAiContext(options = {}) {
        const pageCount = this.getPageCount()
        const currentPage = this.getCurrentPage()
        const [toc, currentPageText] = await Promise.all([
            this.#toc(),
            pageCount ? this.getPageText(currentPage, { maxChars: options?.maxChars }) : '',
        ])
        const metadata = this.#book?.metadata || {}
        return {
            title: plainText(metadata.title).trim(),
            author: plainText(metadata.author).trim(),
            pageCount,
            currentPage,
            pageUnit: 'section',
            toc,
            currentPageText,
        }
    }

    /**
     * Search every spine section. Returns the same shape as the PDF surface:
     * zero-based `page` plus explicit 1-based `pageNumber`.
     */
    async searchText(query, options = {}) {
        const q = String(query || '').replace(/\s+/g, ' ').trim()
        const sections = this.#sections()
        const maxHits = Math.max(0, Math.trunc(Number(options?.limit) || 10))
        if (!q || !sections.length || !maxHits || this.#destroyed || options?.signal?.aborted) return []
        const needle = stableLower(q)
        const results = []
        let sinceYield = 0
        for (let index = 0; index < sections.length; index++) {
            if (this.#destroyed || options?.signal?.aborted || results.length >= maxHits) break
            const entry = await this.#sectionEntry(index, options?.signal || null)
            const normalized = entry.searchText
            const haystack = entry.searchLower
            if (normalized) {
                let from = 0
                while (results.length < maxHits) {
                    const at = haystack.indexOf(needle, from)
                    if (at < 0) break
                    results.push({
                        page: index,
                        pageNumber: index + 1,
                        text: normalized.slice(at, at + q.length),
                        excerpt: excerptAround(normalized, at, q.length),
                    })
                    from = at + Math.max(1, q.length)
                }
            }
            // Keep the reader responsive on large EPUBs: yield a macrotask
            // every SEARCH_YIELD_EVERY sections, as pdf-stack does between
            // pages. Empty sections count toward the cadence too (the
            // previous `continue` on empty text skipped the yield).
            if (++sinceYield >= SEARCH_YIELD_EVERY) {
                sinceYield = 0
                await new Promise(resolve => setTimeout(resolve, 0))
            }
        }
        return results
    }

    /** Navigate to a zero-based spine index. */
    async goTo(pageIndex) {
        const index = Number(pageIndex)
        if (!Number.isInteger(index) || index < 0) return
        if (index >= this.getPageCount()) return
        await this.#goTo(index)
    }

    destroy() {
        this.#destroyed = true
        this.#textCache.clear()
        this.#textCacheBytes = 0
        this.#tocCache = null
    }
}
