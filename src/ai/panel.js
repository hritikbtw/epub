// Ask this book: Obsidian-Pi-style floating popups + a right-side AI dock.
//
// - Selecting text and choosing "Ask AI" opens a floating popup (never the
//   side panel) with the passage prefilled, not sent.
// - Many sessions can exist at once, grouped by book in the session picker.
//   Each session owns its transcript (BookAgent scoped by a synthetic book
//   id), title, geometry, and popup/dock state; see sessions.js.
// - A popup can attach to the AI dock (right-side tabs, one active chat) and
//   detach back to a popup. Appearance -> Panels -> "Overlay Ask this book"
//   switches the dock between overlay and reader-pushing docked modes; the
//   popup itself is always floating.
//
// The public surface is unchanged for reader.js: `sync(book, surface)`,
// `open()`, `openSelection(text)`, plus `setDockOverlay(bool)` for the
// Appearance toggle. Endpoint/token/model config is shared by every
// popup and dock tab through one settings dialog.

import { BookAgent } from './agent.js'
import { ensureMarkdown, renderMarkdown } from './markdown.js'
import { enhanceDiagrams, destroyDiagrams } from './diagrams.js'
import { StreamingMarkdown } from './stream-markdown.js'
import {
    SessionStore, syntheticBookId, sessionDisplayTitle, deriveSessionTitle,
    DEFAULT_SESSION_TITLE,
} from './sessions.js'

const SUGGESTIONS = [
    ['Summarize the page I am reading.', 'Summarize this page'],
    ['What is this book about? Give me the main argument and the chapters that support it.', 'What is this book about?'],
    ['Find the passages about the central topic and explain them with page references.', 'Find the main passages'],
]

const ENDPOINT_STORAGE_KEY = 'folio-ai:endpoint'
const DEFAULT_MODEL = ''
const POPUP_W = 440
const POPUP_H = 560
const AI_DOCK_WIDTH_KEY = 'folio-ai:dock-width'
const AI_DOCK_DEFAULT_W = 390
const AI_DOCK_MIN_W = 320
const AI_DOCK_MAX_W = 760

const ICONS = {
    sessions: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="0.5" fill="currentColor"/><circle cx="4" cy="12" r="0.5" fill="currentColor"/><circle cx="4" cy="18" r="0.5" fill="currentColor"/></svg>',
    new: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    attach: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"><rect width="18" height="18" x="3" y="4" rx="1"/><path d="M15 4v18"/></svg>',
    detach: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11l-8.5 8.5a2.12 2.12 0 0 1-3 0l-5-5a2.12 2.12 0 0 1 0-3L13 3"/><path d="m21 3-8.5 8.5"/></svg>',
    settings: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>',
    clear: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>',
    close: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    more: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>',
}

const COMMANDS = [
    { name: 'models', description: 'Choose the AI model' },
    { name: 'stop', description: 'Stop the current answer' },
    { name: 'new', description: 'Start a new session' },
    { name: 'sessions', description: 'Browse sessions by book' },
    { name: 'attach', description: 'Dock or pop out this chat' },
    { name: 'settings', description: 'Endpoint, token, and model' },
    { name: 'clear', description: 'Clear this conversation' },
    { name: 'rename', description: 'Rename this session', arg: 'title' },
    { name: 'close', description: 'Close this chat or hide the dock' },
    { name: 'help', description: 'Show available commands' },
]

const el = (tag, className, text) => {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text != null) node.textContent = text
    return node
}

const headerButton = (icon, title, ariaLabel, onClick) => {
    const btn = el('button', 'ai-head-btn')
    btn.type = 'button'
    btn.title = title
    btn.setAttribute('aria-label', ariaLabel || title)
    btn.innerHTML = icon
    btn.addEventListener('click', e => {
        e.stopPropagation()
        onClick()
    })
    return btn
}

const bookKeyOf = book => {
    if (!book) return null
    const key = book.id || book.title || null
    return key == null || key === '' ? null : String(key)
}

const formatWhen = ts => {
    const d = new Date(ts)
    if (Number.isNaN(d.getTime())) return ''
    const today = new Date()
    const sameDay = d.toDateString() === today.toDateString()
    return sameDay
        ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}

// ---------------------------------------------------------------------------
// One chat (one session): header, messages, status, border-top/bottom editor.
// The same DOM node lives either in the popup layer or in the dock host;
// attach/detach moves it, preserving any in-flight stream.
// ---------------------------------------------------------------------------

class AIChatView {
    #manager
    agent = null
    agentConfigKey = ''
    stream = null
    busy = false
    pendingSelection = ''
    #lastPrefill = ''
    #draftTimer = null
    #preExpandGeometry = null
    #commandMatches = []
    #commandIndex = 0
    #choiceItems = []
    #choiceSource = []
    #choiceIndex = 0
    #choiceAction = null
    #choiceEmpty = ''
    #choiceTitle = ''
    #choiceFilterable = true
    choiceToken = 0

    constructor(manager, sessionId) {
        this.#manager = manager
        this.id = sessionId

        const root = el('section', 'ai-chat ai-chat-popup')
        root.dataset.sessionId = sessionId
        root.setAttribute('aria-label', 'Ask this book chat')

        const head = el('header', 'ai-head')
        const headText = el('div', 'ai-head-text')
        this.titleEl = el('div', 'ai-chat-title')
        this.subtitleEl = el('div', 'ai-subtitle')
        headText.append(this.titleEl, this.subtitleEl)

        const actions = el('div', 'ai-head-actions')
        this.modeBtn = headerButton(ICONS.attach, 'Attach to AI dock', 'Attach this chat to the AI dock', () => manager.toggleDockMode(this))
        this.moreBtn = headerButton(ICONS.more, 'Chat actions', 'Chat actions', () => manager.openChatMenu(this, this.moreBtn))
        actions.append(
            this.modeBtn,
            this.moreBtn,
            headerButton(ICONS.close, 'Close', 'Close this chat', () => manager.closeView(this)),
        )
        head.append(headText, actions)
        this.headEl = head

        this.messages = el('div', 'ai-messages')
        this.messages.setAttribute('aria-live', 'polite')
        this.statusEl = el('div', 'ai-status')
        this.statusEl.hidden = true

        this.form = el('form', 'ai-form')
        const editor = el('div', 'ai-editor')
        this.choiceMenu = el('div', 'ai-command-menu ai-choice-menu')
        this.choiceMenu.hidden = true
        this.choiceMenu.setAttribute('role', 'listbox')
        this.commandMenu = el('div', 'ai-command-menu')
        this.commandMenu.hidden = true
        this.input = el('textarea', 'ai-input')
        this.input.name = 'ai-question'
        this.input.rows = 2
        this.input.placeholder = 'Ask about this book…  / commands'
        this.input.setAttribute('aria-label', 'Ask about this book')
        this.input.setAttribute('enterkeyhint', 'send')
        editor.append(this.choiceMenu, this.commandMenu, this.input)
        const formRow = el('div', 'ai-form-row')
        const hint = el('span', 'ai-hint', 'Enter to ask · / commands · Shift+Enter for a new line')
        this.hintEl = hint
        this.sendBtn = el('button', 'btn btn-primary btn-sm', 'Ask')
        this.sendBtn.type = 'submit'
        formRow.append(hint, this.sendBtn)
        this.form.append(editor, formRow)

        // Resize handles (popup only; hidden while docked via CSS).
        const handles = {}
        for (const edge of ['br', 'tl', 'tr', 'bl']) {
            const handle = el('div', `ai-resize ai-resize-${edge}`)
            handle.title = 'Resize'
            handles[edge] = handle
        }

        root.append(head, this.messages, this.statusEl, this.form,
            handles.br, handles.tl, handles.tr, handles.bl)
        this.root = root
        this.handles = handles

        this.form.addEventListener('submit', e => {
            e.preventDefault()
            this.submit()
        })
        this.input.addEventListener('keydown', e => {
            const choiceVisible = this.choiceMenu && !this.choiceMenu.hidden
            if (choiceVisible) {
                if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    this.dismissChoiceMenu()
                    return
                }
                if (this.#choiceItems.length > 0
                    && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                    e.preventDefault()
                    this.#moveChoice(e.key === 'ArrowDown' ? 1 : -1)
                    return
                }
                if (this.#choiceItems.length > 0
                    && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                    e.preventDefault()
                    this.#pickChoice(this.#choiceIndex)
                    return
                }
                if (e.key === 'Enter') {
                    e.preventDefault()
                    return
                }
            }
            const menuOpen = this.commandMenu && !this.commandMenu.hidden
                && this.#commandMatches.length > 0
            if (menuOpen) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    this.#moveCommand(e.key === 'ArrowDown' ? 1 : -1)
                    return
                }
                if (e.key === 'Tab') {
                    e.preventDefault()
                    this.#acceptCommand(this.#commandIndex)
                    return
                }
                if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    this.hideCommandMenu()
                    return
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    this.#acceptCommand(this.#commandIndex)
                    return
                }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                this.submit()
            }
        })
        this.input.addEventListener('input', () => {
            const filtering = this.choiceMenu && !this.choiceMenu.hidden
            if (filtering) {
                this.#clearDraftTimer()
                this.#resizeInput()
                this.#filterChoiceMenu()
                return
            }
            this.#resizeInput()
            this.#updateCommandMenu()
            clearTimeout(this.#draftTimer)
            const value = this.input.value
            this.#draftTimer = setTimeout(() => {
                this.#draftTimer = null
                manager.saveDraft(this.id, value)
            }, 300)
        })
        this.input.addEventListener('blur', () => {
            setTimeout(() => {
                if (this.root?.ownerDocument.activeElement !== this.input) {
                    this.commandMenu.hidden = true
                    if (this.choiceMenu && !this.choiceMenu.hidden) this.dismissChoiceMenu()
                }
            }, 120)
        })
        this.messages.addEventListener('click', e => {
            const suggestion = e.target.closest?.('[data-ai-suggestion]')
            if (suggestion) {
                this.input.value = suggestion.dataset.aiSuggestion || ''
                this.input.focus()
                this.submit()
                return
            }
            const cite = e.target.closest?.('.ai-cite')
            if (cite) {
                const page = parseInt(cite.dataset.page, 10)
                if (Number.isFinite(page)) manager.handleCitation(this, page)
            }
        })
        root.addEventListener('pointerdown', () => manager.bringToFront(this), true)
        root.addEventListener('click', e => {
            if (e.target.closest('button, textarea, input, select, a, .ai-cite, .ai-suggestion')) return
            if (window.getSelection?.().toString()) return
            this.input.focus()
        })

        this.#bindDrag()
        this.#bindResize(handles.br, { right: true, bottom: true })
        this.#bindResize(handles.tl, { left: true, top: true })
        this.#bindResize(handles.tr, { right: true, top: true })
        this.#bindResize(handles.bl, { left: true, bottom: true })
        this.refreshHeader()
    }

    get session() { return this.#manager.getSession(this.id) }
    get isPopupVisible() {
        return !!this.root.isConnected && !this.root.hidden && this.root.classList.contains('ai-chat-popup')
    }

    setDocked(docked) {
        this.root.classList.toggle('ai-chat-popup', !docked)
        this.root.classList.toggle('ai-chat-docked', docked)
        this.refreshHeader()
    }

    refreshHeader() {
        const session = this.session
        if (!session) return
        this.titleEl.textContent = sessionDisplayTitle(session)
        this.subtitleEl.textContent = session.bookAuthor
            ? `${session.bookTitle} · ${session.bookAuthor}`
            : session.bookTitle
        this.titleEl.title = this.titleEl.textContent
        const docked = this.root.classList.contains('ai-chat-docked')
        this.modeBtn.innerHTML = docked ? ICONS.detach : ICONS.attach
        this.modeBtn.title = docked ? 'Pop out to a floating popup' : 'Attach to AI dock'
        this.modeBtn.setAttribute('aria-label', this.modeBtn.title)
    }

    focusInput() {
        if (this.root.hidden || !this.root.isConnected) return
        // An aborted stream resolves asynchronously; do not steal focus back
        // from the shared settings dialog or the session picker.
        if (!document.getElementById('ai-settings-modal')?.hidden) return
        if (!document.getElementById('ai-session-picker')?.hidden) return
        const wasFocused = document.activeElement === this.input
        this.input.focus()
        if (!wasFocused) {
            // Land at the end of a restored draft / passage prefill, like the
            // Ask Pi panel, instead of at the start of the quoted text.
            const end = this.input.value.length
            this.input.setSelectionRange(end, end)
        }
    }

    syncEditorSize() { this.#resizeInput() }

    resetAgent() {
        this.agent = null
        this.agentConfigKey = ''
    }

    abort() { this.agent?.abort() }

    hasHistory() {
        return !!this.#manager.agentFor(this)?.getHistory?.().length
    }

    queueSelection(text) {
        this.pendingSelection = String(text || '').trim()
        this.applyPendingSelection()
    }

    #clearDraftTimer() {
        if (!this.#draftTimer) return
        clearTimeout(this.#draftTimer)
        this.#draftTimer = null
    }

    /** Clear a draft that is being replaced programmatically (selection). */
    resetDraftInput() {
        this.#clearDraftTimer()
        this.input.value = ''
        this.#lastPrefill = ''
        this.#resizeInput()
    }

    // Grow the editor with wrapped text (selection prefills are multi-line)
    // up to the CSS max-height, then scroll internally like Ask Pi.
    #resizeInput() {
        if (!this.input || !this.input.isConnected) return
        this.input.style.height = 'auto'
        const max = 150
        const next = Math.min(max, Math.max(44, this.input.scrollHeight))
        this.input.style.height = `${next}px`
        this.input.style.overflowY = this.input.scrollHeight > max ? 'auto' : 'hidden'
    }

    applyPendingSelection() {
        if (!this.pendingSelection || !this.#manager.hasConfig() || !this.input) return
        this.#clearDraftTimer()
        const passage = this.pendingSelection
        this.pendingSelection = ''
        const prefill = `Explain this passage in context:\n\n“${passage}”`
        const current = this.input.value.trim()
        if (!current || current === this.#lastPrefill) {
            this.input.value = prefill
        } else {
            this.input.value = `${this.input.value.trimEnd()}\n\n${prefill}`
        }
        this.#lastPrefill = prefill
        this.#manager.saveDraft(this.id, this.input.value)
        this.#resizeInput()
        const end = this.input.value.length
        this.input.setSelectionRange(end, end)
        this.focusInput()
    }

    clear() {
        this.#manager.clearConversation(this)
        this.#manager.touchSession(this.id, { title: DEFAULT_SESSION_TITLE })
        this.hideCommandMenu()
        this.renderHistory()
        this.refreshHeader()
        this.focusInput()
    }

    renderHistory() {
        if (this.busy) return // never detach an in-flight assistant bubble
        this.stream?.destroy()
        this.stream = null
        const history = this.agent?.getHistory?.()
            || this.#manager.peekHistory(this)
        destroyDiagrams(this.messages)
        this.messages.replaceChildren()
        if (!history?.length) {
            this.#renderEmpty()
            return
        }
        for (const message of history) {
            if (message.role !== 'user' && message.role !== 'assistant') continue
            this.#appendMessage(message.role, message.content, message.citations)
        }
        this.#scrollBottom()
    }

    // Load history for display without forcing agent creation when there is
    // no config yet: peekHistory() builds a throwaway agent only when a
    // config exists; otherwise the transcript is simply not shown.
    #renderEmpty() {
        const empty = el('div', 'ai-empty')
        const title = el('p', 'ai-empty-title', 'Questions about this book')
        const unit = this.#manager.citationUnit()
        const unitPlural = unit === 'section' ? 'sections' : 'pages'
        const copy = el('p', 'ai-empty-copy',
            `Ask about a passage, a chapter, or the book as a whole. Answers can search the book and cite its ${unitPlural}.`)
        const suggestions = el('div', 'ai-suggestions')
        SUGGESTIONS.forEach(([prompt, label], index) => {
            const text = index === 0
                ? `Summarize this ${unit}.`
                : prompt
            const shown = index === 0
                ? `Summarize this ${unit}`
                : label
            const button = el('button', 'ai-suggestion', shown)
            button.type = 'button'
            button.dataset.aiSuggestion = text
            suggestions.append(button)
        })
        empty.append(title, copy, suggestions)
        this.messages.append(empty)
    }

    #appendMessage(role, text, citations = []) {
        const wrap = el('div', `ai-msg ai-msg-${role}`)
        const label = el('div', 'ai-msg-label', role === 'user' ? 'You' : 'Book')
        const bubble = el('div', 'ai-bubble')
        if (role === 'assistant' && text) {
            bubble.innerHTML = renderMarkdown(text)
            bubble.classList.add('is-markdown')
            void enhanceDiagrams(bubble)
        } else {
            bubble.textContent = text || ''
        }
        wrap.append(label, bubble)
        let cites = null
        if (citations?.length) {
            cites = el('div', 'ai-cites')
            this.#fillCitations(cites, citations)
            wrap.append(cites)
        }
        this.messages.append(wrap)
        this.#scrollBottom()
        return { wrap, bubble, cites }
    }

    #fillCitations(container, citations) {
        const pages = []
        const seen = new Set()
        for (const cite of citations || []) {
            const page = Number(cite?.page)
            if (!Number.isFinite(page) || page < 1 || seen.has(page)) continue
            seen.add(page)
            pages.push({ page, excerpt: cite?.excerpt })
        }
        if (!pages.length) return
        const unit = this.#manager.citationUnit()
        const short = unit === 'section' ? '§' : 'p.'
        const plural = unit === 'section' ? 'sections' : 'pages'
        const makeChip = cite => {
            const button = el('button', 'ai-cite', `${short} ${cite.page}`)
            button.type = 'button'
            button.dataset.page = String(cite.page)
            if (cite.excerpt) button.title = String(cite.excerpt).slice(0, 240)
            return button
        }
        if (pages.length <= 6) {
            for (const cite of pages) container.append(makeChip(cite))
            return
        }
        const toggle = el('button', 'ai-cites-toggle', `Sources · ${pages.length} ${plural}`)
        toggle.type = 'button'
        toggle.setAttribute('aria-expanded', 'false')
        const list = el('div', 'ai-cites-list')
        list.hidden = true
        for (const cite of pages) list.append(makeChip(cite))
        toggle.addEventListener('click', e => {
            e.preventDefault()
            e.stopPropagation()
            const open = list.hidden
            list.hidden = !open
            toggle.setAttribute('aria-expanded', String(open))
            toggle.textContent = open ? 'Hide sources' : `Sources · ${pages.length} ${plural}`
        })
        container.append(toggle, list)
    }

    #setBusy(busy) {
        this.busy = busy
        this.input.readOnly = false
        this.input.setAttribute('aria-busy', String(busy))
        this.sendBtn.textContent = busy ? 'Stop' : 'Ask'
        this.sendBtn.classList.toggle('btn-danger-ghost', busy)
        this.sendBtn.classList.toggle('btn-primary', !busy)
        if (!busy) this.focusInput()
    }

    #status(text) {
        this.statusEl.textContent = text || ''
        this.statusEl.hidden = !text
    }

    #updateCommandMenu() {
        if (!this.commandMenu) return
        const value = this.input.value
        if (!value.startsWith('/') || value.includes('\n') || value.includes(' ')) {
            this.#commandMatches = []
            this.commandMenu.hidden = true
            this.commandMenu.replaceChildren()
            return
        }
        const query = value.slice(1).toLowerCase()
        const matches = COMMANDS.filter(command => command.name.startsWith(query))
        this.#commandMatches = matches
        this.#commandIndex = 0
        this.commandMenu.replaceChildren()
        if (!matches.length) {
            this.commandMenu.hidden = true
            return
        }
        matches.forEach((command, index) => {
            const button = el('button', 'ai-command-item')
            button.type = 'button'
            button.setAttribute('role', 'option')
            button.setAttribute('aria-selected', String(index === this.#commandIndex))
            button.classList.toggle('is-active', index === this.#commandIndex)
            const name = el('span', 'ai-command-name', `/${command.name}`)
            const description = el('span', 'ai-command-description', command.description)
            button.append(name, description)
            button.addEventListener('mousedown', e => e.preventDefault())
            button.addEventListener('click', e => {
                e.preventDefault()
                e.stopPropagation()
                this.#acceptCommand(index)
            })
            this.commandMenu.append(button)
        })
        this.commandMenu.hidden = false
    }

    #moveCommand(delta) {
        const count = this.#commandMatches.length
        if (!count) return
        this.#commandIndex = (this.#commandIndex + delta + count) % count
        this.commandMenu.querySelectorAll('.ai-command-item').forEach((item, index) => {
            const active = index === this.#commandIndex
            item.classList.toggle('is-active', active)
            item.setAttribute('aria-selected', String(active))
            if (active) item.scrollIntoView({ block: 'nearest' })
        })
    }

    #acceptCommand(index) {
        const command = this.#commandMatches[index]
        if (!command) return false
        this.commandMenu.hidden = true
        if (command.arg) {
            this.input.value = `/${command.name} `
            this.#manager.saveDraft(this.id, this.input.value)
            this.#resizeInput()
            this.input.focus()
            return true
        }
        this.#manager.handleCommand(this, `/${command.name}`)
        this.input.value = ''
        this.#manager.saveDraft(this.id, '')
        this.#resizeInput()
        return true
    }

    showLocalMessage(text, isError = false) {
        this.messages.querySelector('.ai-empty')?.remove()
        const message = this.#appendMessage('assistant', text)
        if (isError) message.wrap.classList.add('ai-msg-error')
        this.#scrollBottom()
    }

    hideCommandMenu() {
        if (this.commandMenu) this.commandMenu.hidden = true
    }

    hideChoiceMenu() {
        this.choiceToken++
        if (!this.choiceMenu) return
        this.choiceMenu.hidden = true
        this.choiceMenu.replaceChildren()
        this.#choiceItems = []
        this.#choiceSource = []
        this.#choiceIndex = 0
        this.#choiceAction = null
        this.#choiceEmpty = ''
        this.#choiceTitle = ''
        this.input.placeholder = 'Ask about this book…  / commands'
        if (this.hintEl) this.hintEl.textContent = 'Enter to ask · / commands · Shift+Enter for a new line'
    }

    dismissChoiceMenu() {
        this.hideChoiceMenu()
        this.#resetChoiceInput()
    }

    showChoiceMenu({ title = '', items = [], selected = -1, empty = '', onPick = null, filterable = true } = {}) {
        if (!this.choiceMenu) return
        this.hideCommandMenu()
        this.#choiceAction = onPick
        this.#choiceSource = items.filter(item => item && !item.disabled)
        this.#choiceEmpty = empty
        this.#choiceTitle = title
        this.#choiceFilterable = !!filterable
        const chosen = selected >= 0 ? this.#choiceSource[selected] : null
        this.#choiceIndex = chosen ? this.#choiceSource.indexOf(chosen) : 0
        this.choiceMenu.hidden = false
        this.input.placeholder = filterable ? 'Filter models…' : 'Ask about this book…  / commands'
        this.#renderChoiceRows()
    }

    #renderChoiceRows() {
        if (!this.choiceMenu) return
        const query = this.#choiceFilterable ? this.input.value.trim().toLowerCase() : ''
        const terms = query.split(/\s+/).filter(Boolean)
        const items = terms.length
            ? this.#choiceSource.filter(item => {
                const haystack = [item.label, item.value, item.description]
                    .filter(Boolean).join(' ').toLowerCase()
                return terms.every(term => haystack.includes(term))
            })
            : this.#choiceSource
        this.#choiceItems = items
        if (query) this.#choiceIndex = 0
        this.#choiceIndex = Math.max(0, Math.min(this.#choiceItems.length - 1, this.#choiceIndex))
        this.choiceMenu.replaceChildren()
        if (this.#choiceTitle) this.choiceMenu.append(el('div', 'ai-choice-title', this.#choiceTitle))
        if (!items.length) {
            const message = this.#choiceSource.length && query
                ? 'No models match.'
                : this.#choiceEmpty
            if (message) this.choiceMenu.append(el('div', 'ai-choice-empty', message))
        } else {
            items.forEach((item, index) => {
                const button = el('button', 'ai-command-item ai-choice-item')
                button.type = 'button'
                button.setAttribute('role', 'option')
                const active = index === this.#choiceIndex
                button.setAttribute('aria-selected', String(active))
                button.classList.toggle('is-active', active)
                button.classList.toggle('is-selected', !!item.selected)
                const check = el('span', 'ai-choice-check', item.selected ? '✓' : '')
                const label = el('span', 'ai-choice-label', item.label || item.value)
                button.append(check, label)
                if (item.description) button.append(el('span', 'ai-choice-description', item.description))
                button.addEventListener('mousedown', e => e.preventDefault())
                button.addEventListener('click', e => {
                    e.preventDefault()
                    e.stopPropagation()
                    this.#pickChoice(index)
                })
                this.choiceMenu.append(button)
            })
        }
        if (this.hintEl) {
            this.hintEl.textContent = this.#choiceFilterable
                ? 'Type to filter · ↑↓ choose · Enter select · Esc close'
                : '↑↓ choose · Enter select · Esc close'
        }
        const active = this.choiceMenu.querySelector('.ai-choice-item.is-active')
        active?.scrollIntoView({ block: 'nearest' })
    }

    #filterChoiceMenu() {
        this.#choiceIndex = 0
        this.#renderChoiceRows()
    }

    #resetChoiceInput() {
        this.#clearDraftTimer()
        if (!this.input.value) return
        this.input.value = ''
        this.#manager.saveDraft(this.id, '')
        this.#resizeInput()
    }

    #moveChoice(delta) {
        const count = this.#choiceItems.length
        if (!count) return
        this.#choiceIndex = (this.#choiceIndex + delta + count) % count
        this.choiceMenu.querySelectorAll('.ai-choice-item').forEach((item, index) => {
            const active = index === this.#choiceIndex
            item.classList.toggle('is-active', active)
            item.setAttribute('aria-selected', String(active))
            if (active) item.scrollIntoView({ block: 'nearest' })
        })
    }

    #pickChoice(index) {
        const item = this.#choiceItems[index]
        if (!item) return
        const action = this.#choiceAction
        this.hideChoiceMenu()
        this.#resetChoiceInput()
        action?.(item)
        this.focusInput()
    }

    #scrollBottom() {
        this.messages.scrollTop = this.messages.scrollHeight
    }

    async submit() {
        const raw = this.input.value?.trim() || ''
        if (raw.startsWith('/')) {
            if (this.#manager.handleCommand(this, raw)) {
                this.input.value = ''
                this.#manager.saveDraft(this.id, '')
                this.#resizeInput()
                this.commandMenu.hidden = true
                return
            }
        }
        if (this.busy) {
            this.abort()
            return
        }
        const question = raw
        if (!question) return
        const agent = this.#manager.agentFor(this)
        if (!agent) {
            this.#manager.openSettings(this)
            return
        }
        await this.#manager.ensureMarkdown()
        this.#manager.noteQuestion(this.id, question)
        this.#clearDraftTimer()
        this.input.value = ''
        this.#lastPrefill = ''
        this.#resizeInput()
        this.#manager.saveDraft(this.id, '')
        this.messages.querySelector('.ai-empty')?.remove()
        this.#appendMessage('user', question)
        const assistant = this.#appendMessage('assistant', '')
        assistant.stream = new StreamingMarkdown(assistant.bubble, {
            onUpdate: () => this.#scrollBottom(),
        })
        this.stream = assistant.stream
        let citationsNow = []
        this.#setBusy(true)
        this.#status('Reading the book…')
        try {
            await agent.ask(question, {
                onToken: delta => {
                    const first = !assistant.stream.text
                    assistant.stream.push(delta)
                    if (first) this.#status('Answering…')
                },
                onTool: ({ name, args }) => {
                    if (name === 'search_book') this.#status(`Searching for “${String(args?.query || '').slice(0, 80)}”…`)
                    else if (name === 'read_page') this.#status(`Reading page ${args?.page ?? ''}…`)
                    else if (name === 'get_toc') this.#status('Reading the contents…')
                    else this.#status('Using the book text…')
                    assistant.stream.reset()
                },
                onCitations: citations => {
                    citationsNow = citations || []
                    if (!assistant.cites) {
                        assistant.cites = el('div', 'ai-cites')
                        assistant.wrap.append(assistant.cites)
                    }
                    assistant.cites.replaceChildren()
                    this.#fillCitations(assistant.cites, citationsNow)
                },
                onDone: ({ text, citations }) => {
                    assistant.stream.finish(text || assistant.stream.text)
                    assistant.bubble.classList.add('is-markdown')
                    void enhanceDiagrams(assistant.bubble)
                    if (citations?.length) {
                        if (!assistant.cites) {
                            assistant.cites = el('div', 'ai-cites')
                            assistant.wrap.append(assistant.cites)
                        }
                        assistant.cites.replaceChildren()
                        this.#fillCitations(assistant.cites, citations)
                    }
                    this.#status('')
                    this.#setBusy(false)
                    this.#scrollBottom()
                },
            })
            this.#manager.noteAnswered(this.id)
        } catch (err) {
            this.#status('')
            this.#setBusy(false)
            const partial = assistant.stream?.text || assistant.bubble.textContent
            if (partial) {
                const stopped = err?.code === 'aborted'
                assistant.stream.finish(`${partial}${stopped ? '\n\n[Stopped]' : ''}`)
                assistant.bubble.classList.add('is-markdown')
                void enhanceDiagrams(assistant.bubble)
            } else {
                assistant.stream?.destroy()
                assistant.wrap.remove()
            }
            if (err?.code === 'aborted') return
            const error = this.#appendMessage('assistant', this.#manager.errorText(err))
            error.wrap.classList.add('ai-msg-error')
            this.#scrollBottom()
        }
    }

    // -- geometry (popup only) ----------------------------------------------

    captureGeometry() {
        if (!this.isPopupVisible) return null
        const rect = this.root.getBoundingClientRect()
        if (rect.width < 100 || rect.height < 100) return null
        return {
            left: Math.round(rect.left), top: Math.round(rect.top),
            width: Math.round(rect.width), height: Math.round(rect.height),
        }
    }

    applyGeometry(geometry) {
        if (!geometry) return
        const margin = 8
        const maxW = Math.max(280, window.innerWidth - margin * 2)
        const maxH = Math.max(220, window.innerHeight - margin * 2)
        const width = Math.max(280, Math.min(Number(geometry.width) || POPUP_W, maxW))
        const height = Math.max(220, Math.min(Number(geometry.height) || POPUP_H, maxH))
        this.root.style.width = `${width}px`
        this.root.style.height = `${height}px`
        if (Number.isFinite(Number(geometry.left)) && Number.isFinite(Number(geometry.top))) {
            const left = Math.max(margin, Math.min(Number(geometry.left), window.innerWidth - width - margin))
            const top = Math.max(margin, Math.min(Number(geometry.top), window.innerHeight - height - margin))
            this.root.style.left = `${left}px`
            this.root.style.top = `${top}px`
            this.root.style.right = 'auto'
            this.root.style.bottom = 'auto'
        }
        this.#resizeInput()
    }

    #toggleExpanded() {
        if (!this.isPopupVisible) return
        if (this.#preExpandGeometry) {
            const restore = this.#preExpandGeometry
            this.#preExpandGeometry = null
            this.applyGeometry(restore)
        } else {
            this.#preExpandGeometry = this.captureGeometry()
            const width = Math.min(760, Math.max(POPUP_W, window.innerWidth - 48))
            const height = Math.min(780, Math.max(480, window.innerHeight - 64))
            this.applyGeometry({
                width, height,
                left: Math.max(12, Math.round((window.innerWidth - width) / 2)),
                top: Math.max(24, Math.round((window.innerHeight - height) / 2)),
            })
        }
        this.#manager.saveGeometry(this)
    }

    #isLivePopup() {
        return this.root.classList.contains('ai-chat-popup') && this.root.isConnected
    }

    #bindDrag() {
        const head = this.headEl
        head.addEventListener('dblclick', e => {
            if (!this.#isLivePopup() || e.target.closest('button, textarea, input, select, a')) return
            e.preventDefault()
            this.#toggleExpanded()
        })
        head.addEventListener('pointerdown', e => {
            if (e.button !== 0 || !this.#isLivePopup()) return
            if (e.target.closest('button, textarea, input, select, a')) return
            const rect = this.root.getBoundingClientRect()
            const startX = e.clientX
            const startY = e.clientY
            const startLeft = rect.left
            const startTop = rect.top
            const margin = 8
            e.preventDefault()
            this.#preExpandGeometry = null
            head.classList.add('is-dragging')
            const move = moveEvent => {
                const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin)
                const maxTop = Math.max(margin, window.innerHeight - 44)
                const left = Math.min(maxLeft, Math.max(margin, startLeft + moveEvent.clientX - startX))
                const top = Math.min(maxTop, Math.max(margin, startTop + moveEvent.clientY - startY))
                this.root.style.left = `${left}px`
                this.root.style.top = `${top}px`
                this.root.style.right = 'auto'
                this.root.style.bottom = 'auto'
            }
            const up = () => {
                head.classList.remove('is-dragging')
                document.removeEventListener('pointermove', move)
                document.removeEventListener('pointerup', up)
                document.removeEventListener('pointercancel', up)
                this.#manager.saveGeometry(this)
            }
            document.addEventListener('pointermove', move)
            document.addEventListener('pointerup', up)
            document.addEventListener('pointercancel', up)
        })
    }

    #bindResize(handle, edges) {
        handle.addEventListener('pointerdown', e => {
            if (e.button !== 0 || !this.#isLivePopup()) return
            const rect = this.root.getBoundingClientRect()
            const startLeft = rect.left
            const startTop = rect.top
            const startRight = rect.right
            const startBottom = rect.bottom
            const startX = e.clientX
            const startY = e.clientY
            const startWidth = rect.width
            const startHeight = rect.height
            const margin = 8
            const minW = 280
            const minH = 220
            e.preventDefault()
            e.stopPropagation()
            this.#preExpandGeometry = null
            this.root.style.left = `${Math.max(margin, startLeft)}px`
            this.root.style.top = `${Math.max(margin, startTop)}px`
            this.root.style.right = 'auto'
            this.root.style.bottom = 'auto'
            const move = moveEvent => {
                const dx = moveEvent.clientX - startX
                const dy = moveEvent.clientY - startY
                let left = startLeft
                let top = startTop
                let width = startWidth
                let height = startHeight
                if (edges.left) {
                    const right = Math.min(window.innerWidth - margin, startRight)
                    const maxLeft = Math.max(margin, right - minW)
                    left = Math.min(maxLeft, Math.max(margin, startLeft + dx))
                    width = right - left
                } else if (edges.right) {
                    width = Math.min(Math.max(minW, window.innerWidth - startLeft - margin), Math.max(minW, startWidth + dx))
                }
                if (edges.top) {
                    const bottom = Math.min(window.innerHeight - margin, startBottom)
                    const maxTop = Math.max(margin, bottom - minH)
                    top = Math.min(maxTop, Math.max(margin, startTop + dy))
                    height = bottom - top
                } else if (edges.bottom) {
                    height = Math.min(Math.max(minH, window.innerHeight - startTop - margin), Math.max(minH, startHeight + dy))
                }
                this.root.style.left = `${left}px`
                this.root.style.top = `${top}px`
                this.root.style.width = `${width}px`
                this.root.style.height = `${height}px`
            }
            const up = () => {
                document.removeEventListener('pointermove', move)
                document.removeEventListener('pointerup', up)
                document.removeEventListener('pointercancel', up)
                this.#manager.saveGeometry(this)
            }
            document.addEventListener('pointermove', move)
            document.addEventListener('pointerup', up)
            document.addEventListener('pointercancel', up)
        })
    }

    destroy() {
        this.#clearDraftTimer()
        this.abort()
        this.stream?.destroy()
        destroyDiagrams(this.messages)
        this.root.remove()
    }
}

// ---------------------------------------------------------------------------
// Manager: session store, popups, dock, picker, shared endpoint settings.
// ---------------------------------------------------------------------------

// AI styles live in ./ai.css (split out of styles.css so the library
// does not pay for them). Injected once, after styles.css/reader.css,
// when the panel is first constructed. On error the flag is cleared
// (and the dead link removed) so a later panel construction retries.
let aiCSSInjected = false
const ensureAICSS = () => {
    if (aiCSSInjected) return
    aiCSSInjected = true
    if (document.querySelector('link[data-folio-ai-css]')) return
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = new URL('./ai.css', import.meta.url).href
    link.dataset.folioAiCss = '1'
    link.addEventListener('error', () => {
        aiCSSInjected = false
        link.remove()
    }, { once: true })
    document.head.append(link)
}

export class AIPanel {
    #getSurface
    #getBook
    #onToast
    #getOverlayAI
    #store
    #views = new Map()
    #config
    #book = null
    #surface = null
    #markdownPromise = null
    #modelsCache = new Map()

    #aiSurface() {
        return this.#surface || this.#getSurface()
    }
    #suspended = true
    #overlayDock = true
    #zTop = 60
    #settingsReturnView = null
    #pickerArmedDelete = null
    #menuAnchor = null
    #dockWidth = AI_DOCK_DEFAULT_W
    #resizePointerId = null
    #resizeFrame = 0
    #resizePending = 0

    constructor({ getSurface, getBook, onToast, getOverlayAI, bindOpenButton = true }) {
        ensureAICSS()
        this.#getSurface = getSurface
        this.#getBook = getBook
        this.#onToast = onToast
        this.#getOverlayAI = getOverlayAI
        this.#overlayDock = getOverlayAI ? !!getOverlayAI() : true
        this.#store = new SessionStore()
        this.#config = this.#loadConfig()

        this.openBtn = document.getElementById('ai-open-btn')
        this.dock = document.getElementById('ai-dock')
        this.dockResize = document.getElementById('ai-dock-resize')
        this.dockTabs = document.getElementById('ai-dock-tabs')
        this.dockHost = document.getElementById('ai-dock-host')
        this.popups = document.getElementById('ai-popups')
        this.picker = document.getElementById('ai-session-picker')
        this.pickerBody = document.getElementById('ai-picker-body')
        this.headerMenu = document.getElementById('ai-header-menu')
        this.settingsModal = document.getElementById('ai-settings-modal')
        this.endpointInput = document.getElementById('ai-endpoint')
        this.tokenInput = document.getElementById('ai-token')
        this.modelInput = document.getElementById('ai-model')
        this.settingsSave = document.getElementById('ai-settings-save')
        this.settingsCancel = document.getElementById('ai-settings-cancel')
        this.settingsError = document.getElementById('ai-settings-error')

        this.#dockWidth = this.#loadDockWidth()
        this.#applyDockWidth(this.#dockWidth, { remember: false })
        if (this.dockResize) {
            this.dockResize.setAttribute('aria-valuemin', String(AI_DOCK_MIN_W))
            this.dockResize.setAttribute('aria-valuemax', String(AI_DOCK_MAX_W))
            this.dockResize.addEventListener('pointerdown', e => this.#startDockResize(e))
            this.dockResize.addEventListener('dblclick', () => this.#resetDockWidth())
            this.dockResize.addEventListener('keydown', e => this.#onDockResizeKeydown(e))
        }

        // The reader constructs this panel lazily and owns the header
        // button binding until then (bindOpenButton: false there).
        if (bindOpenButton) this.openBtn?.addEventListener('click', () => this.toggleDock())
        document.getElementById('ai-dock-menu-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.openDockMenu(e.currentTarget)
        })
        document.getElementById('ai-dock-hide-btn')?.addEventListener('click', () => this.#hideDock())
        document.getElementById('ai-picker-close-btn')?.addEventListener('click', () => this.closeSessionPicker())
        document.getElementById('ai-picker-new-btn')?.addEventListener('click', () => {
            this.closeSessionPicker()
            this.#newSessionForCurrentBook()
        })
        this.settingsSave?.addEventListener('click', () => this.#saveConfig())
        this.settingsCancel?.addEventListener('click', () => this.#cancelSettings())
        this.endpointInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); this.tokenInput?.focus() }
        })
        this.tokenInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); this.modelInput?.focus() }
        })
        this.modelInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); this.#saveConfig() }
        })
        document.addEventListener('keydown', e => {
            if (e.key !== 'Escape') return
            if (this.headerMenu && !this.headerMenu.hidden) {
                e.preventDefault()
                this.closeHeaderMenu()
                return
            }
            if (this.picker && !this.picker.hidden) {
                e.preventDefault()
                this.closeSessionPicker()
                return
            }
            if (this.settingsModal && !this.settingsModal.hidden) {
                e.preventDefault()
                this.#cancelSettings()
                return
            }
            const view = this.#viewContaining(document.activeElement)
            if (view?.root.classList.contains('ai-chat-popup')) {
                e.preventDefault()
                this.closeView(view)
            }
        })
        document.addEventListener('click', e => {
            if (this.headerMenu && !this.headerMenu.hidden
                && !this.headerMenu.contains(e.target)
                && !e.target.closest?.('.ai-head-btn, #ai-dock-menu-btn')) {
                this.closeHeaderMenu()
            }
            if (!this.picker?.hidden && !this.picker.contains(e.target)
                && !e.target.closest?.('#ai-open-btn, .ai-head-btn')) {
                this.closeSessionPicker()
            }
        }, true)
        window.addEventListener('resize', () => {
            this.#applyDockWidth(this.#dockWidth, { remember: false })
            for (const view of this.#views.values()) {
                const session = this.getSession(view.id)
                if (session?.mode === 'popup' && !view.root.hidden) {
                    const geom = view.captureGeometry()
                    if (geom) view.applyGeometry(geom)
                }
            }
        })

        this.#applyDockMode()
        this.#updateDockVisibility()
    }

    // -- reader.js surface ---------------------------------------------------

    sync(book, surface) {
        this.#book = book || null
        this.#surface = surface || null
        const isPdf = !!surface?.getAiContext && !!book
        if (this.openBtn) this.openBtn.hidden = !isPdf
        this.#suspended = !isPdf
        if (!isPdf) {
            // Leaving the book destroys the surface these streams read from;
            // abort in-flight asks instead of letting them keep running
            // against a dead context in a hidden popup/dock.
            const hadFocus = [...this.#views.values()].some(v => v.root.contains(document.activeElement))
            for (const view of this.#views.values()) {
                view.abort()
                if (view.root.classList.contains('ai-chat-popup')) view.root.hidden = true
            }
            this.closeSessionPicker()
            this.#closeSettingsModal()
            this.#updateDockVisibility()
            this.#updateOpenBtn()
            if (hadFocus) {
                if (this.openBtn && !this.openBtn.hidden) this.openBtn.focus()
                else document.activeElement?.blur?.()
            }
            return
        }
        // Re-show this book's popup-mode chats; other books' stay hidden.
        const key = bookKeyOf(book)
        for (const view of this.#views.values()) {
            const session = this.getSession(view.id)
            if (session?.mode !== 'popup') continue
            view.root.hidden = String(session.bookId) !== String(key)
        }
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (this.#views.size || this.#store.forBook(bookKeyOf(book)).length) {
            void this.ensureMarkdown()
        }
        if (this.picker && !this.picker.hidden) this.#renderPicker()
    }

    ensureMarkdown() {
        if (!this.#markdownPromise) {
            this.#markdownPromise = ensureMarkdown().then(ready => {
                if (ready) {
                    for (const view of this.#views.values()) {
                        const session = this.getSession(view.id)
                        const visible = view.isPopupVisible
                            || (session?.mode === 'dock' && !this.dock?.hidden
                                && session.id === this.#store.activeDockId)
                        if (visible && !view.busy) view.renderHistory()
                    }
                }
                return ready
            })
        }
        return this.#markdownPromise
    }

    toggleDock() {
        const meta = this.#currentMeta()
        if (!meta) {
            this.#onToast?.('Open a book to ask questions about it.')
            return
        }
        if (!this.#suspended && this.dock && !this.dock.hidden) {
            this.#hideDock()
            return
        }
        this.#store.migrateLegacy(this.#book)
        const docked = this.#dockedSessions()
        if (docked.length) {
            const currentBookDock = this.#store.forBook(meta.bookId)
                .find(session => session.mode === 'dock')
            const target = currentBookDock
                || this.#store.get(this.#store.activeDockId)
                || docked[0]
            this.activateDockSession(target.id)
            return
        }
        this.#createDock(meta)
    }

    open() {
        const meta = this.#currentMeta()
        void this.ensureMarkdown()
        if (!meta) {
            this.#onToast?.('Open a book to ask questions about it.')
            return
        }
        this.#store.migrateLegacy(this.#book)
        // Act on the newest session for this book: reopen it as a popup
        // (or show the dock when it is docked and no popup is up), so
        // close -> header reopen restores the chat the user just had.
        const latest = this.#store.latestForBook(meta.bookId)
        if (latest?.mode === 'dock') {
            const popupViews = this.#viewsForBook(meta.bookId)
                .filter(v => this.getSession(v.id)?.mode === 'popup')
                .sort((a, b) => (b.root.style.zIndex || 0) - (a.root.style.zIndex || 0))
            if (popupViews.length) {
                const view = popupViews[0]
                view.root.hidden = false
                this.bringToFront(view)
                if (!this.hasConfig()) this.openSettings(view)
                else view.focusInput()
                this.#updateOpenBtn()
                return
            }
            this.activateDockSession(latest.id)
            return
        }
        if (latest) {
            this.openAsPopup(latest.id)
            return
        }
        this.#createPopup(meta)
    }

    openSelection(text) {
        const value = String(text || '').trim()
        if (!value) {
            this.open()
            return
        }
        const meta = this.#currentMeta()
        if (!meta) {
            this.#onToast?.('Open a book to ask questions about it.')
            return
        }
        void this.ensureMarkdown()
        this.#store.migrateLegacy(this.#book)
        // Reuse an empty session for this book (a visible popup first) so
        // repeated selections never pile up blank "New chat" entries. A
        // draft containing only an old passage prefill is replaceable;
        // anything the user typed is preserved and the new selection is
        // appended. Nothing is ever sent automatically.
        const candidates = this.#store.forBook(meta.bookId)
            .filter(session => session.mode !== 'dock'
                && !this.#views.get(session.id)?.busy
                && !this.#store.hasMessages(session.id))
        const reusable = candidates.find(session => this.#views.get(session.id)?.isPopupVisible)
            || candidates.find(session => session.mode === 'popup')
            || candidates[0]
        if (reusable) {
            this.#prepareSelectionSession(reusable)
            this.openAsPopup(reusable.id, value)
            return
        }
        this.#createPopup(meta, value)
    }

    /** Legacy callers: hiding every popup (sessions are kept). */
    close() {
        for (const view of this.#views.values()) {
            if (this.getSession(view.id)?.mode === 'popup') this.hidePopup(view)
        }
        this.closeSessionPicker()
        this.#updateOpenBtn()
    }

    setDockOverlay(overlay) {
        this.#overlayDock = !!overlay
        this.#applyDockMode()
    }

    // -- compact header menus ------------------------------------------------

    openChatMenu(view, anchor) {
        if (!view) return
        const session = this.getSession(view.id)
        const items = [
            { label: 'New session', action: () => this.newSessionForView(view) },
            { label: 'Sessions…', action: () => this.openSessionPicker(view) },
            { label: 'AI endpoint settings…', action: () => this.openSettings(view) },
            { label: 'Clear conversation', action: () => view.clear(), danger: true },
        ]
        this.#showHeaderMenu(anchor, items)
    }

    openDockMenu(anchor) {
        const active = this.#activeDockView()
        const items = [
            { label: 'New session', action: () => this.#newSessionForCurrentBook('dock') },
            { label: 'Sessions…', action: () => this.openSessionPicker(active || null) },
            { label: 'AI endpoint settings…', action: () => this.openSettings(active || null) },
        ]
        if (active) {
            items.push({ label: 'Clear conversation', action: () => active.clear(), danger: true })
            items.push({ label: 'Pop out to popup', action: () => this.detachToPopup(active.id) })
        }
        this.#showHeaderMenu(anchor, items)
    }

    #showHeaderMenu(anchor, items) {
        if (!this.headerMenu || !anchor) return
        this.closeHeaderMenu()
        this.headerMenu.replaceChildren()
        for (const item of items) {
            const button = el('button', `ai-header-menu-item${item.danger ? ' is-danger' : ''}${item.active ? ' is-selected' : ''}`, item.label)
            button.type = 'button'
            button.setAttribute('role', 'menuitem')
            button.disabled = !!item.disabled
            button.addEventListener('click', e => {
                e.preventDefault()
                e.stopPropagation()
                if (button.disabled) return
                this.closeHeaderMenu()
                item.action?.()
            })
            this.headerMenu.append(button)
        }
        this.headerMenu.hidden = false
        anchor.setAttribute('aria-expanded', 'true')
        this.#menuAnchor = anchor
        const rect = anchor.getBoundingClientRect()
        const width = this.headerMenu.offsetWidth || 210
        const height = this.headerMenu.offsetHeight || 0
        const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width))
        const top = rect.bottom + 6 + height > window.innerHeight - 8
            ? Math.max(8, rect.top - height - 6)
            : rect.bottom + 6
        this.headerMenu.style.left = `${Math.round(left)}px`
        this.headerMenu.style.top = `${Math.round(top)}px`
    }

    closeHeaderMenu() {
        if (this.headerMenu) this.headerMenu.hidden = true
        this.#menuAnchor?.setAttribute('aria-expanded', 'false')
        this.#menuAnchor = null
    }

    // -- slash commands ------------------------------------------------------

    async openModelPicker(view) {
        if (!view) return
        view.dismissChoiceMenu()
        if (!this.hasConfig()) {
            this.openSettings(view, { focusModel: true })
            return
        }
        const token = view.choiceToken
        const endpoint = this.#config.endpoint
        const cacheKey = `${endpoint}\n${this.#config.token}`
        const cached = this.#modelsCache.get(cacheKey)
        const renderModels = models => {
            const items = models
                .filter(model => model && typeof model.id === 'string')
                .filter(model => !model.type || model.type === 'chat')
                .map(model => ({
                    label: model.name || model.id,
                    value: model.id,
                    selected: model.id === this.#config.model,
                }))
            if (!items.length) throw new Error('No models returned')
            view.showChoiceMenu({
                title: 'Model',
                items,
                selected: items.findIndex(item => item.selected),
                onPick: item => this.#setModel(view, item.value),
            })
        }
        if (cached && Date.now() - cached.at < 5 * 60 * 1000) {
            try { renderModels(cached.models); return } catch { /* refetch */ }
        }
        view.showChoiceMenu({ title: 'Model', empty: 'Loading models…' })
        const modelsUrl = /\/chat\/completions\/?$/i.test(endpoint)
            ? endpoint.replace(/\/chat\/completions\/?$/i, '/models')
            : `${endpoint.replace(/\/$/, '')}/models`
        try {
            const response = await fetch(modelsUrl, {
                headers: {
                    Authorization: `Bearer ${this.#config.token}`,
                    'X-Session-Id': view.id,
                    Accept: 'application/json',
                },
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            if (view.choiceToken !== token || !view.root.isConnected) return
            const models = Array.isArray(payload?.data) ? payload.data : []
            if (!models.length) throw new Error('No models returned')
            this.#modelsCache.set(cacheKey, { at: Date.now(), models })
            renderModels(models)
        } catch (error) {
            if (view.choiceToken !== token || !view.root.isConnected) return
            view.dismissChoiceMenu()
            this.openSettings(view, { focusModel: true })
            this.#onToast?.(`Could not list models: ${error?.message || String(error)}`)
        }
    }

    #setModel(view, model) {
        if (!model || model === this.#config.model) return
        this.#config = { ...this.#config, model }
        try {
            localStorage.setItem(ENDPOINT_STORAGE_KEY, JSON.stringify(this.#config))
        } catch { /* storage unavailable: config stays in memory */ }
        for (const chat of this.#views.values()) chat.resetAgent()
        this.#onToast?.(`AI model: ${model}`)
        view?.refreshHeader()
    }

    handleCommand(view, raw) {
        if (!view || !String(raw || '').trim().startsWith('/')) return false
        const parts = String(raw).trim().slice(1).split(/\s+/)
        const name = (parts.shift() || '').toLowerCase()
        const arg = parts.join(' ').trim()
        const session = this.getSession(view.id)
        const help = 'Commands: /models · /stop · /new · /sessions · /attach · /settings · /clear · /rename <title> · /close · /help'
        switch (name) {
            case 'models':
                this.openModelPicker(view)
                return true
            case 'stop':
                if (view.busy) view.abort()
                else view.showLocalMessage('Nothing is running.')
                return true
            case 'new':
                this.newSessionForView(view)
                return true
            case 'sessions':
                this.openSessionPicker(view)
                return true
            case 'attach':
                this.toggleDockMode(view)
                return true
            case 'settings':
                this.openSettings(view)
                return true
            case 'clear':
                view.clear()
                return true
            case 'rename': {
                if (!session) return true
                const title = arg || 'Renamed chat'
                this.#store.update(view.id, { title, updatedAt: Date.now() })
                view.refreshHeader()
                this.#renderDockTabs()
                if (this.picker && !this.picker.hidden) this.#renderPicker()
                return true
            }
            case 'close':
                if (session?.mode === 'dock') this.#hideDock()
                else this.closeView(view)
                return true
            case 'help':
            case '':
                view.showLocalMessage(help)
                return true
            default:
                view.showLocalMessage(`Unknown command /${name}\n${help}`, true)
                return true
        }
    }

    // -- session / view plumbing (used by AIChatView) ------------------------

    getSession(id) { return this.#store.get(id) }

    citationUnit() {
        const format = String(this.#book?.format || '').toLowerCase()
        return format && !format.includes('pdf') ? 'section' : 'page'
    }

    hasConfig() {
        return !!this.#config?.endpoint && !!this.#config?.token && !!this.#config?.model
    }

    saveDraft(id, draft) {
        const session = this.#store.get(id)
        if (!session || session.draft === draft) return
        this.#store.update(id, { draft, updatedAt: session.updatedAt })
    }

    touchSession(id, patch) {
        const updated = this.#store.update(id, patch)
        if (updated) this.#views.get(id)?.refreshHeader()
        this.#renderDockTabs()
        if (this.picker && !this.picker.hidden) this.#renderPicker()
        return updated
    }

    saveGeometry(view) {
        if (!view) return
        const geom = view.captureGeometry()
        if (!geom) return
        const session = this.getSession(view.id)
        const patch = { geometry: geom }
        if (session) patch.updatedAt = session.updatedAt
        this.#store.update(view.id, patch)
    }

    clearConversation(view) {
        if (!view) return
        view.abort()
        view.agent?.clearHistory()
        this.#store.clearTranscript(view.id)
        view.resetAgent()
    }

    noteQuestion(id, question) {
        const session = this.getSession(id)
        if (!session) return
        const patch = {}
        if (!session.title || session.title === DEFAULT_SESSION_TITLE) {
            patch.title = deriveSessionTitle(question)
        }
        this.touchSession(id, patch)
    }

    noteAnswered(id) {
        this.touchSession(id, {})
    }

    agentFor(view) {
        if (!this.hasConfig()) return null
        const session = this.getSession(view.id)
        if (!session) return null
        const configKey = `${this.#config.endpoint}\n${this.#config.token}\n${this.#config.model}`
        if (view.agent && view.agentConfigKey !== configKey) view.resetAgent()
        if (!view.agent) {
            view.agent = new BookAgent({
                contextProvider: this.#contextProviderFor(session),
                bookId: syntheticBookId(view.id),
                endpoint: this.#config.endpoint,
                apiKey: this.#config.token,
                model: this.#config.model,
                sessionId: view.id,
            })
            view.agentConfigKey = configKey
        }
        return view.agent
    }

    // History for a view that has no agent yet (e.g. reopening a stored
    // session). Creating the agent here is harmless: it only reads
    // localStorage until the first ask().
    peekHistory(view) {
        return this.agentFor(view)?.getHistory?.() || []
    }

    errorText(err) {
        if (err?.code === 'proxy-unavailable') {
            return 'Could not reach the AI endpoint. Check the URL, API token, and the endpoint CORS policy.'
        }
        if (err?.status === 401) {
            return 'The endpoint rejected the API token.'
        }
        if (err?.status === 503) {
            return 'The endpoint is reachable, but its provider credential is not configured.'
        }
        return err?.message || 'The question could not be answered.'
    }

    handleCitation(view, page) {
        const session = this.getSession(view.id)
        const surface = this.#aiSurface()
        const book = this.#getBook()
        const currentKey = bookKeyOf(book)
        if (!surface?.goTo || (session && String(session.bookId) !== String(currentKey))) {
            this.#onToast?.(`Open “${session?.bookTitle || 'that book'}” to jump to page ${page}.`)
            return
        }
        surface.goTo(page - 1).catch(() => {})
    }

    bringToFront(view) {
        if (!view.root.classList.contains('ai-chat-popup')) return
        view.root.style.zIndex = String(++this.#zTop)
    }

    // -- popup lifecycle -----------------------------------------------------

    openAsPopup(sessionId, selection = null) {
        const session = this.getSession(sessionId)
        if (!session) return null
        if (!this.#isCurrentBook(session)) {
            this.#onToast?.(`Open “${session.bookTitle}” to continue this chat.`)
            return null
        }
        const view = this.#ensureView(session)
        this.#store.update(session.id, { mode: 'popup', updatedAt: session.updatedAt })
        if (this.#store.activeDockId === session.id) {
            this.#store.setActiveDock(this.#nextDockedId(null))
        }
        this.popups.appendChild(view.root)
        view.setDocked(false)
        view.root.hidden = this.#suspended
        if (session.geometry) view.applyGeometry(session.geometry)
        else view.applyGeometry(this.#defaultGeometry())
        view.renderHistory()
        if (session.draft && !selection && !view.input.value) {
            view.input.value = session.draft
        }
        view.syncEditorSize()
        this.bringToFront(view)
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (selection) view.queueSelection(selection)
        if (!this.hasConfig()) this.openSettings(view)
        else if (!selection) view.focusInput()
        else view.applyPendingSelection()
        return view
    }

    hidePopup(view) {
        const hadFocus = view.root.contains(document.activeElement)
        this.saveGeometry(view)
        if (view.busy) view.abort()
        this.#store.update(view.id, { mode: 'closed', updatedAt: this.getSession(view.id)?.updatedAt })
        view.root.hidden = true
        this.#updateOpenBtn()
        if (hadFocus) {
            if (this.openBtn && !this.openBtn.hidden) this.openBtn.focus()
            else document.activeElement?.blur?.()
        }
    }

    closeView(view) {
        const session = this.getSession(view.id)
        if (session?.mode === 'dock') {
            this.#closeDockedView(view)
            return
        }
        this.hidePopup(view)
    }

    // Close only this dock tab; the dock itself is hidden by its own ×.
    #closeDockedView(view) {
        const session = this.getSession(view.id)
        if (!session) return
        const hadFocus = view.root.contains(document.activeElement)
        view.abort()
        view.root.remove()
        this.#store.update(session.id, { mode: 'closed', updatedAt: session.updatedAt })
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (hadFocus) {
            const active = this.dockHost?.querySelector('.ai-chat .ai-input')
            if (active) active.focus()
            else if (this.openBtn && !this.openBtn.hidden) this.openBtn.focus()
            else document.activeElement?.blur?.()
        }
    }

    toggleDockMode(view) {
        const session = this.getSession(view.id)
        if (!session) return
        if (session.mode === 'dock') this.detachToPopup(view.id)
        else this.attachToDock(view.id)
    }

    newSessionForView(view) {
        const session = this.getSession(view.id)
        if (!session) return
        const meta = {
            bookId: session.bookId,
            bookTitle: session.bookTitle,
            bookAuthor: session.bookAuthor,
        }
        if (session.mode === 'dock') this.#createDock(meta)
        else this.#createPopup(meta)
    }

    #newSessionForCurrentBook(mode = null) {
        const meta = this.#currentMeta()
        if (!meta) {
            this.#onToast?.('Open a book to start a new AI session.')
            return
        }
        this.#store.migrateLegacy(this.#book)
        const target = mode || (this.dock && !this.dock.hidden ? 'dock' : 'popup')
        if (target === 'dock') this.#createDock(meta)
        else this.#createPopup(meta)
    }

    #createDock(meta) {
        const session = this.#store.create({
            bookId: meta.bookId,
            bookTitle: meta.bookTitle,
            bookAuthor: meta.bookAuthor,
            mode: 'dock',
        })
        this.#store.setActiveDock(session.id)
        this.#store.setDockHidden(false)
        const view = this.#ensureView(session)
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (!this.hasConfig()) this.openSettings(view)
        else view.focusInput()
        return view
    }

    #createPopup(meta, selection = null) {
        const session = this.#store.create({
            bookId: meta.bookId,
            bookTitle: meta.bookTitle,
            bookAuthor: meta.bookAuthor,
            mode: 'popup',
        })
        const view = this.#ensureView(session)
        this.popups.appendChild(view.root)
        view.setDocked(false)
        view.root.hidden = this.#suspended
        view.applyGeometry(this.#defaultGeometry())
        view.renderHistory()
        this.bringToFront(view)
        this.#updateOpenBtn()
        if (selection) view.queueSelection(selection)
        if (!this.hasConfig()) this.openSettings(view)
        else view.focusInput()
        return view
    }

    #defaultGeometry() {
        const visible = [...this.#views.values()]
            .filter(v => v.root.classList.contains('ai-chat-popup') && !v.root.hidden).length
        const offset = (visible % 5) * 28
        const width = Math.min(POPUP_W, Math.max(280, window.innerWidth - 16))
        const height = Math.min(POPUP_H, Math.max(220, window.innerHeight - 48))
        return {
            width, height,
            left: Math.max(8, window.innerWidth - width - 24 - offset),
            top: Math.max(8, window.innerHeight - height - 24 - offset),
        }
    }

    // -- dock ----------------------------------------------------------------

    attachToDock(sessionId) {
        const session = this.getSession(sessionId)
        if (!session) return
        if (!this.#isCurrentBook(session)) {
            this.#onToast?.(`Open “${session.bookTitle}” to continue this chat.`)
            return
        }
        this.saveGeometry(this.#views.get(sessionId))
        this.#store.update(session.id, { mode: 'dock', updatedAt: session.updatedAt })
        this.#store.setActiveDock(session.id)
        this.#store.setDockHidden(false)
        this.activateDockSession(session.id, { focus: false })
        const view = this.#views.get(sessionId)
        view?.focusInput()
        this.#updateOpenBtn()
    }

    detachToPopup(sessionId) {
        const session = this.getSession(sessionId)
        if (!session) return
        if (!this.#isCurrentBook(session)) {
            this.#onToast?.(`Open “${session.bookTitle}” to continue this chat.`)
            return
        }
        const view = this.#ensureView(session)
        if (this.#store.activeDockId === session.id) {
            this.#store.setActiveDock(this.#nextDockedId(session.id))
        }
        this.#store.update(session.id, { mode: 'popup', updatedAt: session.updatedAt })
        this.popups.appendChild(view.root)
        view.setDocked(false)
        view.root.hidden = this.#suspended
        if (session.geometry) view.applyGeometry(session.geometry)
        else view.applyGeometry(this.#defaultGeometry())
        this.bringToFront(view)
        // #updateDockVisibility() remounts the remaining active tab and
        // re-renders the tab strip; doing it here too would rebuild the
        // transcript twice (and reset its scroll) on every detach.
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        view.focusInput()
    }

    activateDockSession(sessionId, { focus = true } = {}) {
        const session = this.getSession(sessionId)
        if (!session) return
        if (!this.#isCurrentBook(session)) {
            this.#onToast?.(`Open “${session.bookTitle}” to continue this chat.`)
            return
        }
        if (session.mode !== 'dock') {
            this.#store.update(session.id, { mode: 'dock', updatedAt: session.updatedAt })
        }
        this.#store.setActiveDock(session.id)
        this.#store.setDockHidden(false)
        const view = this.#ensureView(session)
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (focus) view.focusInput()
    }

    #dockedSessions() {
        const key = bookKeyOf(this.#book)
        return this.#store.list().filter(session => session.mode === 'dock'
            && (!key || !session.bookId || String(session.bookId) === String(key)))
    }

    #activeDockView() {
        const activeId = this.#store.activeDockId
        if (!activeId) return null
        return this.#dockedSessions().some(s => s.id === activeId)
            ? this.#views.get(activeId) || null
            : null
    }

    #isCurrentBook(session) {
        const key = bookKeyOf(this.#book)
        return !!key && (!session?.bookId || String(session.bookId) === String(key))
    }

    #nextDockedId(excludeId) {
        const next = this.#dockedSessions().find(s => s.id !== excludeId)
        return next ? next.id : null
    }

    #mountActiveDockView() {
        const activeId = this.#store.activeDockId
        // Drop chats from the previous book (and inactive tabs) before
        // mounting this book's active chat. Without this, switching books
        // in-app can leave the other book's transcript stacked in the dock.
        for (const child of [...this.dockHost.children]) {
            if (child.dataset.sessionId !== activeId) child.remove()
        }
        let mounted = false
        for (const session of this.#dockedSessions()) {
            const view = this.#ensureView(session)
            if (session.id === activeId) {
                this.dockHost.appendChild(view.root)
                view.setDocked(true)
                view.root.hidden = false
                if (!view.busy) view.renderHistory()
                if (session.draft && !view.input.value) {
                    view.input.value = session.draft
                }
                view.syncEditorSize()
                mounted = true
            } else if (view.root.parentElement === this.dockHost) {
                view.root.remove()
            }
        }
        if (!mounted && this.dockHost.firstChild) this.dockHost.replaceChildren()
    }

    #updateDockVisibility() {
        if (!this.dock) return
        const docked = this.#dockedSessions()
        const show = !!docked.length && !this.#store.dockHidden && !this.#suspended
        this.dock.hidden = !show
        document.getElementById('reader-view')?.classList.toggle('ai-dock-open', show)
        this.dock.classList.toggle('is-overlay', this.#overlayDock)
        this.dock.classList.toggle('is-docked', !this.#overlayDock)
        if (show) {
            if (!docked.some(s => s.id === this.#store.activeDockId)) {
                this.#store.setActiveDock(docked[0].id)
            }
            this.#mountActiveDockView()
            this.#renderDockTabs()
        } else if (!docked.length) {
            // Last dock tab closed/deleted: drop stale tab DOM instead of
            // leaving detached button rows inside the hidden dock.
            this.dockTabs?.replaceChildren()
            this.dockHost?.replaceChildren()
        }
    }

    #applyDockMode() {
        if (this.dock) {
            this.dock.classList.toggle('is-overlay', this.#overlayDock)
            this.dock.classList.toggle('is-docked', !this.#overlayDock)
        }
    }

    #hideDock() {
        const hadFocus = !!this.dock?.contains(document.activeElement)
        this.#store.setDockHidden(true)
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (hadFocus) {
            if (this.openBtn && !this.openBtn.hidden) this.openBtn.focus()
            else document.activeElement?.blur?.()
        }
    }

    #renderDockTabs() {
        if (!this.dockTabs) return
        const docked = this.#dockedSessions()
        const activeId = this.#store.activeDockId
        this.dockTabs.replaceChildren()
        for (const session of docked) {
            const tab = el('div', `ai-dock-tab${session.id === activeId ? ' is-active' : ''}`)
            tab.setAttribute('role', 'presentation')
            const main = el('button', 'ai-dock-tab-main', sessionDisplayTitle(session))
            main.type = 'button'
            main.title = sessionDisplayTitle(session)
            if (session.id === activeId) main.setAttribute('aria-current', 'true')
            main.addEventListener('click', () => this.activateDockSession(session.id))
            const detach = el('button', 'ai-dock-tab-x', '×')
            detach.type = 'button'
            detach.title = 'Pop out to a floating popup'
            detach.setAttribute('aria-label', `Pop out ${sessionDisplayTitle(session)}`)
            detach.addEventListener('click', e => {
                e.stopPropagation()
                this.detachToPopup(session.id)
            })
            tab.append(main, detach)
            this.dockTabs.append(tab)
        }
    }

    // -- session picker -------------------------------------------------------

    openSessionPicker(anchorView = null) {
        void anchorView
        if (!this.picker || !this.pickerBody) return
        this.#pickerArmedDelete = null
        this.#renderPicker()
        this.picker.hidden = false
        this.picker.querySelector('#ai-picker-close-btn')?.focus()
    }

    closeSessionPicker() {
        if (this.picker) this.picker.hidden = true
        this.#pickerArmedDelete = null
    }

    #renderPicker() {
        if (!this.pickerBody) return
        const sessions = this.#store.list()
        this.pickerBody.replaceChildren()
        if (!sessions.length) {
            const empty = el('p', 'ai-picker-empty',
                'No AI sessions yet. Open a book and choose Ask AI, or start a new session.')
            this.pickerBody.append(empty)
            return
        }
        const currentKey = bookKeyOf(this.#getBook())
        const groups = new Map()
        for (const session of sessions) {
            const key = String(session.bookId || '__none__')
            if (!groups.has(key)) {
                groups.set(key, { bookTitle: session.bookTitle, bookAuthor: session.bookAuthor, sessions: [] })
            }
            groups.get(key).sessions.push(session)
        }
        const ordered = [...groups.entries()].sort((a, b) => {
            const aCurrent = currentKey && a[0] === String(currentKey) ? 1 : 0
            const bCurrent = currentKey && b[0] === String(currentKey) ? 1 : 0
            if (aCurrent !== bCurrent) return bCurrent - aCurrent
            return b[1].sessions[0].updatedAt - a[1].sessions[0].updatedAt
        })
        for (const [, group] of ordered) {
            const wrap = el('div', 'ai-picker-group')
            const heading = el('div', 'ai-picker-group-title',
                group.bookAuthor ? `${group.bookTitle} · ${group.bookAuthor}` : group.bookTitle)
            wrap.append(heading)
            for (const session of group.sessions) {
                wrap.append(this.#pickerRow(session))
            }
            this.pickerBody.append(wrap)
        }
    }

    #pickerRow(session) {
        const armed = this.#pickerArmedDelete === session.id
        const isActive = session.mode === 'dock'
            ? session.id === this.#store.activeDockId && !this.dock?.hidden
            : session.mode === 'popup' && !!this.#views.get(session.id)?.isPopupVisible
        const row = el('div', `ai-picker-row${isActive ? ' is-active' : ''}`)
        const main = el('button', 'ai-picker-main')
        main.type = 'button'
        const title = el('span', 'ai-picker-title', sessionDisplayTitle(session))
        const modeLabel = session.mode === 'dock' ? 'Dock' : session.mode === 'popup' ? 'Popup' : 'Stored'
        const meta = el('span', 'ai-picker-meta', `${modeLabel} · ${formatWhen(session.updatedAt)}`)
        main.append(title, meta)
        main.addEventListener('click', () => {
            this.closeSessionPicker()
            if (session.mode === 'dock') this.activateDockSession(session.id)
            else this.openAsPopup(session.id)
        })

        const more = el('button', 'ai-picker-more', '⋯')
        more.type = 'button'
        more.title = 'Session actions'
        more.setAttribute('aria-label', `Actions for ${sessionDisplayTitle(session)}`)
        more.addEventListener('click', e => {
            e.stopPropagation()
            const items = []
            if (session.mode === 'dock') {
                items.push({
                    label: 'Pop out to popup',
                    action: () => this.detachToPopup(session.id),
                })
            } else {
                items.push({
                    label: 'Open in dock',
                    action: () => this.attachToDock(session.id),
                })
            }
            items.push({
                label: armed ? 'Delete session?' : 'Delete session',
                danger: true,
                action: () => {
                    if (!armed) {
                        this.#pickerArmedDelete = session.id
                        this.#renderPicker()
                        setTimeout(() => {
                            if (this.#pickerArmedDelete === session.id) {
                                this.#pickerArmedDelete = null
                                if (this.picker && !this.picker.hidden) this.#renderPicker()
                            }
                        }, 2500)
                        return
                    }
                    this.#pickerArmedDelete = null
                    this.#deleteSession(session.id)
                },
            })
            this.#showHeaderMenu(more, items)
        })
        row.append(main, more)
        return row
    }

    #deleteSession(sessionId) {
        const view = this.#views.get(sessionId)
        view?.destroy()
        this.#views.delete(sessionId)
        this.#store.clearTranscript(sessionId)
        this.#store.remove(sessionId)
        this.#updateDockVisibility()
        this.#updateOpenBtn()
        if (this.picker && !this.picker.hidden) this.#renderPicker()
        this.#onToast?.('AI session deleted.')
    }

    // -- resizable dock -------------------------------------------------------

    #loadDockWidth() {
        try {
            const stored = Number(localStorage.getItem(AI_DOCK_WIDTH_KEY))
            if (Number.isFinite(stored) && stored > 0) return this.#preferredDockWidth(stored)
        } catch { /* storage unavailable */ }
        return AI_DOCK_DEFAULT_W
    }

    #preferredDockWidth(value) {
        const n = Number(value)
        return Math.round(Math.max(AI_DOCK_MIN_W, Math.min(AI_DOCK_MAX_W,
            Number.isFinite(n) ? n : AI_DOCK_DEFAULT_W)))
    }

    #appliedDockWidth() {
        const viewport = window.innerWidth || document.documentElement.clientWidth || 1440
        if (viewport <= 640) return viewport
        const max = Math.max(AI_DOCK_MIN_W, Math.min(AI_DOCK_MAX_W, viewport - 320))
        return Math.round(Math.max(AI_DOCK_MIN_W, Math.min(max, this.#dockWidth)))
    }

    #applyDockWidth(value, { save = false, remember = true } = {}) {
        if (remember) this.#dockWidth = this.#preferredDockWidth(value)
        const applied = this.#appliedDockWidth()
        document.getElementById('reader-view')?.style.setProperty('--ai-dock-width', `${applied}px`)
        document.documentElement.style.setProperty('--ai-dock-width', `${applied}px`)
        this.dockResize?.setAttribute('aria-valuenow', String(applied))
        if (save) {
            try { localStorage.setItem(AI_DOCK_WIDTH_KEY, String(this.#dockWidth)) } catch { /* storage unavailable */ }
        }
    }

    #startDockResize(event) {
        if (!this.dock || this.dock.hidden) return
        if (window.innerWidth <= 640) return
        if (event.pointerType === 'mouse' && event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        const startX = event.clientX
        const startWidth = this.dock.getBoundingClientRect().width
        this.#resizePending = startWidth
        this.#resizePointerId = event.pointerId ?? null
        document.body.classList.add('ai-dock-resizing')
        try { this.dockResize?.setPointerCapture?.(event.pointerId) } catch { /* not captured */ }

        const move = moveEvent => {
            if (this.#resizePointerId != null && moveEvent.pointerId !== this.#resizePointerId) return
            this.#resizePending = startWidth + (startX - moveEvent.clientX)
            if (this.#resizeFrame) return
            this.#resizeFrame = requestAnimationFrame(() => {
                this.#resizeFrame = 0
                this.#applyDockWidth(this.#resizePending)
            })
        }
        const finish = () => {
            document.removeEventListener('pointermove', move)
            document.removeEventListener('pointerup', finish)
            document.removeEventListener('pointercancel', finish)
            try { this.dockResize?.releasePointerCapture?.(event.pointerId) } catch { /* not captured */ }
            document.body.classList.remove('ai-dock-resizing')
            if (this.#resizeFrame) {
                cancelAnimationFrame(this.#resizeFrame)
                this.#resizeFrame = 0
            }
            this.#applyDockWidth(this.#resizePending, { save: true })
            this.#resizePointerId = null
            window.dispatchEvent(new Event('resize'))
        }
        document.addEventListener('pointermove', move)
        document.addEventListener('pointerup', finish)
        document.addEventListener('pointercancel', finish)
    }

    #resetDockWidth() {
        this.#applyDockWidth(AI_DOCK_DEFAULT_W, { save: true })
        window.dispatchEvent(new Event('resize'))
    }

    #onDockResizeKeydown(event) {
        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
        if (!keys.includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const current = this.dock?.getBoundingClientRect().width || this.#dockWidth
        const step = event.shiftKey ? 48 : 24
        let target = current
        if (event.key === 'ArrowLeft') target = current + step
        else if (event.key === 'ArrowRight') target = current - step
        else if (event.key === 'Home') target = AI_DOCK_DEFAULT_W
        else target = AI_DOCK_MAX_W
        this.#applyDockWidth(target, { save: true })
        window.dispatchEvent(new Event('resize'))
    }

    // -- endpoint settings (one shared dialog) --------------------------------

    #loadConfig() {
        const fallback = { endpoint: '', token: '', model: DEFAULT_MODEL }
        try {
            const parsed = JSON.parse(localStorage.getItem(ENDPOINT_STORAGE_KEY) || 'null')
            if (!parsed || typeof parsed !== 'object') return fallback
            return {
                endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint.trim() : '',
                token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
                model: typeof parsed.model === 'string' && parsed.model.trim()
                    ? parsed.model.trim() : DEFAULT_MODEL,
            }
        } catch {
            return fallback
        }
    }

    openSettings(returnView = null, options = {}) {
        if (!this.settingsModal) return
        this.#settingsReturnView = returnView
        if (this.endpointInput) this.endpointInput.value = this.#config?.endpoint || ''
        if (this.tokenInput) this.tokenInput.value = this.#config?.token || ''
        if (this.modelInput) this.modelInput.value = this.#config?.model || DEFAULT_MODEL
        if (this.settingsError) {
            this.settingsError.textContent = ''
            this.settingsError.hidden = true
        }
        if (this.settingsCancel) this.settingsCancel.hidden = !this.hasConfig()
        this.settingsModal.hidden = false
        if (options.focusModel) this.modelInput?.focus()
        else this.endpointInput?.focus()
    }

    #closeSettingsModal() {
        if (this.settingsModal) this.settingsModal.hidden = true
        this.#settingsReturnView = null
    }

    #cancelSettings() {
        const view = this.#settingsReturnView
        this.#closeSettingsModal()
        if (!this.hasConfig()) {
            if (view && this.getSession(view.id)?.mode === 'popup') this.hidePopup(view)
            return
        }
        view?.focusInput()
    }

    #saveConfig() {
        const endpoint = (this.endpointInput?.value || '').trim()
        const token = (this.tokenInput?.value || '').trim()
        const model = (this.modelInput?.value || '').trim()
        let parsed
        try {
            parsed = new URL(endpoint)
        } catch {
            parsed = null
        }
        const fail = message => {
            if (this.settingsError) {
                this.settingsError.textContent = message
                this.settingsError.hidden = false
            }
        }
        if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
            fail('Enter a full http(s) chat-completions URL.')
            return
        }
        if (!token) {
            fail('Enter the API token for this endpoint.')
            return
        }
        if (!model) {
            fail('Enter the model ID used by this endpoint.')
            return
        }
        this.#config = { endpoint, token, model }
        this.#modelsCache.clear()
        try {
            localStorage.setItem(ENDPOINT_STORAGE_KEY, JSON.stringify(this.#config))
        } catch { /* storage may be unavailable; config stays in memory */ }
        const view = this.#settingsReturnView
        for (const v of this.#views.values()) {
            if (v.busy) v.abort()
            v.resetAgent()
        }
        this.#closeSettingsModal()
        if (view) {
            view.renderHistory()
            view.applyPendingSelection()
            view.focusInput()
        }
    }

    // -- helpers ---------------------------------------------------------------

    #contextProviderFor(sessionSnap) {
        const surface = () => {
            const current = this.#aiSurface()
            if (!current?.getAiContext) throw new Error('No book is open.')
            const book = this.#getBook()
            const key = bookKeyOf(book)
            if (sessionSnap.bookId && key && String(key) !== String(sessionSnap.bookId)) {
                throw new Error(`Open “${sessionSnap.bookTitle}” to continue this chat.`)
            }
            return current
        }
        return {
            getAiContext: async () => {
                const ctx = await surface().getAiContext()
                const toc = Array.isArray(ctx?.toc)
                    ? ctx.toc.map(item => ({
                        ...item,
                        page: Number.isFinite(Number(item.page))
                            ? Number(item.page) + 1
                            : item.page,
                    }))
                    : []
                return {
                    ...ctx,
                    bookId: sessionSnap.bookId,
                    currentPage: Number.isFinite(Number(ctx?.currentPage))
                        ? Number(ctx.currentPage) + 1
                        : 1,
                    toc,
                }
            },
            getPageText: async (page, options) => {
                const n = Math.trunc(Number(page))
                if (!Number.isFinite(n) || n < 1) return ''
                return surface().getPageText(n - 1, options)
            },
            searchText: async (query, options) => {
                const hits = await surface().searchText(query, options)
                return (Array.isArray(hits) ? hits : []).map(hit => ({
                    ...hit,
                    page: Number.isFinite(Number(hit.pageNumber))
                        ? Number(hit.pageNumber)
                        : Number(hit.page) + 1,
                    excerpt: hit.excerpt || hit.text || '',
                }))
            },
        }
    }

    #isScratchDraft(draft) {
        const text = String(draft || '').trim()
        if (!text) return true
        return text.startsWith('Explain this passage in context:')
            && text.endsWith('”')
    }

    #prepareSelectionSession(session) {
        const view = this.#views.get(session.id)
        const draft = String(session.draft || '')
        if (!this.#isScratchDraft(draft)) return
        // Do not discard text the user is still typing (not saved yet).
        if (view && view.input.value.trim()
            && view.input.value.trim() !== draft.trim()) return
        if (draft) {
            this.#store.update(session.id, { draft: '', updatedAt: session.updatedAt })
        }
        view?.resetDraftInput()
    }

    #ensureView(session) {
        let view = this.#views.get(session.id)
        if (!view) {
            void this.ensureMarkdown()
            view = new AIChatView(this, session.id)
            this.#views.set(session.id, view)
            if (session.draft) view.input.value = session.draft
        }
        return view
    }

    #viewsForBook(bookId) {
        return [...this.#views.values()]
            .filter(v => String(this.getSession(v.id)?.bookId) === String(bookId))
    }

    #viewContaining(node) {
        if (!node) return null
        for (const view of this.#views.values()) {
            if (view.root.contains(node)) return view
        }
        return null
    }

    #currentMeta() {
        const surface = this.#aiSurface()
        const book = this.#getBook()
        if (!surface?.getAiContext || !book) return null
        const key = bookKeyOf(book)
        if (!key) return null
        return {
            bookId: key,
            bookTitle: book.title || 'Book',
            bookAuthor: book.author || '',
        }
    }

    #updateOpenBtn() {
        if (!this.openBtn) return
        const expanded = !this.#suspended && !!this.dock && !this.dock.hidden
        this.openBtn.setAttribute('aria-expanded', String(expanded))
        this.openBtn.classList.toggle('active', expanded)
        const label = expanded ? 'Hide Ask this book sidebar' : 'Show Ask this book sidebar'
        this.openBtn.title = label
        this.openBtn.setAttribute('aria-label', label)
    }
}
