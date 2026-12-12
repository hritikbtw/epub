// Tool schemas and execution for the browser book agent. Pure aside from
// calling the injected context provider; no DOM, no fetch, no keys.
//
// Context provider contract (injected into BookAgent):
//   getAiContext() -> {title, author, pageCount, currentPage,
//                      toc: [{label, page}], currentPageText}
//   getPageText(page, {maxChars}) -> string        (may be async)
//   searchText(query, {limit}) -> [{page, pageNumber, excerpt, text?}]

export const SEARCH_BOOK_LIMIT = 10
export const SEARCH_BOOK_LIMIT_MAX = 25
export const READ_PAGE_MAX_CHARS = 8000
export const READ_PAGE_MAX_CHARS_CAP = 12000
export const EXCERPT_MAX_CHARS = 500

/** OpenAI-format tool schemas sent with every chat request. */
export const TOOL_SCHEMAS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'search_book',
      description:
        'Search the full text of the book the user is reading. Returns matching pages with short excerpts. The query is a case-insensitive phrase match (spaces also match across PDF line breaks), so prefer a short phrase or a single keyword; long multi-word queries may return no hits. Use this before answering questions about the book as a whole.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search for in the book.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: SEARCH_BOOK_LIMIT_MAX,
            description: `Maximum number of hits to return (default ${SEARCH_BOOK_LIMIT}).`,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_page',
      description:
        'Read the full extracted text of one page (1-indexed) of the book.',
      parameters: {
        type: 'object',
        properties: {
          page: { type: 'integer', minimum: 1, description: 'Page number, 1-indexed.' },
          maxChars: {
            type: 'integer',
            minimum: 1,
            maximum: READ_PAGE_MAX_CHARS_CAP,
            description: `Maximum characters to return (default ${READ_PAGE_MAX_CHARS}).`,
          },
        },
        required: ['page'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_toc',
      description:
        'Get the table of contents of the book: section labels with their starting page numbers.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
])

const clampInt = (value, fallback, min, max) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

const clip = (value, maxChars) => {
  const str = value == null ? '' : String(value)
  return str.length <= maxChars ? str : `${str.slice(0, maxChars)}...`
}

/**
 * Parse a tool-call `arguments` payload. Models stream arguments as JSON
 * fragments; providers occasionally emit empty or malformed strings.
 * Never throws: malformed JSON yields {} (execution then reports the
 * missing fields as a tool error the model can recover from).
 */
export function parseToolArguments(raw) {
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** Normalize searchText() hits to [{page, excerpt}] with a usable page. */
export function normalizeSearchResults(results) {
  if (!Array.isArray(results)) return []
  const out = []
  for (const hit of results) {
    if (!hit || typeof hit !== 'object') continue
    // pageNumber is explicitly 1-based; `page` may be a 0-based book index,
    // so prefer the unambiguous field when both are present (page 0 would
    // otherwise be discarded by the >= 1 filter).
    const pageRaw = hit.pageNumber ?? hit.page ?? hit.page_number
    const page = Number(pageRaw)
    if (!Number.isFinite(page) || page < 1) continue
    const excerpt = clip(hit.excerpt ?? hit.text ?? hit.snippet ?? '', EXCERPT_MAX_CHARS)
    out.push({ page: Math.trunc(page), excerpt })
  }
  return out
}

/** Citations for a set of page numbers: [{page}...], de-duplicated, sorted. */
export function citationsForPages(pages, excerptsByPage = {}) {
  const byPage = new Map()
  for (const page of pages || []) {
    const n = Number(page)
    if (!Number.isFinite(n) || n < 1) continue
    const p = Math.trunc(n)
    if (!byPage.has(p)) {
      byPage.set(p, excerptsByPage[p] ? { page: p, excerpt: excerptsByPage[p] } : { page: p })
    } else if (!byPage.get(p).excerpt && excerptsByPage[p]) {
      byPage.get(p).excerpt = excerptsByPage[p]
    }
  }
  return [...byPage.values()].sort((a, b) => a.page - b.page)
}

/**
 * Execute one tool call against the context provider.
 *
 * Resolves to { result, citations } where `result` is JSON-serializable
 * (it becomes the tool message content) and `citations` are the pages this
 * call actually touched. Tool-level problems (bad args, missing provider
 * method, page out of range, provider threw) resolve to
 * { result: { error }, citations: [] } instead of throwing, so the model
 * gets a chance to recover in the next round.
 *
 * `name` may be omitted when `call` is a full OpenAI tool_call object
 * ({function: {name, arguments}}); arguments may be a JSON string or object.
 */
export async function executeToolCall(call, provider, nameOverride, options = {}) {
  const name = nameOverride || call?.function?.name || call?.name || ''
  const args = parseToolArguments(
    call?.function?.arguments ?? call?.arguments ?? call?.args ?? {},
  )
  const fail = error => ({ result: { error }, citations: [] })
  const signal = options?.signal || null
  const aborted = () => !!signal?.aborted

  try {
    if (aborted()) return fail('Request aborted.')
    switch (name) {
      case 'search_book': {
        const query = args.query == null ? '' : String(args.query).trim()
        if (!query) return fail('search_book requires a non-empty "query" string.')
        if (typeof provider?.searchText !== 'function') {
          return fail('search_book is unavailable: the book context provider does not implement searchText().')
        }
        const limit = clampInt(args.limit, SEARCH_BOOK_LIMIT, 1, SEARCH_BOOK_LIMIT_MAX)
        const hits = await provider.searchText(
          query,
          signal ? { limit, signal } : { limit },
        )
        if (aborted()) return fail('Request aborted.')
        const results = normalizeSearchResults(hits)
        const excerptsByPage = {}
        for (const r of results) if (r.excerpt && !(r.page in excerptsByPage)) excerptsByPage[r.page] = r.excerpt
        return {
          result: { query, count: results.length, results },
          citations: citationsForPages(results.map(r => r.page), excerptsByPage),
        }
      }
      case 'read_page': {
        const page = Math.trunc(Number(args.page))
        if (!Number.isFinite(page) || page < 1) {
          return fail('read_page requires a "page" integer >= 1.')
        }
        if (typeof provider?.getPageText !== 'function') {
          return fail('read_page is unavailable: the book context provider does not implement getPageText().')
        }
        // Bounds-check against the book when the provider can tell us.
        let pageCount = null
        if (typeof provider?.getAiContext === 'function') {
          try {
            const ctx = await provider.getAiContext()
            if (Number.isFinite(Number(ctx?.pageCount))) pageCount = Number(ctx.pageCount)
          } catch { /* bounds check is best-effort */ }
        }
        if (pageCount != null && page > pageCount) {
          return fail(`Page ${page} is out of range: this book has ${pageCount} pages.`)
        }
        const maxChars = clampInt(args.maxChars, READ_PAGE_MAX_CHARS, 1, READ_PAGE_MAX_CHARS_CAP)
        const text = await provider.getPageText(
          page,
          signal ? { maxChars, signal } : { maxChars },
        )
        if (aborted()) return fail('Request aborted.')
        const pageText = text == null ? '' : String(text)
        return {
          result: { page, text: pageText },
          citations: citationsForPages([page]),
        }
      }
      case 'get_toc': {
        if (typeof provider?.getAiContext !== 'function') {
          return fail('get_toc is unavailable: the book context provider does not implement getAiContext().')
        }
        const ctx = await provider.getAiContext()
        const toc = Array.isArray(ctx?.toc) ? ctx.toc : []
        return {
          result: {
            title: ctx?.title || null,
            pageCount: Number.isFinite(Number(ctx?.pageCount)) ? Number(ctx.pageCount) : null,
            toc: toc.map(entry => ({
              label: entry?.label != null ? String(entry.label) : '',
              page: Number(entry?.page ?? entry?.pageNumber) || null,
            })),
          },
          citations: [],
        }
      }
      default:
        return fail(`Unknown tool "${name || '(unnamed)'}". Available tools: search_book, read_page, get_toc.`)
    }
  } catch (err) {
    return fail(`${name} failed: ${err?.message || String(err)}`)
  }
}

/** Convenience wrapper taking a bare tool name + args object/string. */
export async function executeTool(name, args, provider) {
  return executeToolCall({ function: { name, arguments: args ?? {} } }, provider, name)
}

export const TOOL_NAMES = Object.freeze(TOOL_SCHEMAS.map(t => t.function.name))
