// Lazy Pele Mermaid renderer for AI answers.
//
// Markdown turns a ```mermaid fence into a placeholder with the source in
// data-diagram. The placeholder is rendered only when it enters a transcript,
// so opening the AI panel does not pay for the 700 KB diagram engine. Pele
// mounts one SVG per diagram, adapts it to the bubble width, and reads its
// colors from the CSS variables set by the app theme.

let pelePromise = null
const mounted = new WeakMap()

const loadPele = () => {
    if (!pelePromise) {
        pelePromise = import('../../vendor/pele/pele.js?v=ai30')
    }
    return pelePromise
}

const showError = (node, error) => {
    node.replaceChildren()
    const message = document.createElement('div')
    message.className = 'ai-diagram-error'
    message.textContent = error?.message
        ? `Diagram error: ${error.message}`
        : 'Could not render this diagram.'
    node.append(message)
}

export function destroyDiagrams(root) {
    if (!root?.querySelectorAll) return
    for (const node of root.querySelectorAll('.ai-diagram')) {
        try { mounted.get(node)?.destroy?.() } catch { /* node already gone */ }
        mounted.delete(node)
    }
}

export function enhanceDiagrams(root) {
    if (!root?.querySelectorAll) return
    const diagrams = root.querySelectorAll('.ai-diagram[data-diagram]:not([data-rendered])')
    if (!diagrams.length) return
    for (const node of diagrams) {
        node.dataset.rendered = '1'
        const source = node.getAttribute('data-diagram') || ''
        if (!source.trim()) {
            showError(node, new Error('Empty Mermaid source.'))
            continue
        }
        loadPele()
            .then(({ mount }) => {
                if (!node.isConnected || !node.dataset.rendered) return
                node.replaceChildren()
                const instance = mount(node, source)
                if (instance) mounted.set(node, instance)
            })
            .catch(error => {
                if (!node.isConnected) return
                showError(node, error)
            })
    }
}
