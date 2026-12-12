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

    async #sectionText(index, signal = null) {
        if (this.#destroyed || signal?.aborted) return ''
        const sections = this.#sections()
        if (!Number.isInteger(index) || index < 0 || index >= sections.length) return ''
        if (this.#textCache.has(index)) return this.#textCache.get(index)
        let text = ''
        try {
            const doc = await sections[index].createDocument()
            if (!this.#destroyed && !signal?.aborted) {
                text = normalizeText(doc?.body?.innerText || doc?.body?.textContent || '')
            }
        } catch {
            text = ''
        }
        if (!this.#destroyed && !signal?.aborted) this.#textCache.set(index, text)
        return text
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
        const needle = q.toLocaleLowerCase()
        const results = []
        for (let index = 0; index < sections.length; index++) {
            if (this.#destroyed || options?.signal?.aborted || results.length >= maxHits) break
            const text = await this.#sectionText(index, options?.signal || null)
            if (!text) continue
            const normalized = text.replace(/\s+/g, ' ')
            const haystack = normalized.toLocaleLowerCase()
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
            // Keep the reader responsive on large EPUBs.
            await new Promise(resolve => setTimeout(resolve, 0))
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
        this.#tocCache = null
    }
}
