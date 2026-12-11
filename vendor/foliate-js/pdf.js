const pdfjsPath = path => new URL(`vendor/pdfjs/${path}`, import.meta.url).toString()

import './vendor/pdfjs/pdf.mjs'
const pdfjsLib = globalThis.pdfjsLib
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsPath('pdf.worker.mjs')

const makeTOCItem = item => ({
    label: item.title,
    href: JSON.stringify(item.dest),
    subitems: item.items.length ? item.items.map(makeTOCItem) : null,
})

export const makePDF = async file => {
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    transport.requestDataRange = (begin, end) => {
        file.slice(begin, end).arrayBuffer().then(chunk => {
            transport.onDataRange(begin, chunk)
        })
    }
    const pdf = await pdfjsLib.getDocument({
        range: transport,
        cMapUrl: pdfjsPath('cmaps/'),
        standardFontDataUrl: pdfjsPath('standard_fonts/'),
        isEvalSupported: false,
    }).promise

    // Page geometry, cached at scale 1. Width/height already account for
    // page rotation (PDF.js swaps them for 90/270 degree viewports).
    const dimsCache = new Map()
    const getPageDims = async index => {
        const cached = dimsCache.get(index)
        if (cached) return cached
        const page = await pdf.getPage(index + 1)
        const viewport = page.getViewport({ scale: 1 })
        const dims = {
            width: viewport.width,
            height: viewport.height,
            rotation: viewport.rotation,
            // /UserUnit scales the default user space. The viewport above
            // already includes it; the text/annotation layers need the
            // factor separately for their --total-scale-factor.
            userUnit: page.userUnit || 1,
        }
        dimsCache.set(index, dims)
        return dims
    }

    // Resolve an explicit destination (array) or a named destination
    // (string) to a zero-based page index. Returns null when unresolvable.
    const resolveDestination = async destInput => {
        let parsed = destInput
        if (typeof parsed === 'string') {
            try { parsed = JSON.parse(parsed) } catch { /* named destination */ }
        }
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        if (!Array.isArray(dest) || !dest.length) return null
        try {
            const index = await pdf.getPageIndex(dest[0])
            return { index, dest }
        } catch {
            return null
        }
    }

    const book = {
        isPDF: true,
        pageCount: pdf.numPages,
        // The PDFDocumentProxy. PdfPageStack renders pages from this in the
        // main document; there is no per-page document or iframe anymore.
        pdf,
        // Zero-based book index, matching `sections` (pdf.getPage is 1-based).
        getPage: index => pdf.getPage(index + 1),
        getPageDims,
        resolveDestination,
        // PDFs are read one page at a time. `spread: 'none'` also keeps the
        // paginated fallback from silently becoming a two-page spread.
        rendition: { layout: 'pre-paginated', spread: 'none' },
    }

    const { metadata, info } = await pdf.getMetadata() ?? {}
    // TODO: for better results, parse `metadata.getRaw()`
    book.metadata = {
        title: metadata?.get('dc:title') ?? info?.Title,
        author: metadata?.get('dc:creator') ?? info?.Author,
        contributor: metadata?.get('dc:contributor'),
        description: metadata?.get('dc:description') ?? info?.Subject,
        language: metadata?.get('dc:language'),
        publisher: metadata?.get('dc:publisher'),
        subject: metadata?.get('dc:subject'),
        identifier: metadata?.get('dc:identifier'),
        source: metadata?.get('dc:source'),
        rights: metadata?.get('dc:rights'),
    }

    const outline = await pdf.getOutline()
    book.toc = outline?.map(makeTOCItem)

    // Geometry stubs only. foliate-view uses these for section progress and
    // TOC grouping; PdfPageStack owns actual rendering and replaces `size`
    // with aspect-derived values as real page dimensions are discovered.
    // There is deliberately no section `load()`/`createDocument()` path:
    // pages are no longer HTML documents (and never blob: iframes).
    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
        id: i,
        size: 1000,
    }))
    book.isExternal = uri => /^\w+:/i.test(uri)
    book.resolveHref = async href => {
        const resolved = await resolveDestination(href)
        return resolved ? { index: resolved.index } : { index: 0 }
    }
    book.splitTOCHref = async href => {
        const resolved = await resolveDestination(href)
        return resolved ? [resolved.index, null] : [0, null]
    }
    book.getTOCFragment = doc => doc.documentElement
    // Library covers still need a bitmap of page 1; this is a plain image
    // blob, unrelated to the old per-page HTML rendering path.
    book.getCover = async () => {
        const page = await pdf.getPage(1)
        const viewport = page.getViewport({ scale: 1 })
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        await page.render({
            canvasContext: canvas.getContext('2d'),
            viewport,
        }).promise
        return new Promise(resolve => canvas.toBlob(resolve))
    }
    book.destroy = () => pdf.destroy()
    return book
}
