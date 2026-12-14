// Markdown for AI answers.
//
// markdown-it is loaded as a small local UMD bundle (html:false, so raw HTML
// from the model is escaped). Temml turns TeX into MathML. Mermaid fences
// become placeholders that diagrams.js gives to Pele after insertion; this
// keeps the 700 KB Pele engine off the initial reader load.

export const escapeHtml = value => String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const escapeAttr = value => escapeHtml(value).replaceAll('\n', '&#10;')

const fallback = value => {
    const input = String(value ?? '').trim()
    if (!input) return ''
    return `<p>${escapeHtml(input).replace(/\n/g, '<br>')}</p>`
}

const renderMath = (tex, display = false, wrapper = 'div') => {
    const engine = globalThis.temml
    if (!engine?.renderToString) {
        return `<code class="ai-math-fallback">${escapeHtml(tex)}</code>`
    }
    try {
        const mathml = engine.renderToString(tex, {
            displayMode: !!display,
            throwOnError: false,
        })
        const tag = display ? 'div' : 'span'
        const className = display ? 'ai-math-block' : 'ai-math'
        const safeTag = display && wrapper === 'span' ? 'span' : tag
        return `<${safeTag} class="${className}">${mathml}</${safeTag}>`
    } catch {
        return `<code class="ai-math-fallback">${escapeHtml(tex)}</code>`
    }
}

const makeMarkdown = MarkdownIt => {
    const md = new MarkdownIt({
        html: false,
        breaks: false,
        linkify: true,
        typographer: true,
    })

    const linkOpen = md.renderer.rules.link_open
    md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
        tokens[idx].attrSet('target', '_blank')
        tokens[idx].attrSet('rel', 'noopener noreferrer')
        return linkOpen
            ? linkOpen(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options)
    }

    md.renderer.rules.table_open = () => '<div class="ai-table-wrap"><table>\n'
    md.renderer.rules.table_close = () => '</table></div>\n'

    // Remote images are not fetched (CSP and privacy); inline raster images
    // are the only kind we can safely display in a book answer.
    md.renderer.rules.image = (tokens, idx) => {
        const token = tokens[idx]
        const src = token.attrGet('src') || ''
        const alt = token.content || ''
        if (/^data:image\/(?:png|jpe?g|gif|webp);/i.test(src)) {
            return `<img class="ai-image" src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" loading="lazy">`
        }
        return `<span class="ai-image-ref">[Image: ${escapeHtml(alt || 'not shown')}]</span>`
    }

    const defaultFence = md.renderer.rules.fence
    md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx]
        const language = String(token.info || '').trim().split(/\s+/)[0].toLowerCase()
        if (language === 'mermaid' || language === 'mmd') {
            return `<div class="ai-diagram" data-diagram="${escapeAttr(token.content)}">`
                + '<div class="ai-diagram-loading">Rendering diagram…</div></div>'
        }
        return defaultFence
            ? defaultFence(tokens, idx, options, env, self)
            : self.renderToken(tokens, idx, options)
    }

    // Display math on its own lines: $$...$$ or \[...\].
    md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
        const start = state.bMarks[startLine] + state.tShift[startLine]
        const max = state.eMarks[startLine]
        const first = state.src.slice(start, max)
        let close = ''
        if (first.startsWith('$$')) close = '$$'
        else if (first.startsWith('\\[')) close = '\\]'
        if (!close) return false
        if (silent) return true

        let content = first.slice(2)
        let line = startLine
        let found = false
        const closeAt = content.indexOf(close)
        if (closeAt >= 0) {
            content = content.slice(0, closeAt)
            found = true
        } else {
            for (line = startLine + 1; line < endLine; line++) {
                const lineStart = state.bMarks[line] + state.tShift[line]
                const lineEnd = state.eMarks[line]
                const text = state.src.slice(lineStart, lineEnd)
                const at = text.indexOf(close)
                if (at >= 0) {
                    content += `\n${text.slice(0, at)}`
                    found = true
                    break
                }
                content += `\n${text}`
            }
        }
        if (!found || !content.trim()) return false

        state.line = line + 1
        const token = state.push('math_block', 'math', 0)
        token.block = true
        token.content = content.trim()
        token.map = [startLine, state.line]
        return true
    })

    // Inline math: $...$ (and $$...$$ when embedded in a sentence), \(...\).
    md.inline.ruler.before('escape', 'math_inline', (state, silent) => {
        const start = state.pos
        const src = state.src
        const length = src.length
        let openLength = 0
        let display = false
        let close = ''
        if (src.charCodeAt(start) === 36) {
            display = src[start + 1] === '$'
            openLength = display ? 2 : 1
            close = display ? '$$' : '$'
        } else if (src.startsWith('\\(', start)) {
            openLength = 2
            close = '\\)'
        } else {
            return false
        }
        if (start > 0 && src[start - 1] === '\\') return false
        const contentStart = start + openLength
        if (contentStart >= length) return false
        if (/\s/.test(src[contentStart])) return false

        let end = contentStart
        while (end < length) {
            if (src[end] === '\\') {
                end += 2
                continue
            }
            if (src.startsWith(close, end)) break
            if (!display && src[end] === '\n') return false
            end++
        }
        if (end >= length) return false
        if (!display && /\s/.test(src[end - 1])) return false
        const content = src.slice(contentStart, end).trim()
        if (!content) return false

        if (!silent) {
            const token = state.push('math_inline', 'math', 0)
            token.content = content
            token.meta = { display }
        }
        state.pos = end + close.length
        return true
    })

    md.renderer.rules.math_inline = (tokens, idx) => {
        const token = tokens[idx]
        return renderMath(token.content, !!token.meta?.display, 'span')
    }
    md.renderer.rules.math_block = (tokens, idx) => renderMath(tokens[idx].content, true)

    return md
}

let markdown = null
let loading = null

const loadClassicScript = url => new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = url
    script.async = true
    script.addEventListener('load', () => resolve(), { once: true })
    script.addEventListener('error', () => reject(new Error(`Could not load ${url}`)), { once: true })
    document.head.append(script)
})

/**
 * Load the Markdown and TeX engines only when the AI actually needs them.
 * They are classic UMD bundles so their globals are available synchronously
 * after the load resolves. Safe to call repeatedly; one request is shared.
 */
export const ensureMarkdown = () => {
    if (markdown) return Promise.resolve(true)
    if (loading) return loading
    loading = (async () => {
        try {
            const markdownUrl = new URL('../../vendor/markdown-it/markdown-it.min.js', import.meta.url).href
            const temmlUrl = new URL('../../vendor/temml/temml.min.js', import.meta.url).href
            // Temml's stylesheet lives with its bundle; inject it only
            // now instead of blocking every first paint with it.
            if (!document.getElementById('temml-css')) {
                const css = document.createElement('link')
                css.id = 'temml-css'
                css.rel = 'stylesheet'
                css.href = new URL('../../vendor/temml/Temml-Local.css', import.meta.url).href
                document.head.append(css)
            }
            await Promise.all([
                loadClassicScript(markdownUrl),
                loadClassicScript(temmlUrl),
            ])
            if (typeof globalThis.markdownit === 'function') {
                markdown = makeMarkdown(globalThis.markdownit)
            }
            return !!markdown
        } catch {
            return false
        } finally {
            loading = null
        }
    })()
    return loading
}

export const renderMarkdown = value => {
    const input = String(value ?? '').replace(/\r\n/g, '\n').trim()
    if (!input) return ''
    return markdown ? markdown.render(input) : fallback(input)
}
