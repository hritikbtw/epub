// Browser book agent core: streaming OpenAI-compatible chat completions
// with tool use, against a configurable endpoint. Plain fetch + ES modules
// only -- no bundler, no npm dependency. The endpoint and client token are
// supplied by the caller and stored by the UI (localStorage), so the same
// agent works with a remote gateway or any CORS-enabled OpenAI-compatible
// service.
//
// Quick start (for whoever wires this into the reader UI):
//
//   import { BookAgent } from './src/ai/agent.js'
//
//   const agent = new BookAgent({
//     contextProvider: {              // adapts the reader to the contract below
//       getAiContext () { ... },      // -> {title, author, pageCount,
//                                     //     currentPage, toc:[{label,page}],
//                                     //     currentPageText}
//       getPageText (page, {maxChars}) { ... },   // -> string (may be async)
//       searchText (query, {limit}) { ... },      // -> [{page, excerpt}]
//     },
//     bookId: bookRecord.id,          // scopes persisted history to this book
//     // endpoint and model are required (any OpenAI-compatible chat-completions URL)
//     // and the model ID that endpoint expects
//   })
//
//   const { text, citations } = await agent.ask(question, {
//     onToken:    (deltaText) => appendToBubble(deltaText), // note: also fires
//                                  // for pre-tool preamble text in tool rounds;
//                                  // treat onTool as a separator/marker in the UI
//     onTool:     ({name, args, result}) => showToolChip(name),
//     onCitations:(citations) => renderCitationChips(citations), // [{page, excerpt?}]
//     onDone:     ({text, citations}) => finalizeBubble(),
//     onError:    (err) => showError(err.message),
//   })
//   agent.abort()          // stop the in-flight request
//   agent.clearHistory()   // wipe this book's persisted chat (+ new session)
//
// ask() rejects with BookAgentError (err.code) on failure -- including
// 'aborted' when abort() is called. Nothing is persisted for a failed or
// aborted turn, so the user can simply retry.

import { buildSystemPrompt } from './prompt.js?v=ai30'
import {
  TOOL_SCHEMAS,
  executeToolCall,
  parseToolArguments,
  citationsForPages,
} from './tools.js?v=ai30'

export { buildSystemPrompt } from './prompt.js?v=ai30'
export {
  TOOL_SCHEMAS,
  TOOL_NAMES,
  executeToolCall,
  executeTool,
  parseToolArguments,
  normalizeSearchResults,
  citationsForPages,
} from './tools.js?v=ai30'

export const DEFAULT_ENDPOINT = ''
export const DEFAULT_MODEL = ''
export const DEFAULT_MAX_HISTORY = 40
export const DEFAULT_MAX_TOOL_ROUNDS = 5
export const HISTORY_STORAGE_PREFIX = 'folio-ai:chat:'

// Appended as a system message on the last round. Some models keep emitting
// native tool syntax as plain text when tools are disabled, so the instruction
// is explicit.
export const FINAL_ROUND_INSTRUCTION =
  'You have reached the tool-call limit. Do not call, invoke, or describe any ' +
  'more tools, and do not emit tool-call markup. Answer the user now using ' +
  'only the information already gathered in this conversation. Cite pages ' +
  'in the form (p. N) when the information came from the book.'

/** Error type for every failure ask() can surface. `code` is stable. */
export class BookAgentError extends Error {
  constructor(message, code, extras = {}) {
    super(message)
    this.name = 'BookAgentError'
    this.code = code
    if (extras.status != null) this.status = extras.status
    if (extras.cause != null) this.cause = extras.cause
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/** Generic session id sent as X-Session-Id: UUID when available. */
export function createSessionId() {
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  return `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/** localStorage key scoping a chat to one book. */
export function storageKeyFor(bookId) {
  const raw = bookId == null ? '' : String(bookId)
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `${HISTORY_STORAGE_PREFIX}${slug || 'default'}`
}

/** Reduce OpenAI `content` (string or parts array) to plain text. */
export function extractTextContent(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part
        if (part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

/**
 * Merge a streamed tool_calls delta into the accumulating array.
 * Deltas arrive as {index, id, type, function:{name, arguments}} fragments
 * where arguments is concatenated chunk by chunk. Mutates and returns arr.
 */
export function mergeToolCallDelta(toolCalls, delta) {
  if (!Array.isArray(toolCalls) || !delta || typeof delta !== 'object') return toolCalls
  const deltas = Array.isArray(delta) ? delta : [delta]
  for (const d of deltas) {
    if (!d || typeof d !== 'object') continue
    const index = Number.isInteger(d.index) ? d.index : toolCalls.length
    if (!toolCalls[index]) toolCalls[index] = { type: 'function', function: { name: '', arguments: '' } }
    const call = toolCalls[index]
    if (d.id) call.id = d.id
    if (d.type) call.type = d.type
    if (d.function) {
      if (d.function.name) call.function.name = (call.function.name || '') + d.function.name
      if (d.function.arguments != null) {
        call.function.arguments = (call.function.arguments || '') + String(d.function.arguments)
      }
    }
    if (d.name && !call.function.name) call.function.name = d.name
    if (d.arguments != null && d.function == null) {
      call.function.arguments = (call.function.arguments || '') + String(d.arguments)
    }
  }
  return toolCalls
}

/**
 * Fold one chat-completion chunk (streaming delta or a whole non-streamed
 * message) into state = {content: string, toolCalls: []}. Text deltas are
 * reported via onDeltaText; reasoning deltas are deliberately ignored.
 */
export function applyChatCompletionChunk(state, chunk, onDeltaText) {
  const choice = chunk?.choices?.[0]
  const delta = choice?.delta || choice?.message
  if (!delta || typeof delta !== 'object') return state
  const text = extractTextContent(delta.content)
  if (text) {
    state.content += text
    if (onDeltaText) onDeltaText(text)
  }
  if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
    mergeToolCallDelta(state.toolCalls, delta.tool_calls)
  }
  return state
}

/**
 * Incremental SSE parser: push(text) -> parsed JSON events, in order.
 * Handles [DONE], comment/keep-alive lines, CRLF, and chunks split
 * mid-event. Malformed data payloads are skipped (returns no event).
 */
export class SseParser {
  #buffer = ''

  push(text) {
    if (!text) return []
    // Keep a trailing CR until the next chunk so a CRLF split across two
    // network chunks is not turned into two newlines (which would look like
    // an event boundary and truncate the event).
    this.#buffer += String(text)
    const trailingCR = this.#buffer.endsWith('\r')
    let normalized = trailingCR ? this.#buffer.slice(0, -1) : this.#buffer
    normalized = normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    this.#buffer = trailingCR ? `${normalized}\r` : normalized
    const events = []
    let idx
    while ((idx = this.#buffer.indexOf('\n\n')) >= 0) {
      const rawEvent = this.#buffer.slice(0, idx)
      this.#buffer = this.#buffer.slice(idx + 2)
      const event = parseSseEvent(rawEvent)
      if (event !== undefined) events.push(event)
    }
    return events
  }

  /** Parse any remainder left without a trailing blank line. */
  flush() {
    const raw = this.#buffer
    this.#buffer = ''
    if (!raw.trim()) return []
    const event = parseSseEvent(raw)
    return event !== undefined ? [event] : []
  }
}

function parseSseEvent(rawEvent) {
  const dataLines = []
  for (const line of rawEvent.split('\n')) {
    if (!line || line.startsWith(':')) continue // blank / comment / keep-alive
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    // event:, id:, retry: lines are ignored
  }
  if (dataLines.length === 0) return undefined
  const data = dataLines.join('\n').trim()
  if (data === '[DONE]') return { done: true }
  if (!data) return undefined
  try {
    return JSON.parse(data)
  } catch {
    return undefined // skip malformed payload rather than dying mid-stream
  }
}

/** Parse a complete SSE document at once (non-streaming fallbacks). */
export function parseSseText(text) {
  const parser = new SseParser()
  return [...parser.push(text || ''), ...parser.flush()]
}

/**
 * Page numbers the assistant explicitly cited in `text`, as
 * "(p. N)" / "(pp. 4–6)" / "pages 24, 26" citations:
 * [{page}...] de-duplicated and sorted.
 */
export function extractCitationsFromText(text) {
  const pages = new Set()
  const str = text == null ? '' : String(text)
  // One citation group: p./pp./page/pages followed by a comma-separated
  // list of single pages or ranges (en/em dash or hyphen).
  const groups = /\b(?:pp?|pages?)\.?\s*(\d{1,6}(?:\s*[–—-]\s*\d{1,6})?(?:\s*,\s*\d{1,6}(?:\s*[–—-]\s*\d{1,6})?)*)/gi
  for (const group of str.matchAll(groups)) {
    for (const part of group[1].split(',')) {
      const range = part.match(/^\s*(\d{1,6})(?:\s*[–—-]\s*(\d{1,6}))?\s*$/)
      if (!range) continue
      const start = Number(range[1])
      const end = range[2] ? Number(range[2]) : start
      if (!Number.isFinite(start) || start < 1) continue
      if (!Number.isFinite(end) || end < start) {
        pages.add(start)
        continue
      }
      // Guard against a typo turning into thousands of chips.
      if (end - start > 50) {
        pages.add(start)
        continue
      }
      for (let page = start; page <= end; page++) pages.add(page)
    }
  }
  return citationsForPages([...pages])
}

/** Merge citation lists by page (first excerpt wins), sorted by page. */
export function mergeCitations(...lists) {
  const byPage = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const cite of list) {
      const page = Math.trunc(Number(cite?.page ?? cite?.pageNumber))
      if (!Number.isFinite(page) || page < 1) continue
      const existing = byPage.get(page)
      if (!existing) {
        byPage.set(page, cite?.excerpt ? { page, excerpt: String(cite.excerpt) } : { page })
      } else if (!existing.excerpt && cite?.excerpt) {
        existing.excerpt = String(cite.excerpt)
      }
    }
  }
  return [...byPage.values()].sort((a, b) => a.page - b.page)
}

/** Validate/coerce a persisted history array. Never throws. */
export function sanitizeHistory(raw, maxMessages = DEFAULT_MAX_HISTORY) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (!entry || (entry.role !== 'user' && entry.role !== 'assistant')) continue
    const content = extractTextContent(entry.content)
    if (!content.trim()) continue
    const clean = { role: entry.role, content }
    const citations = mergeCitations(entry.citations)
    if (citations.length > 0) clean.citations = citations
    if (Number.isFinite(Number(entry.ts))) clean.ts = Number(entry.ts)
    out.push(clean)
  }
  // Note: slice(-0) returns the whole array, so handle the zero case.
  const limit = Math.max(0, Math.trunc(maxMessages))
  if (limit === 0) return []
  const capped = out.slice(-limit)
  while (capped.length > 0 && capped[0].role === 'assistant') capped.shift()
  return capped
}

// ---------------------------------------------------------------------------
// Storage shim: real localStorage when usable, in-memory otherwise (Node
// tests, private mode, disabled storage). Every access is guarded.
// ---------------------------------------------------------------------------

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) },
  }
}

function resolveStorage(explicit) {
  if (explicit && typeof explicit.getItem === 'function') return explicit
  try {
    const ls = globalThis.localStorage
    if (ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      const probe = `${HISTORY_STORAGE_PREFIX}__probe__`
      ls.setItem(probe, '1')
      ls.removeItem(probe)
      return ls
    }
  } catch { /* fall through to the in-memory shim */ }
  return createMemoryStorage()
}

const PROVIDER_METHODS = ['getAiContext', 'getPageText', 'searchText']

function pickProvider(first, second) {
  const looksLikeProvider = obj =>
    obj && typeof obj === 'object' && PROVIDER_METHODS.some(m => typeof obj[m] === 'function')
  if (looksLikeProvider(first)) return first
  if (looksLikeProvider(second)) return second
  for (const source of [second, first]) {
    if (!source || typeof source !== 'object') continue
    for (const key of ['contextProvider', 'provider', 'context']) {
      if (looksLikeProvider(source[key])) return source[key]
    }
  }
  return null
}

const isAbortError = err =>
  err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 20

// ---------------------------------------------------------------------------
// BookAgent
// ---------------------------------------------------------------------------

export class BookAgent {
  endpoint
  model
  maxHistory
  maxRounds

  #provider
  #storage
  #fetchImpl
  #temperature
  #apiKey
  #headers
  #explicitSessionId
  #sessionId
  #bookId = null
  #loadedForKey = null
  #suppressNextLoad = false
  #history = []
  #controller = null
  #inFlight = false

  /**
   * Accepts either:
   *   new BookAgent(contextProvider, {bookId, endpoint, model, ...})
   *   new BookAgent({contextProvider, bookId, endpoint, model, ...})
   * Options: endpoint (required), apiKey/headers for the endpoint, model
   * (required by most compatible endpoints), bookId, sessionId, fetchImpl,
   * storage, maxHistory (40), maxRounds (5), temperature (0.2).
   */
  constructor(providerOrOptions, maybeOptions = {}) {
    const options = (maybeOptions && typeof maybeOptions === 'object' && Object.keys(maybeOptions).length > 0)
      ? { ...(providerOrOptions && typeof providerOrOptions === 'object' ? providerOrOptions : {}), ...maybeOptions }
      : (providerOrOptions && typeof providerOrOptions === 'object' ? providerOrOptions : {})

    this.#provider = pickProvider(providerOrOptions, maybeOptions)
    this.endpoint = options.endpoint || DEFAULT_ENDPOINT
    this.model = options.model ? String(options.model).trim() : DEFAULT_MODEL
    this.maxHistory = Number.isFinite(Number(options.maxHistory))
      ? Math.max(0, Math.trunc(Number(options.maxHistory)))
      : DEFAULT_MAX_HISTORY
    this.maxRounds = Number.isFinite(Number(options.maxRounds))
      ? Math.max(0, Math.trunc(Number(options.maxRounds)))
      : DEFAULT_MAX_TOOL_ROUNDS
    this.#temperature = Number.isFinite(Number(options.temperature))
      ? Number(options.temperature)
      : 0.2
    this.#apiKey = options.apiKey ? String(options.apiKey) : ''
    this.#headers = options.headers && typeof options.headers === 'object'
      ? { ...options.headers }
      : {}
    this.#fetchImpl = options.fetchImpl || options.fetch ||
      (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
    this.#storage = resolveStorage(options.storage)
    this.#explicitSessionId = options.sessionId ? String(options.sessionId) : null
    this.#sessionId = this.#explicitSessionId || createSessionId()
    if (options.bookId != null && options.bookId !== '') {
      this.#bookId = String(options.bookId)
      this.#loadPersisted()
    }
  }

  /** Stable session id for this chat (sent as X-Session-Id). */
  get sessionId() { return this.#sessionId }

  /** Book id scoping persisted history, once resolved (else null). */
  get bookId() { return this.#bookId }

  /** Copy of persisted/display history: [{role, content, citations?, ts?}]. */
  get history() { return this.getHistory() }

  getHistory() {
    return JSON.parse(JSON.stringify(this.#history))
  }

  /**
   * Switch to another book: loads that book's persisted chat (and its
   * stable session id) from localStorage, discarding the in-memory view
   * of the previous book (already persisted on every turn).
   */
  setBookId(bookId) {
    this.#bookId = bookId == null || bookId === '' ? null : String(bookId)
    this.#loadedForKey = null
    this.#suppressNextLoad = false
    this.#history = []
    if (!this.#explicitSessionId) this.#sessionId = createSessionId()
    if (this.#bookId != null) this.#loadPersisted()
    return this
  }

  /**
   * Clear this book's chat: empties history, removes the persisted copy,
   * and starts a fresh session id (unless one was pinned via options).
   */
  clearHistory() {
    this.#history = []
    if (!this.#explicitSessionId) this.#sessionId = createSessionId()
    const key = this.#currentStorageKeySync()
    if (key != null) {
      this.#loadedForKey = key
      try { this.#storage.removeItem(key) } catch { /* storage unavailable */ }
      this.#persist()
    } else {
      this.#loadedForKey = null
      this.#suppressNextLoad = true
    }
  }

  /** Alias for clearHistory(). */
  clear() { this.clearHistory() }

  /** Abort the in-flight ask(), if any. Its promise rejects 'aborted'. */
  abort() {
    if (this.#controller) this.#controller.abort()
  }

  /**
   * Ask a question about the current book.
   *
   * callbacks: {onToken(delta) -- fires for every round, including any
   *             pre-tool preamble text before a tool call; the resolved
   *             text is only the final round's content,
   *             onTool({toolCallId,name,args,result,citations}),
   *             onCitations(citations), onDone({text,content,citations}),
   *             onError(err)}
   * options:   {signal} to link an external AbortSignal.
   * Resolves {text, content, citations}; rejects BookAgentError.
   * Callback exceptions are swallowed so UI bugs cannot kill a stream.
   */
  async ask(question, callbacks = {}, options = {}) {
    const cb = { ...callbacks, ...pickCallbacks(options) }
    const text = question == null ? '' : String(question).trim()

    if (this.#inFlight) {
      const err = new BookAgentError(
        'A question is already in progress. Wait for it to finish or call abort() first.',
        'busy',
      )
      this.#emit(cb.onError, err)
      throw err
    }
    if (!text) {
      const err = new BookAgentError('ask() requires a non-empty question.', 'empty-question')
      this.#emit(cb.onError, err)
      throw err
    }
    if (typeof this.#fetchImpl !== 'function') {
      const err = new BookAgentError(
        'No fetch implementation available in this environment.',
        'proxy-unavailable',
      )
      this.#emit(cb.onError, err)
      throw err
    }
    if (!this.model) {
      const err = new BookAgentError(
        'No model is configured for this endpoint.',
        'model-missing',
      )
      this.#emit(cb.onError, err)
      throw err
    }

    this.#inFlight = true
    const controller = new AbortController()
    this.#controller = controller
    const externalSignal = options?.signal || null
    const onExternalAbort = () => controller.abort()
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort()
      else if (typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    try {
      if (controller.signal.aborted) throw abortError()

      const ctx = await this.#requireContext(controller.signal)
      if (controller.signal.aborted) throw abortError()
      this.#resolveBookId(ctx)
      this.#loadPersisted()

      const apiMessages = [
        { role: 'system', content: buildSystemPrompt(ctx) },
        ...this.#history.map(m => ({ role: m.role, content: m.content })),
        { role: 'user', content: text },
      ]

      let toolCitations = []
      let finalContent = ''
      let lastEmittedCitations = ''

      for (let round = 0; round <= this.maxRounds; round++) {
        const forceFinal = round === this.maxRounds
        // The final round is sent with tools disabled. Add an explicit
        // wrap-up instruction so the model answers instead of emitting its
        // native tool syntax as text.
        const roundMessages = forceFinal
          ? [...apiMessages, { role: 'system', content: FINAL_ROUND_INSTRUCTION }]
          : apiMessages
        const state = await this.#streamRound(roundMessages, controller.signal, {
          useTools: !forceFinal,
          onToken: delta => this.#emit(cb.onToken, delta),
        })
        finalContent = state.content
        const toolCalls = state.toolCalls.filter(c => c?.function?.name)

        if (toolCalls.length === 0 || forceFinal) break

        // Give every call a unique id, including providers that omit ids
        // and return several calls with the same function name.
        const resolvedCalls = toolCalls.map((call, index) => ({
          call,
          id: call.id || `call_${round}_${index}_${call.function.name}`,
        }))
        apiMessages.push({
          role: 'assistant',
          content: finalContent || null,
          tool_calls: resolvedCalls.map(({ call, id }) => ({
            id,
            type: 'function',
            function: { name: call.function.name, arguments: call.function.arguments || '{}' },
          })),
        })

        for (const { call, id } of resolvedCalls) {
          if (controller.signal.aborted) throw abortError()
          const args = parseToolArguments(call.function.arguments)
          const { result, citations } = await executeToolCall(
            call,
            this.#provider,
            null,
            { signal: controller.signal },
          )
          if (controller.signal.aborted) throw abortError()
          if (citations.length > 0) toolCitations = mergeCitations(toolCitations, citations)
          apiMessages.push({
            role: 'tool',
            tool_call_id: id,
            content: JSON.stringify(result),
          })
          this.#emit(cb.onTool, {
            toolCallId: id,
            name: call.function.name,
            args,
            result,
            citations,
          })
          if (toolCitations.length > 0) {
            lastEmittedCitations = JSON.stringify(toolCitations)
            this.#emit(cb.onCitations, [...toolCitations])
          }
        }
      }

      if (!finalContent.trim()) {
        throw new BookAgentError(
          'The AI returned an empty answer. Try rephrasing the question.',
          'empty-response',
        )
      }

      // Citations from the final text count only when the page is known
      // (tool hit, current page, or TOC) -- never legitimize invented pages.
      const knownPages = new Set([
        ...toolCitations.map(c => c.page),
        ...(Number.isFinite(Number(ctx?.currentPage)) ? [Math.trunc(Number(ctx.currentPage))] : []),
        ...(Array.isArray(ctx?.toc) ? ctx.toc.map(e => Number(e?.page ?? e?.pageNumber)) : []),
      ])
      const textCitations = extractCitationsFromText(finalContent)
        .filter(c => knownPages.has(c.page))
      // Cite what the answer actually points at. Tool hits are a fallback
      // for answers that omitted page markers; otherwise a 10-hit search
      // would attach 10 citations the answer never used.
      let citations
      if (textCitations.length > 0) {
        const excerpts = new Map(
          toolCitations.filter(c => c.excerpt).map(c => [c.page, c.excerpt]),
        )
        citations = textCitations.map(cite => {
          const excerpt = excerpts.get(cite.page)
          return excerpt ? { page: cite.page, excerpt } : cite
        })
      } else {
        citations = toolCitations
      }

      const ts = Date.now()
      this.#history = sanitizeHistory([
        ...this.#history,
        { role: 'user', content: text, ts },
        { role: 'assistant', content: finalContent, citations, ts },
      ], this.maxHistory)
      this.#persist()

      if (citations.length > 0 && JSON.stringify(citations) !== lastEmittedCitations) {
        this.#emit(cb.onCitations, [...citations])
      }
      const donePayload = { text: finalContent, content: finalContent, citations }
      this.#emit(cb.onDone, donePayload)
      return donePayload
    } catch (err) {
      const normalized = this.#normalizeError(err, controller.signal)
      this.#emit(cb.onError, normalized)
      throw normalized
    } finally {
      this.#inFlight = false
      if (this.#controller === controller) this.#controller = null
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
  }

  // -- internals ------------------------------------------------------------

  #emit(callback, ...args) {
    if (typeof callback !== 'function') return
    try { callback(...args) } catch { /* UI callback bugs must not kill the stream */ }
  }

  #normalizeError(err, signal) {
    if (err instanceof BookAgentError) return err
    if (isAbortError(err) || signal?.aborted) return abortError()
    return new BookAgentError(
      err?.message || 'Unexpected error while contacting the AI proxy.',
      'invalid-response',
      { cause: err },
    )
  }

  async #requireContext(signal) {
    if (signal?.aborted) throw abortError()
    if (!this.#provider) {
      throw new BookAgentError(
        'No context provider was injected. Pass {getAiContext, getPageText, searchText} to the BookAgent constructor.',
        'missing-context',
      )
    }
    if (typeof this.#provider.getAiContext !== 'function') {
      throw new BookAgentError(
        'The context provider does not implement getAiContext().',
        'missing-context',
      )
    }
    let ctx
    try {
      ctx = await this.#provider.getAiContext()
    } catch (err) {
      throw new BookAgentError(
        `Could not read the current book context: ${err?.message || String(err)}`,
        'missing-context',
        { cause: err },
      )
    }
    if (!ctx || typeof ctx !== 'object') {
      throw new BookAgentError(
        'getAiContext() returned no book context. Open a book before asking questions.',
        'missing-context',
      )
    }
    return ctx
  }

  #resolveBookId(ctx) {
    if (this.#bookId != null && this.#bookId !== '') return this.#bookId
    const fromCtx = ctx?.bookId ?? ctx?.id
    if (fromCtx != null && fromCtx !== '') {
      this.#bookId = String(fromCtx)
      return this.#bookId
    }
    const label = [ctx?.title, ctx?.author].filter(Boolean).join(' ')
    this.#bookId = label ? label : null
    return this.#bookId
  }

  #currentStorageKeySync() {
    if (this.#bookId != null && this.#bookId !== '') return storageKeyFor(this.#bookId)
    try {
      const ctx = typeof this.#provider?.getAiContext === 'function'
        ? this.#provider.getAiContext()
        : null
      if (ctx && typeof ctx === 'object' && !(ctx instanceof Promise)) {
        const id = ctx.bookId ?? ctx.id
        if (id != null && id !== '') return storageKeyFor(id)
        const label = [ctx.title, ctx.author].filter(Boolean).join(' ')
        if (label) return storageKeyFor(label)
      }
    } catch { /* ignore: key unresolved */ }
    return null
  }

  #loadPersisted() {
    const key = this.#currentStorageKeySync()
    if (key == null) return
    if (this.#loadedForKey === key) return
    this.#loadedForKey = key
    if (this.#suppressNextLoad) {
      this.#suppressNextLoad = false
      this.#history = []
      this.#persist()
      return
    }
    let raw = null
    try { raw = this.#storage.getItem(key) } catch { raw = null }
    this.#history = []
    if (!raw) return
    try {
      const parsed = JSON.parse(raw)
      const messages = Array.isArray(parsed) ? parsed : parsed?.messages
      if (!this.#explicitSessionId && parsed && typeof parsed.sessionId === 'string' && parsed.sessionId) {
        this.#sessionId = parsed.sessionId
      }
      this.#history = sanitizeHistory(messages, this.maxHistory)
    } catch {
      this.#history = [] // corrupt persisted chat: start fresh, never crash
    }
  }

  #persist() {
    // Resolve through the provider when no explicit book id was supplied,
    // so clearing/asking never writes a phantom 'default' chat.
    const key = this.#currentStorageKeySync()
    if (key == null) return
    try {
      this.#storage.setItem(key, JSON.stringify({
        v: 1,
        sessionId: this.#sessionId,
        messages: this.#history,
      }))
    } catch { /* quota / private mode: chat just stays in memory */ }
  }

  async #streamRound(apiMessages, signal, { useTools, onToken }) {
    if (signal?.aborted) throw abortError()
    const body = {
      model: this.model,
      messages: apiMessages,
      stream: true,
      temperature: this.#temperature,
    }
    if (useTools) {
      body.tools = TOOL_SCHEMAS
      body.tool_choice = 'auto'
    } else {
      body.tool_choice = 'none'
    }

    if (!this.endpoint) {
      throw new BookAgentError(
        'No AI endpoint is configured. Add an OpenAI-compatible endpoint in AI settings.',
        'proxy-unavailable',
      )
    }
    const headers = {
      'Content-Type': 'application/json',
      'X-Session-Id': this.#sessionId,
      ...this.#headers,
    }
    if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`
    let response
    try {
      response = await this.#fetchImpl(this.endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw abortError()
      throw new BookAgentError(
        `Could not reach the AI endpoint at ${this.endpoint}. ` +
        'Check the URL, the API token, and the endpoint CORS policy. ' +
        `Underlying error: ${err?.message || String(err)}`,
        'proxy-unavailable',
        { cause: err },
      )
    }

    if (!response || typeof response !== 'object') {
      throw new BookAgentError('The AI proxy returned an empty response.', 'invalid-response')
    }
    const ok = typeof response.ok === 'boolean'
      ? response.ok
      : !(typeof response.status === 'number' && response.status >= 400)
    if (!ok) {
      const detail = await readErrorDetail(response)
      throw new BookAgentError(
        `AI endpoint request failed (HTTP ${response.status ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
        'http-error',
        { status: response.status },
      )
    }

    const state = { content: '', toolCalls: [] }
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
    try {
      if (contentType.includes('application/json') && typeof response.text === 'function') {
        // Proxy ignored stream:true and returned a whole JSON message.
        applyChatCompletionChunk(state, JSON.parse(await response.text()), onToken)
      } else if (response.body && typeof response.body.getReader === 'function') {
        await readStreamedBody(response.body, signal, (events) => {
          for (const event of events) {
            if (event?.done) break
            applyChatCompletionChunk(state, event, onToken)
          }
        })
      } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null
        const parser = new SseParser()
        for await (const chunk of response.body) {
          if (signal?.aborted) throw abortError()
          const text = typeof chunk === 'string' ? chunk : decoder ? decoder.decode(chunk, { stream: true }) : ''
          for (const event of parser.push(text)) {
            if (event?.done) break
            applyChatCompletionChunk(state, event, onToken)
          }
        }
        for (const event of parser.flush()) {
          if (event?.done) break
          applyChatCompletionChunk(state, event, onToken)
        }
      } else if (typeof response.text === 'function') {
        const text = await response.text()
        if (contentType.includes('application/json') || text.trim().startsWith('{')) {
          applyChatCompletionChunk(state, JSON.parse(text), onToken)
        } else {
          for (const event of parseSseText(text)) {
            if (event?.done) break
            applyChatCompletionChunk(state, event, onToken)
          }
        }
      } else {
        throw new BookAgentError(
          'The AI proxy response has no readable body (streaming unsupported).',
          'invalid-response',
        )
      }
    } catch (err) {
      if (err instanceof BookAgentError) throw err
      if (isAbortError(err) || signal?.aborted) throw abortError()
      throw new BookAgentError(
        `Failed while reading the AI proxy response: ${err?.message || String(err)}`,
        'stream-error',
        { cause: err },
      )
    }
    return state
  }
}

function pickCallbacks(options) {
  const out = {}
  if (!options || typeof options !== 'object') return out
  for (const key of ['onToken', 'onTool', 'onCitations', 'onDone', 'onError']) {
    if (typeof options[key] === 'function') out[key] = options[key]
  }
  return out
}

function abortError() {
  return new BookAgentError('Request aborted.', 'aborted')
}

async function readErrorDetail(response) {
  try {
    if (typeof response.text !== 'function') return ''
    const text = await response.text()
    if (!text) return ''
    try {
      const parsed = JSON.parse(text)
      const message = parsed?.error?.message || parsed?.error || parsed?.message
      if (message) return String(message).slice(0, 300)
    } catch { /* plain-text error body */ }
    return text.replace(/\s+/g, ' ').trim().slice(0, 300)
  } catch {
    return ''
  }
}

async function readStreamedBody(body, signal, onEvents) {
  const reader = body.getReader()
  const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null
  const parser = new SseParser()
  try {
    for (;;) {
      if (signal?.aborted) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw abortError()
      }
      const { done, value } = await reader.read()
      if (done) break
      if (value == null) continue
      const text = typeof value === 'string'
        ? value
        : decoder ? decoder.decode(value, { stream: true }) : ''
      if (text) onEvents(parser.push(text))
    }
    if (decoder) {
      const tail = decoder.decode()
      if (tail) onEvents(parser.push(tail))
    }
    onEvents(parser.flush())
  } finally {
    try { reader.releaseLock?.() } catch { /* ignore */ }
  }
}
