import { Overlayer } from '../vendor/foliate-js/overlayer.js'
import { buildBookCSS, HIGHLIGHT_COLORS, WIDTH_PRESETS } from './themes.js'

const PDF_WIDTH_PRESETS = {
    narrow: '720px',
    medium: '980px',
    wide: '1240px',
}

// Most-recently-unloaded section iframes kept detached for reuse.
// Pooled entries skip section.unload() (and its loader refcount drop)
// until evicted beyond this size; see #poolPut.
const POOLED_SECTION_IFRAMES = 3

const debounce = (fn, wait = 120) => {
    let t
    return (...args) => {
        clearTimeout(t)
        t = setTimeout(() => fn(...args), wait)
    }
}

export class ContinuousScroller {
    #container
    #view
    #callbacks
    #settings
    #sections = [] // [{ bookIndex, section, wrapper, frameWrap, iframe, doc, overlayer, resizeObs, loaded, loadingPromise, size, startFrac, endFrac }]
    #sectionByBookIndex = new Map()
    #observer = null
    #scrollHandler = null
    #isProgrammaticScroll = false
    #currentBookIndex = 0
    #currentCfi = null
    #destroyed = false
    // Section loads are capped: every load builds an iframe and parses a
    // full chapter, so unbounded observer-driven loads saturate the
    // main thread in bursts. At most 2 in flight, queued FIFO.
    #inFlightLoads = 0
    #loadQueue = []
    // Cached wrapper offsetTops, aligned with #sections. Rebuilt lazily
    // after a first height measurement and delta-shifted by
    // #noteHeight when a known section height changes, so scroll
    // progress does not re-read offsetTop for every section per emit.
    #prefixTops = null
    // Detached iframes retained for reuse, keyed by bookIndex in LRU
    // (insertion) order. Entries keep iframe/doc/overlayer/src and
    // their loader ref while pooled; loaded=false marks them inactive.
    #iframePool = new Map()
    // Section position of the last exact-CFI emit (see
    // #emitProgressFromScroll); -1 forces an exact computation.
    #lastCfiPos = -1
    #progressSettleTimer = null

    constructor(containerEl, view, settings, callbacks) {
        this.#container = containerEl
        this.#view = view
        this.#settings = settings
        this.#callbacks = callbacks
    }

    get currentBookIndex() {
        return this.#currentBookIndex
    }

    get currentCfi() {
        return this.#currentCfi
    }

    async open(startTarget = null) {
        const book = this.#view.book
        const isPdf = !!book.isPDF
        this.#container.classList.toggle('is-pdf', isPdf)
        const linearSections = []
        let totalSize = 0
        book.sections.forEach((section, bookIndex) => {
            if (section.linear === 'no') return
            const size = Math.max(section.size || 1000, 500)
            linearSections.push({ bookIndex, section, size })
            totalSize += size
        })

        // Compute normalized fraction ranges per section
        let acc = 0
        this.#container.replaceChildren()
        this.#prefixTops = null
        this.#lastCfiPos = -1
        const inner = document.createElement('div')
        inner.className = 'cscroll-column'
        this.#applyColumnWidth(inner)
        this.#container.append(inner)

        this.#sections = linearSections.map((item, pos) => {
            const startFrac = totalSize ? acc / totalSize : 0
            acc += item.size
            const endFrac = totalSize ? acc / totalSize : 1

            const wrapper = document.createElement('section')
            wrapper.className = 'cscroll-section'
            wrapper.dataset.bookIndex = String(item.bookIndex)

            if (pos > 0 && !isPdf) {
                const divider = document.createElement('div')
                divider.className = 'cscroll-divider'
                wrapper.append(divider)
            }

            const frameWrap = document.createElement('div')
            frameWrap.className = 'cscroll-frame-wrap'
            // Reasonable placeholder height scaled lightly by byte size before lazy load
            const estHeight = Math.max(420, Math.min(2600, Math.round(item.size * 0.12)))
            frameWrap.style.minHeight = `${estHeight}px`
            wrapper.append(frameWrap)

            inner.append(wrapper)

            const entry = {
                bookIndex: item.bookIndex,
                pos,
                section: item.section,
                wrapper,
                frameWrap,
                iframe: null,
                doc: null,
                overlayer: null,
                resizeObs: null,
                loaded: false,
                loadingPromise: null,
                size: item.size,
                startFrac,
                endFrac,
                // Last rendered iframe height (reserved minHeight while
                // unloaded/pooled); null until first measured.
                lastH: null,
                heightRaf: 0,
                styleRaf: 0,
                // src/pdfOnZoom from section.load(), retained while pooled
                // so reuse does not re-load (extra loader ref) the section.
                src: null,
                pdfOnZoom: null,
                // True between section.load() and the matching
                // section.unload(); guards exactly-one release.
                refHeld: false,
                // Near-viewport (wanted) flag: set by the observer from
                // intersection, and by programmatic navigation (open /
                // goTo) for entries they load directly. Queued loads for
                // entries that scrolled out of the margin are skipped
                // instead of parsing a chapter nobody is looking at.
                nearViewport: false,
            }
            this.#sectionByBookIndex.set(item.bookIndex, entry)
            return entry
        })

        // Lazy load nearby sections as user scrolls
        this.#observer = new IntersectionObserver(entries => {
            for (const io of entries) {
                const idx = parseInt(io.target.dataset.bookIndex, 10)
                const sec = this.#sectionByBookIndex.get(idx)
                if (!sec) continue
                if (!io.isIntersecting) {
                    sec.nearViewport = false
                    // Keep only nearby sections alive (PDF canvases are
                    // the extreme case, but a long EPUB otherwise grows
                    // DOM/iframe count without bound and slows down the
                    // longer you scroll). Reserved height keeps scroll
                    // position stable; highlights redraw on reload via
                    // onSectionReady.
                    this.#unloadSection(sec)
                    continue
                }
                sec.nearViewport = true
                if (!sec.loaded && !sec.loadingPromise) {
                    this.#loadSection(sec)
                }
            }
        }, {
            root: this.#container,
            rootMargin: '1400px 0px',
            threshold: 0,
        })

        for (const sec of this.#sections) {
            this.#observer.observe(sec.wrapper)
        }

        // Scroll tracking
        const reportScroll = debounce(() => {
            if (this.#destroyed || this.#isProgrammaticScroll) return
            this.#emitProgressFromScroll()
        }, 90)
        this.#scrollHandler = () => {
            if (this.#destroyed) return
            this.#callbacks.onScrollStart?.()
            reportScroll()
            // Exact CFI is only worth its cost on a section change or
            // once scrolling settles (350ms quiet); debounced emits in
            // between carry fraction + the last exact CFI.
            clearTimeout(this.#progressSettleTimer)
            this.#progressSettleTimer = setTimeout(() => {
                this.#progressSettleTimer = null
                if (this.#destroyed || this.#isProgrammaticScroll) return
                this.#emitProgressFromScroll(true)
            }, 350)
        }
        this.#container.addEventListener('scroll', this.#scrollHandler, { passive: true })

        // Navigate to starting target or first section
        if (startTarget != null) {
            await this.goTo(startTarget, false)
        } else if (this.#sections.length) {
            // Programmatic initial loads are wanted even though the
            // observer may not have reported intersection yet.
            this.#sections[0].nearViewport = true
            if (this.#sections[1]) this.#sections[1].nearViewport = true
            await this.#loadSection(this.#sections[0])
            if (this.#sections[1]) this.#loadSection(this.#sections[1])
            this.#emitProgressFromScroll(true)
        }
    }

    #applyColumnWidth(columnEl) {
        if (this.#view.book?.isPDF) {
            columnEl.style.maxWidth = PDF_WIDTH_PRESETS[this.#settings.pdfPageWidth]
                || PDF_WIDTH_PRESETS.medium
            return
        }
        const preset = WIDTH_PRESETS[this.#settings.pageWidth] || WIDTH_PRESETS.medium
        columnEl.style.maxWidth = preset.maxInline
    }

    #makeIframeCSS() {
        if (this.#view.book?.isPDF) {
            // The PDF section brings its own text-layer/annotation-layer CSS.
            // Only kill the document chrome so the page can fill the frame.
            return `
                html, body {
                    margin: 0 !important;
                    padding: 0 !important;
                    overflow: hidden !important;
                    background: #fff !important;
                }
                #canvas { line-height: 0; }
            `
        }
        return `
            ${buildBookCSS(this.#settings)}
            html, body {
                margin: 0 !important;
                padding: 0 !important;
                overflow: hidden !important;
                height: auto !important;
                min-height: 0 !important;
            }
            body {
                padding: 8px 0 24px !important;
            }
        `
    }

    #loadSection(entry) {
        if (entry.loaded) return Promise.resolve(entry)
        if (entry.loadingPromise) return entry.loadingPromise
        if (entry.queuePromise) return entry.queuePromise
        // Assign BEFORE pumping: the pump runs synchronously inside the
        // Promise executor and clears queuePromise when it shifts the
        // entry — assigning after construction would resurrect a stale
        // resolved promise that blocks every later reload of the entry.
        let resolveQueue
        const promise = new Promise(resolve => { resolveQueue = resolve })
        entry.queuePromise = promise
        this.#loadQueue.push({ entry, resolve: resolveQueue })
        this.#pumpLoadQueue()
        return promise
    }

    #pumpLoadQueue() {
        while (this.#inFlightLoads < 2 && this.#loadQueue.length) {
            const { entry, resolve } = this.#loadQueue.shift()
            entry.queuePromise = null
            if (this.#destroyed || entry.loaded) { resolve(entry); continue }
            // Queue-skip: the section scrolled out of the margin while
            // waiting for a load slot. Resolve without loading; a later
            // intersecting report re-queues it via #loadSection.
            if (!entry.nearViewport) { resolve(entry); continue }
            this.#inFlightLoads++
            this.#loadSectionNow(entry).then(done => {
                this.#inFlightLoads--
                this.#pumpLoadQueue()
                resolve(done || entry)
            }).catch(() => {
                this.#inFlightLoads--
                this.#pumpLoadQueue()
                resolve(entry)
            })
        }
    }

    // Resolve on iframe load OR error: a failed blob fetch must not
    // hang the load queue forever waiting for a load that never comes.
    // cancel() removes both listeners (e.g. pooled fast-restore wins
    // the race without any navigation happening).
    #waitIframeSettled(iframe) {
        let onEvent
        const promise = new Promise(resolve => {
            onEvent = () => resolve()
            iframe.addEventListener('load', onEvent, { once: true })
            iframe.addEventListener('error', onEvent, { once: true })
        })
        return {
            promise,
            cancel: () => {
                iframe.removeEventListener('load', onEvent)
                iframe.removeEventListener('error', onEvent)
            },
        }
    }

    async #loadSectionNow(entry) {
        if (entry.loaded) return entry
        if (entry.loadingPromise) return entry.loadingPromise

        entry.loadingPromise = (async () => {
            let ro
            try {
                let iframe = null
                let doc = null
                let pdfOnZoom = entry.pdfOnZoom || null
                // True only when the pooled iframe's browsing context
                // survived detach: its doc, overlayer and iframe event
                // listeners are still valid, so setup below is skipped.
                let fastRestore = false

                if (this.#iframePool.get(entry.bookIndex) === entry && entry.iframe && entry.src) {
                    // Pooled reuse: do NOT call section.load() again. The
                    // pooled entry still holds the loader refcount
                    // (section.unload() was skipped while pooled), so a
                    // second load() would leak a ref per reload cycle.
                    this.#iframePool.delete(entry.bookIndex)
                    iframe = entry.iframe
                    if (entry.lastH != null) iframe.style.height = `${entry.lastH}px`
                    const staleDoc = entry.doc
                    const settled = this.#waitIframeSettled(iframe)
                    entry.frameWrap.replaceChildren(iframe)
                    entry.frameWrap.style.minHeight = '0'
                    if (staleDoc && iframe.contentDocument === staleDoc) {
                        // Context survived detach: no navigation will fire,
                        // so waiting for load would hang. Fast-restore on
                        // the same doc regardless of doc.body (style/RO
                        // setup below tolerates a missing body). Cancel
                        // the settle wait so its listeners do not linger.
                        settled.cancel()
                        doc = staleDoc
                        fastRestore = true
                    } else if (staleDoc) {
                        // Race the load/error settle against the retained
                        // context becoming visible as the same document
                        // (contentDocument can lag the reinsertion).
                        let loadFired = false
                        settled.promise.then(() => { loadFired = true })
                        await Promise.race([
                            settled.promise,
                            (async () => {
                                while (!loadFired && !this.#destroyed && iframe.contentDocument !== staleDoc) {
                                    await new Promise(r => setTimeout(r, 16))
                                }
                            })(),
                        ])
                        settled.cancel()
                        if (iframe.contentDocument === staleDoc) {
                            doc = staleDoc
                            fastRestore = true
                        } else {
                            // Context discarded on detach (Chrome):
                            // reinsertion reloaded the retained src into
                            // a fresh document, wired up below on this node.
                            doc = iframe.contentDocument
                        }
                    } else {
                        await settled.promise
                        settled.cancel()
                        doc = iframe.contentDocument
                    }
                } else {
                    const srcOption = await entry.section.load()
                    if (srcOption) entry.refHeld = true
                    // Recheck after the await: destroyed, or the section
                    // scrolled out of the near margin while load() was
                    // in flight. Release the loader ref load() just took
                    // and bail before creating/parsing an iframe.
                    if (this.#destroyed || !entry.nearViewport) {
                        this.#releaseSectionRef(entry)
                        return entry
                    }
                    if (!srcOption) return entry
                    const src = typeof srcOption === 'string' ? srcOption : srcOption.src
                    pdfOnZoom = typeof srcOption === 'object' ? srcOption.onZoom : null
                    if (!src) {
                        this.#releaseSectionRef(entry)
                        return entry
                    }
                    entry.src = src
                    entry.pdfOnZoom = pdfOnZoom

                    iframe = document.createElement('iframe')
                    iframe.className = 'cscroll-iframe'
                    iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
                    iframe.setAttribute('scrolling', 'no')
                    iframe.style.width = '100%'
                    iframe.style.border = '0'
                    iframe.style.display = 'block'

                    const settled = this.#waitIframeSettled(iframe)
                    iframe.src = src
                    entry.frameWrap.replaceChildren(iframe)
                    await settled.promise
                    settled.cancel()
                    doc = iframe.contentDocument
                }

                // The nearViewport check catches pooled restores abandoned
                // while awaiting the iframe settle (fresh loads already
                // bailed after section.load() above).
                if (this.#destroyed || !doc || !entry.nearViewport) {
                    this.#dropPooledRefs(entry)
                    return entry
                }

                entry.iframe = iframe
                entry.doc = doc
                entry.loaded = true

                if (fastRestore) {
                    // Doc survived detach: keep the existing style element
                    // and overlayer, but refresh the stylesheet — settings
                    // may have changed while pooled (updateStyles skips
                    // unloaded sections).
                    // Mirror updateStyles: create the style element if
                    // the surviving doc somehow lost it.
                    let styleEl = doc.querySelector('style[data-folio-style]')
                    if (!styleEl) {
                        styleEl = doc.createElement('style')
                        styleEl.dataset.folioStyle = 'true'
                        doc.head?.append(styleEl)
                    }
                    styleEl.textContent = this.#makeIframeCSS()
                } else {
                    // Inject styles
                    const styleEl = doc.createElement('style')
                    styleEl.dataset.folioStyle = 'true'
                    styleEl.textContent = this.#makeIframeCSS()
                    doc.head?.append(styleEl)

                    // Setup Overlayer for highlights
                    const overlayer = new Overlayer()
                    doc.documentElement.style.position = 'relative'
                    doc.body?.append(overlayer.element)
                    entry.overlayer = overlayer
                }

                if (pdfOnZoom) {
                    // PDF sections are one-page documents. Render each at the
                    // exact CSS width of the column (times devicePixelRatio), so
                    // the bitmap is never stretched after rendering. The page
                    // height follows the PDF's own aspect ratio.
                    const viewportMeta = doc.querySelector('meta[name="viewport"]')?.content || ''
                    const pageWidth = parseFloat(viewportMeta.match(/width=([\d.]+)/)?.[1] || '612')
                    const pageHeight = parseFloat(viewportMeta.match(/height=([\d.]+)/)?.[1] || '792')
                    let lastWidth = 0
                    let lastDpr = 0
                    let rendering = false
                    const renderPdf = async () => {
                        if (this.#destroyed || rendering) return
                        const width = Math.max(240, entry.frameWrap.clientWidth || this.#container.clientWidth - 40)
                        const dpr = devicePixelRatio || 1
                        if (Math.abs(width - lastWidth) < 0.5 && dpr === lastDpr) return
                        rendering = true
                        lastWidth = width
                        lastDpr = dpr
                        const scale = width / pageWidth
                        entry.frameWrap.style.minHeight = `${Math.round(pageHeight * scale)}px`
                        try {
                            await pdfOnZoom({ doc, scale })
                            if (this.#destroyed || !entry.loaded || entry.iframe !== iframe) return
                            iframe.style.height = `${Math.round(pageHeight * scale)}px`
                            entry.frameWrap.style.minHeight = '0'
                            entry.lastH = Math.round(pageHeight * scale)
                            // PDF heights come from frameWrap width, not
                            // doc scrollHeight: rebuild tops lazily.
                            this.#prefixTops = null
                            entry.overlayer?.redraw()
                        } finally {
                            rendering = false
                        }
                    }
                    ro = new ResizeObserver(() => {
                        renderPdf().catch(err =>
                            console.warn(`PDF resize failed for section ${entry.bookIndex}`, err))
                    })
                    ro.observe(entry.frameWrap)
                    await new Promise(r => requestAnimationFrame(r))
                    await renderPdf()
                } else {
                    // Height sync helper for reflowable HTML sections.
                    // Coalesced to one rAF per section (#scheduleSyncHeight)
                    // and observing body only: observing documentElement
                    // re-triggers on our own iframe-height writes (the
                    // html box follows the iframe content height), a
                    // feedback loop of redundant sync/redraw passes.
                    const syncHeight = () => this.#scheduleSyncHeight(entry, iframe, doc)

                    syncHeight()
                    doc.fonts?.ready?.then(() => syncHeight())
                    ro = new ResizeObserver(() => syncHeight())
                    if (doc.body) ro.observe(doc.body)
                    // Fast-restore can resurrect a same doc whose body is
                    // not materialized yet; observing documentElement is
                    // the fallback (feedback-loop risk above only applies
                    // while body exists to observe instead).
                    else if (doc.documentElement) ro.observe(doc.documentElement)
                }
                // Recheck before publishing ro: an unload/destroy during
                // the PDF await above supersedes this load. Publishing
                // would leak the observer on a pooled/unloaded entry
                // (entry.resizeObs is the only disconnect path).
                if (this.#destroyed || !entry.loaded || entry.iframe !== iframe) {
                    ro?.disconnect()
                    this.#dropPooledRefs(entry)
                    return entry
                }
                entry.resizeObs = ro

                // Bind interactions inside iframe. On a fast restore the
                // doc listeners from the first load are still attached;
                // binding again would double-fire every handler.
                if (!fastRestore) this.#bindIframeEvents(entry)

                // Draw saved highlights for this section
                this.#callbacks.onSectionReady?.(entry.bookIndex)

                return entry
            } catch (err) {
                console.warn(`ContinuousScroller failed to load section ${entry.bookIndex}`, err)
                ro?.disconnect()
                if (entry.resizeObs === ro) entry.resizeObs = null
                if (!entry.loaded) this.#dropPooledRefs(entry)
                return entry
            }
        })()

        const loadPromise = entry.loadingPromise
        loadPromise.finally(() => {
            if (entry.loadingPromise === loadPromise) entry.loadingPromise = null
        })
        return loadPromise
    }

    // foliate's Loader refcounts each section's blob assets;
    // section.unload() decrements (and revokes at zero). Refcounts may
    // be imperfect for shared assets, so guard the call and track held
    // state ourselves: exactly one unload per load, never two.
    #releaseSectionRef(entry) {
        if (!entry.refHeld) return
        entry.refHeld = false
        try {
            entry.section?.unload?.()
        } catch (err) {
            console.warn(`ContinuousScroller failed to unload section ${entry.bookIndex}`, err)
        }
    }

    // Release the loader ref and forget iframe/doc/src. Restores the
    // reserved frame height first so dropping refs never leaves a
    // zombie iframe in frameWrap or a collapsed wrapper behind.
    #dropPooledRefs(entry) {
        entry.resizeObs?.disconnect()
        entry.resizeObs = null
        this.#cancelSectionRafs(entry)
        this.#iframePool.delete(entry.bookIndex)
        // Detach any iframe still in frameWrap (fresh-load failures
        // append the node before entry.iframe is assigned, so this
        // cannot rely on entry.iframe) and restore the reserved
        // minHeight BEFORE lastH is forgotten below, keeping wrapper
        // height / prefix tops honest. frameWrap holds only the iframe.
        const reserved = entry.lastH != null
            ? Math.max(120, Math.round(entry.lastH))
            : Math.max(120, Math.round(
                parseFloat(entry.frameWrap.style.minHeight)
                || entry.frameWrap.offsetHeight
                || 120))
        entry.frameWrap.replaceChildren()
        entry.frameWrap.style.minHeight = `${reserved}px`
        this.#noteHeight(entry, reserved)
        this.#releaseSectionRef(entry)
        entry.iframe = null
        entry.doc = null
        entry.overlayer = null
        entry.src = null
        entry.pdfOnZoom = null
        entry.lastH = null
    }

    #poolPut(entry) {
        this.#iframePool.delete(entry.bookIndex)
        this.#iframePool.set(entry.bookIndex, entry)
        while (this.#iframePool.size > POOLED_SECTION_IFRAMES) {
            const [oldKey, old] = this.#iframePool.entries().next().value
            this.#iframePool.delete(oldKey)
            // Evicted beyond the pool: only now section.unload() runs
            // (dropping the Loader ref) and the detached iframe is freed.
            this.#dropPooledRefs(old)
        }
    }

    // Record a section's rendered height and keep #prefixTops honest.
    // A first measurement (placeholder -> real height, or after pool
    // eviction reset it to null) dirties the cache for a lazy rebuild;
    // later changes delta-shift every top below this section — the
    // wrapper height tracks the iframe height while loaded and the
    // reserved minHeight while pooled, so the delta is exact.
    #noteHeight(entry, h) {
        const prev = entry.lastH
        entry.lastH = h
        if (prev == null) {
            this.#prefixTops = null
            return
        }
        const delta = h - prev
        if (delta && this.#prefixTops) {
            for (let i = entry.pos + 1; i < this.#prefixTops.length; i++) {
                this.#prefixTops[i] += delta
            }
        }
    }

    // Write a new iframe height. Returns false (and writes/redraws
    // nothing) when the height is unchanged.
    #applyHeight(entry, iframe, h) {
        if (entry.lastH === h) return false
        iframe.style.height = `${h}px`
        entry.frameWrap.style.minHeight = '0'
        this.#noteHeight(entry, h)
        entry.overlayer?.redraw()
        return true
    }

    #scheduleSyncHeight(entry, iframe, doc) {
        if (this.#destroyed || entry.heightRaf) return
        entry.heightRaf = requestAnimationFrame(() => {
            entry.heightRaf = 0
            if (this.#destroyed || !entry.loaded || entry.iframe !== iframe || entry.doc !== doc) return
            const h = Math.max(
                doc.documentElement?.scrollHeight || 0,
                doc.body?.scrollHeight || 0,
                120
            )
            this.#applyHeight(entry, iframe, h)
        })
    }

    #cancelSectionRafs(entry) {
        if (entry.heightRaf) cancelAnimationFrame(entry.heightRaf)
        if (entry.styleRaf) cancelAnimationFrame(entry.styleRaf)
        entry.heightRaf = 0
        entry.styleRaf = 0
    }

    #unloadSection(entry) {
        if (!entry.loaded) return
        const h = entry.iframe?.getBoundingClientRect().height || entry.frameWrap.offsetHeight
        this.#cancelSectionRafs(entry)
        entry.resizeObs?.disconnect()
        entry.resizeObs = null
        // Detach into the reuse pool instead of dropping the iframe
        // outright: pooled entries skip section.unload() (loader ref
        // kept, blob URL stays valid) until evicted beyond the pool.
        // The reserved height keeps the wrapper height — and therefore
        // every prefix top below it — stable while detached.
        entry.frameWrap.replaceChildren()
        const reserved = Math.max(120, Math.round(h))
        entry.frameWrap.style.minHeight = `${reserved}px`
        this.#noteHeight(entry, reserved)
        entry.loaded = false
        entry.loadingPromise = null
        entry.queuePromise = null
        this.#poolPut(entry)
    }

    #bindIframeEvents(entry) {
        const { doc, bookIndex, overlayer } = entry
        const { book } = this.#view

        doc.addEventListener('keydown', e => this.#callbacks.onKeydown?.(e))

        // Link & footnote clicks
        doc.addEventListener('click', e => {
            const a = e.target.closest('a[href]')
            if (a) {
                e.preventDefault()
                const href_ = a.getAttribute('href')
                const href = entry.section?.resolveHref?.(href_) ?? href_
                if (book?.isExternal?.(href)) {
                    if (confirm(`Open external link?\n${href_}`)) {
                        window.open(href_, '_blank', 'noopener,noreferrer')
                    }
                } else {
                    const handled = this.#callbacks.onInternalLink?.({ a, href })
                    if (!handled) this.goTo(href)
                }
                return
            }

            // Existing highlight click
            const [hitKey, hitRange] = overlayer.hitTest(e)
            if (hitKey) {
                this.#callbacks.onShowAnnotation?.(hitKey, hitRange, doc)
                return
            }

            // General page click (close popovers or toggle focus)
            const sel = doc.getSelection()
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return
            this.#callbacks.onPageClick?.(e)
        })

        // Text selection
        const onSelectEnd = () => {
            requestAnimationFrame(() => {
                const sel = doc.getSelection()
                if (!sel || sel.isCollapsed || !sel.rangeCount) {
                    this.#callbacks.onSelectionCleared?.()
                    return
                }
                const text = sel.toString().replace(/\s+/g, ' ').trim()
                if (!text) {
                    this.#callbacks.onSelectionCleared?.()
                    return
                }
                const range = sel.getRangeAt(0).cloneRange()
                const cfi = this.#view.getCFI(bookIndex, range)
                if (cfi) {
                    this.#callbacks.onSelection?.({ text, cfi, range, doc, index: bookIndex })
                }
            })
        }
        doc.addEventListener('mouseup', onSelectEnd)
        doc.addEventListener('touchend', () => setTimeout(onSelectEnd, 60))

        doc.addEventListener('contextmenu', e => {
            const sel = doc.getSelection()
            const text = sel?.toString().replace(/\s+/g, ' ').trim() || ''
            if (!sel || sel.isCollapsed || !text) return
            e.preventDefault()
            requestAnimationFrame(() => {
                const current = doc.getSelection()
                if (!current || current.isCollapsed) return
                const range = current.getRangeAt(0).cloneRange()
                const cfi = this.#view.getCFI(bookIndex, range)
                if (cfi) this.#callbacks.onSelection?.({
                    text: current.toString().replace(/\s+/g, ' ').trim(),
                    cfi, range, doc, index: bookIndex,
                })
            })
        })

        doc.addEventListener('pointermove', e => {
            if (e.pointerType === 'touch') return
            const rect = entry.iframe?.getBoundingClientRect()
            if (!rect) return
            const viewportY = rect.top + e.clientY
            this.#callbacks.onHeaderHover?.(viewportY <= 58)
            this.#callbacks.onDockHover?.(viewportY >= window.innerHeight - 64)
        }, { passive: true })
    }

    updateStyles(settings) {
        this.#settings = settings
        const col = this.#container.querySelector('.cscroll-column')
        if (col) this.#applyColumnWidth(col)
        // Column width / typography changes shift many section heights
        // at once; dirty the tops for one accurate rebuild on the next
        // emit instead of trusting per-section deltas through the change.
        this.#prefixTops = null

        // PDF pages are re-rendered by their own ResizeObserver; rebuilding
        // their height from scrollHeight would use pre-DPR layout pixels.
        if (this.#view.book?.isPDF) return

        const css = this.#makeIframeCSS()
        for (const entry of this.#sections) {
            if (!entry.loaded || !entry.doc) continue
            let styleEl = entry.doc.querySelector('style[data-folio-style]')
            if (!styleEl) {
                styleEl = entry.doc.createElement('style')
                styleEl.dataset.folioStyle = 'true'
                entry.doc.head?.append(styleEl)
            }
            styleEl.textContent = css
            // Coalesce per section: repeated settings changes before
            // the next frame must not queue a height sync + redraw
            // per call. A pending frame measures with the latest CSS.
            if (entry.styleRaf) continue
            const docAt = entry.doc
            const iframeAt = entry.iframe
            entry.styleRaf = requestAnimationFrame(() => {
                entry.styleRaf = 0
                if (this.#destroyed || !entry.loaded || entry.doc !== docAt || entry.iframe !== iframeAt) return
                const h = Math.max(
                    docAt.documentElement?.scrollHeight || 0,
                    docAt.body?.scrollHeight || 0,
                    120
                )
                // #applyHeight skips write/redraw when unchanged; force
                // one redraw then, since the style change may have moved
                // highlights within the same total height.
                if (!this.#applyHeight(entry, iframeAt, h)) entry.overlayer?.redraw()
            })
        }
    }

    async goTo(target, smooth = false) {
        const resolved = await this.#view.resolveNavigation(target)
        if (!resolved) return
        const entry = this.#sectionByBookIndex.get(resolved.index) || this.#sections[0]
        if (!entry) return

        this.#isProgrammaticScroll = true
        try {
            // Programmatic loads bypass the observer's near-viewport
            // gate: mark wanted so the queue pump / post-load recheck
            // do not skip the very section being navigated to.
            entry.nearViewport = true
            await this.#loadSection(entry)
            // Preload adjacent sections so scrolling immediately works in both directions
            const pos = entry.pos
            if (pos > 0) {
                this.#sections[pos - 1].nearViewport = true
                this.#loadSection(this.#sections[pos - 1])
            }
            if (pos < this.#sections.length - 1) {
                this.#sections[pos + 1].nearViewport = true
                this.#loadSection(this.#sections[pos + 1])
            }

            // Wait a frame for iframe height to settle
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))

            let extraOffset = 0
            if (typeof resolved.anchor === 'function' && entry.doc) {
                try {
                    const anchored = resolved.anchor(entry.doc)
                    if (anchored instanceof Range) {
                        const rect = anchored.getBoundingClientRect()
                        extraOffset = Math.max(0, rect.top - 48)
                    } else if (anchored && anchored.getBoundingClientRect) {
                        const rect = anchored.getBoundingClientRect()
                        extraOffset = Math.max(0, rect.top - 48)
                    }
                } catch {
                    // fallback to section top
                }
            } else if (typeof resolved.anchor === 'number') {
                extraOffset = resolved.anchor * (entry.iframe?.offsetHeight || 0)
            }

            const top = entry.wrapper.offsetTop + extraOffset
            this.#container.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' })
            this.#currentBookIndex = entry.bookIndex
        } finally {
            await new Promise(resolve => {
                setTimeout(() => {
                    this.#isProgrammaticScroll = false
                    if (!this.#destroyed) this.#emitProgressFromScroll(true)
                    resolve()
                }, smooth ? 380 : 100)
            })
        }
    }

    async goToFraction(frac) {
        const clamped = Math.max(0, Math.min(1, frac))
        const entry = this.#sections.find(s => clamped >= s.startFrac && clamped <= s.endFrac)
            || this.#sections[this.#sections.length - 1]
        if (!entry) return
        const span = Math.max(0.0001, entry.endFrac - entry.startFrac)
        const localFrac = Math.max(0, Math.min(1, (clamped - entry.startFrac) / span))

        this.#isProgrammaticScroll = true
        try {
            entry.nearViewport = true
            await this.#loadSection(entry)
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
            const top = entry.wrapper.offsetTop + localFrac * Math.max(0, entry.wrapper.offsetHeight - this.#container.clientHeight * 0.5)
            this.#container.scrollTo({ top: Math.max(0, top), behavior: 'auto' })
            this.#currentBookIndex = entry.bookIndex
        } finally {
            setTimeout(() => {
                this.#isProgrammaticScroll = false
                if (!this.#destroyed) this.#emitProgressFromScroll(true)
            }, 100)
        }
    }

    async addAnnotation(ann) {
        if (!ann?.cfi) return
        try {
            const resolved = await this.#view.resolveNavigation(ann.cfi)
            if (!resolved) return
            const entry = this.#sectionByBookIndex.get(resolved.index)
            if (!entry?.loaded || !entry.doc || !entry.overlayer) return
            const range = typeof resolved.anchor === 'function' ? resolved.anchor(entry.doc) : null
            if (!range) return
            const colorInfo = HIGHLIGHT_COLORS[ann.color] || HIGHLIGHT_COLORS.blue
            entry.overlayer.add(ann.cfi, range, Overlayer.highlight, { color: colorInfo.hex })
        } catch {
            // ignore unresolvable CFI
        }
    }

    deleteAnnotation(cfi) {
        for (const entry of this.#sections) {
            entry.overlayer?.remove(cfi)
        }
    }

    deselect() {
        for (const entry of this.#sections) {
            entry.doc?.defaultView?.getSelection()?.removeAllRanges()
        }
    }

    #rebuildPrefixTops() {
        this.#prefixTops = this.#sections.map(sec => sec.wrapper.offsetTop)
    }

    // settle=true requests a fresh exact CFI (see below); plain calls
    // are the debounced mid-scroll emits.
    #emitProgressFromScroll(settle = false) {
        if (!this.#sections.length) return
        const scrollTop = this.#container.scrollTop
        const probeY = scrollTop + 100

        if (!this.#prefixTops) this.#rebuildPrefixTops()
        // Binary search: last section whose cached top is at/above probe.
        let lo = 0
        let hi = this.#sections.length - 1
        let pos = 0
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            if (this.#prefixTops[mid] <= probeY) {
                pos = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        const active = this.#sections[pos]

        const height = Math.max(1, active.wrapper.offsetHeight)
        const localFrac = Math.max(0, Math.min(1, (probeY - this.#prefixTops[pos]) / height))
        const fraction = active.startFrac + localFrac * (active.endFrac - active.startFrac)

        this.#currentBookIndex = active.bookIndex
        // The reader persists whatever cfi we emit (lastCfi wins over
        // fraction on resume, and layout-switch resume reads
        // currentCfi), so never emit a section-start CFI over a good
        // exact one. Recompute exact only on a section change or a
        // settle emit (scroll quiet 350ms, or a programmatic landing);
        // in between reuse the last exact CFI for this section — the
        // fraction above still advances on every emit, and the settle
        // emit lands before the reader's 600ms progress-save debounce.
        const sectionChanged = pos !== this.#lastCfiPos
        let cfi
        if (settle || sectionChanged || this.#currentCfi == null) {
            let exact = null
            try {
                const iframe = active.iframe
                const frameRect = iframe?.getBoundingClientRect()
                if (frameRect && active.doc?.caretRangeFromPoint) {
                    const containerRect = this.#container.getBoundingClientRect()
                    const y = containerRect.top + 100 - frameRect.top
                    if (y >= 0 && y <= frameRect.height) {
                        const x = Math.max(4, Math.min(frameRect.width - 4, frameRect.width / 2))
                        const range = active.doc.caretRangeFromPoint(x, y)
                        if (range) exact = this.#view.getCFI(active.bookIndex, range)
                    }
                }
            } catch {
                // fall back below
            }
            if (exact) cfi = exact
            else if (!sectionChanged && this.#currentCfi) cfi = this.#currentCfi
            else cfi = active.section.cfi || this.#view.getCFI(active.bookIndex)
            // Only pin #lastCfiPos on a real exact CFI: if the section
            // was still loading (or caret lookup missed), leaving it
            // stale makes the next emit retry the exact computation
            // instead of reusing the section-start fallback forever.
            if (exact) this.#lastCfiPos = pos
        } else {
            cfi = this.#currentCfi
        }
        this.#currentCfi = cfi

        const progressInfo = this.#view.getProgressOf(active.bookIndex) || {}
        this.#callbacks.onRelocate?.({
            fraction: Math.max(0, Math.min(1, fraction)),
            tocItem: progressInfo.tocItem,
            pageItem: progressInfo.pageItem,
            cfi,
            index: active.bookIndex,
            sectionPos: pos,
            sectionCount: this.#sections.length,
        })
    }

    destroy() {
        this.#destroyed = true
        clearTimeout(this.#progressSettleTimer)
        this.#progressSettleTimer = null
        for (const { entry, resolve } of this.#loadQueue.splice(0)) {
            entry.queuePromise = null
            resolve(entry)
        }
        this.#observer?.disconnect()
        this.#observer = null
        if (this.#scrollHandler) {
            this.#container.removeEventListener('scroll', this.#scrollHandler)
            this.#scrollHandler = null
        }
        for (const entry of this.#sections) {
            this.#cancelSectionRafs(entry)
            entry.resizeObs?.disconnect()
            entry.resizeObs = null
            // Loaded sections release their loader ref now; pooled
            // (detached) sections are released via the pool drain
            // below. In-flight loads release via their destroyed
            // checks in #loadSectionNow. #releaseSectionRef's held
            // flag makes a double release impossible.
            if (entry.loaded) this.#releaseSectionRef(entry)
        }
        for (const entry of this.#iframePool.values()) {
            this.#releaseSectionRef(entry)
        }
        this.#iframePool.clear()
        this.#prefixTops = null
        this.#sections = []
        this.#sectionByBookIndex.clear()
        this.#container.replaceChildren()
    }
}
