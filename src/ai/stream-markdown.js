// Progressive Markdown for a streaming assistant answer.
//
// Full re-render on every token is O(n^2) and resets every DOM node. This
// renderer appends Markdown only when a top-level block is complete, and
// re-renders just the unfinished tail. Fenced code and display math are kept
// open across blank lines, so a table or code block is not split mid-stream.
// The transcript is rendered once more in full on finish to guarantee correct
// Markdown across block boundaries.

import { renderMarkdown } from './markdown.js?v=ai30'

const FENCE_RE = /^(`{3,}|~{3,})/
const CLOSE_FENCE_RE = /^(`{3,}|~{3,})\s*$/

/**
 * Find the end of the last complete top-level block.
 * Returns { boundary, open }, where `open` means the remaining tail is inside
 * a fenced code block or a display-math block.
 */
export function findStreamBoundary(text) {
    let pos = 0
    let boundary = 0
    let fence = null
    let math = null
    while (pos < text.length) {
        const nl = text.indexOf('\n', pos)
        const lineEnd = nl === -1 ? text.length : nl
        const line = text.slice(pos, lineEnd)
        const trimmed = line.trim()
        const after = nl === -1 ? text.length : nl + 1
        if (fence) {
            const close = trimmed.match(CLOSE_FENCE_RE)
            if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
                fence = null
                boundary = after
            }
        } else if (math) {
            if (trimmed.includes(math.close)) {
                math = null
                boundary = after
            }
        } else {
            const open = trimmed.match(FENCE_RE)
            if (open) {
                fence = { char: open[1][0], length: open[1].length }
            } else if (trimmed.startsWith('$$')) {
                if (trimmed.slice(2).includes('$$')) boundary = after
                else math = { close: '$$' }
            } else if (trimmed.startsWith('\\[')) {
                if (trimmed.slice(2).includes('\\]')) boundary = after
                else math = { close: '\\]' }
            } else if (trimmed === '') {
                boundary = after
            }
        }
        pos = after
    }
    return { boundary, open: !!fence || !!math }
}

export class StreamingMarkdown {
    #container
    #blocks
    #tail
    #timer = null
    #lastFlush = 0
    #interval
    #onUpdate
    #finished = false
    #renderedThrough = 0
    text = ''

    constructor(container, { onUpdate = null, interval = 50 } = {}) {
        this.#container = container
        this.#onUpdate = onUpdate
        this.#interval = Math.max(16, Number(interval) || 50)
        this.#blocks = document.createElement('div')
        this.#blocks.className = 'ai-stream-blocks'
        this.#tail = document.createElement('div')
        this.#tail.className = 'ai-stream-tail'
        container.classList.add('is-markdown')
        container.replaceChildren(this.#blocks, this.#tail)
    }

    push(delta) {
        if (!delta || this.#finished) return
        this.text += String(delta)
        if (this.#timer) return
        const wait = Math.max(0, this.#interval - (performance.now() - this.#lastFlush))
        this.#timer = setTimeout(() => {
            this.#timer = null
            this.flush()
        }, wait)
    }

    flush() {
        if (this.#finished || !this.#container) return
        if (this.#timer) {
            clearTimeout(this.#timer)
            this.#timer = null
        }
        this.#lastFlush = performance.now()
        const { boundary, open } = findStreamBoundary(this.text)
        if (boundary > this.#renderedThrough) {
            const chunk = this.text.slice(this.#renderedThrough, boundary)
            const html = renderMarkdown(chunk)
            if (html) this.#blocks.insertAdjacentHTML('beforeend', html)
            this.#renderedThrough = boundary
        }
        const tailText = this.text.slice(this.#renderedThrough)
        if (open) {
            this.#tail.className = 'ai-stream-tail is-open'
            this.#tail.textContent = tailText
        } else {
            this.#tail.className = 'ai-stream-tail'
            this.#tail.innerHTML = renderMarkdown(tailText)
        }
        this.#onUpdate?.()
    }

    reset() {
        if (this.#timer) {
            clearTimeout(this.#timer)
            this.#timer = null
        }
        this.#finished = false
        this.text = ''
        this.#renderedThrough = 0
        this.#lastFlush = 0
        this.#blocks.replaceChildren()
        this.#tail.className = 'ai-stream-tail'
        this.#tail.replaceChildren()
        if (this.#container && !this.#blocks.isConnected) {
            this.#container.replaceChildren(this.#blocks, this.#tail)
            this.#container.classList.add('is-markdown')
        }
    }

    finish(text = this.text) {
        if (this.#timer) {
            clearTimeout(this.#timer)
            this.#timer = null
        }
        this.#finished = true
        this.text = String(text ?? this.text)
        if (!this.#container) return
        this.#container.classList.add('is-markdown')
        this.#container.innerHTML = renderMarkdown(this.text)
        this.#onUpdate?.()
    }

    destroy() {
        if (this.#timer) {
            clearTimeout(this.#timer)
            this.#timer = null
        }
        this.#finished = true
        this.#container = null
        this.#blocks = null
        this.#tail = null
    }
}
