import '../vendor/foliate-js/view.js'
import { Overlayer } from '../vendor/foliate-js/overlayer.js'
import { FootnoteHandler } from '../vendor/foliate-js/footnotes.js'
// Surfaces (PdfPageStack / ContinuousScroller) and the AI panel are
// dynamic-imported on first use: EPUB-only visits never pay for the PDF
// stack or the AI subtree, and vice versa.
import {
    THEMES, HIGHLIGHT_COLORS, FONTS, WIDTH_PRESETS,
    buildBookCSS, applyAppTheme, saveSettings,
} from './themes.js'
import {
    getBook, getAnnotations, saveAnnotation, deleteAnnotation, updateBookProgress, updateBookCover,
} from './db.js'
import {
    escapeHtml, debounce, uid, formatBytes, exportNotesMarkdown, stripHtmlTags,
    isPdfLocator, pdfLocatorPage,
} from './utils.js'

const percentFmt = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 0 })

const LEGACY_COLOR_MAP = { amber: 'gold', sage: 'green', sky: 'blue', rose: 'rose' }
const resolveHighlightColor = id => HIGHLIGHT_COLORS[id] || HIGHLIGHT_COLORS[LEGACY_COLOR_MAP[id]] || HIGHLIGHT_COLORS.blue

// Lookup card placement on wide screens. The card hangs off the bottom of the
// selection; when the selection has less room below than a readable card needs,
// it docks to the bottom edge of the viewport instead of shrinking to a sliver.
const LOOKUP_GAP = 8
const LOOKUP_PAD = 12
const LOOKUP_MIN_TOP = 56
const LOOKUP_MIN_ATTACHED = 200
const LOOKUP_MAX_HEIGHT = 540
const LOOKUP_MAX_VH = 0.62

const isBareChapterNumber = label => {
    const s = (label || '').trim()
    if (!s) return true
    return /^(?:chapter|ch\.?|part|section|book)?\s*(?:\d+|[ivxlcdm]+)\.?:?$/i.test(s)
}

// Display fraction down a page (0 top .. 1 bottom) for a PDF destination
// whose `top`/`left` are in unrotated user-space points. Mirrors the
// PdfPageStack #withDestOffset rotation table so TOC entries on rotated
// pages select the right chapter. `dims` are display dims from
// book.getPageDims() (already swapped for 90/270).
const pdfDestDisplayFraction = (dims, top, left) => {
    if (!dims) return 0
    const w = Number(dims.width) || 0
    const h = Number(dims.height) || 0
    if (!(w > 0 && h > 0)) return 0
    const rawRot = Number(dims.rotation) || 0
    const quarter = Math.abs(rawRot) <= 3
        ? ((Math.round(rawRot) % 4) + 4) % 4
        : ((Math.round(rawRot / 90) % 4) + 4) % 4
    const rot = quarter * 90
    const swapped = rot === 90 || rot === 270
    const unrotW = swapped ? h : w
    const unrotH = swapped ? w : h
    const t = typeof top === 'number' && Number.isFinite(top) ? top : null
    const l = typeof left === 'number' && Number.isFinite(left) ? left : null
    let frac = 0
    if (rot === 180) frac = t != null && unrotH > 0 ? 1 - t / unrotH : 0
    else if (rot === 90) frac = l != null && unrotW > 0 ? l / unrotW : 0
    else if (rot === 270) frac = l != null && unrotW > 0 ? 1 - l / unrotW : 0
    else frac = t != null && unrotH > 0 ? t / unrotH : 0
    return Math.max(0, Math.min(1, Number.isFinite(frac) ? frac : 0))
}

export class ReaderController {
    view = null
    surface = null
    aiPanel = null
    #epubAiContext = null
    // Alias: the active surface is a ContinuousScroller for EPUBs and a
    // PdfPageStack for PDFs; older callers used the name `scroller`.
    get scroller() { return this.surface }
    set scroller(v) { this.surface = v }
    bookRecord = null
    settings
    #callbacks
    #annotations = []
    #annotationsByCfi = new Map()
    #annotationsById = new Map()
    #activeSelection = null
    #activeAnnotation = null
    #currentLocation = null
    #currentChapter = null
    #tocEntriesByPage = new Map()
    #tocEntriesSorted = []
    #restoringLocation = false
    #footnoteHandler = new FootnoteHandler()
    #footnoteView = null
    #footnoteHref = null
    #searchToken = 0
    #tocAnchors = new Map()
    #tocFlat = []
    #tocRenderToken = 0
    #tocEnrichQueue = []
    #tocCurrentHref = null
    // 1-entry session cache of the last opened foliate book, keyed by
    // book id. foliate-view.close() destroys the renderer only, never
    // the book, so a closed book can be handed to the next view.open()
    // (which accepts a book object and skips makeBook). At most one
    // book stays alive this way: stashing/evicting destroys the
    // previous entry (incl. the PDF worker behind a PDF book).
    #bookCache = null
    // Monotonic open generation, bumped by open() and close(). Async
    // open steps capture it and bail when it no longer matches, so a
    // superseded open cannot finish wiring (or assign segments for)
    // a view that has already been replaced.
    #openGen = 0
    // True only between a successful open() tail and the next
    // close(). close() may stash the book into #bookCache only then:
    // a book from a failed or superseded open was never fully
    // operational and must not poison the session cache.
    #bookFullyOpen = false
    // Books that failed mid-open and were already destroyed; close()
    // must neither cache nor re-destroy them.
    #deadBooks = new WeakSet()
    // Books whose transformTarget already carries our 'data' listener;
    // a cached book re-opened in a new view must not stack another.
    #transformBoundBooks = new WeakSet()
    #segments = [] // [{ startFrac, endFrac, label, href, bookIndex }]
    #segmentsExact = []
    #chapters = []
    // Segment DOM nodes/fills cached at build time, plus the last
    // written width/class state per segment, so #updateProgressBars
    // neither re-queries the DOM nor rewrites unchanged values on
    // every relocate/drag event.
    #segNodes = []
    #segFills = []
    #segBarState = []
    #chapterMapAria = null
    #drawerOpen = false
    #activeTab = 'toc'
    #focusMode = false
    #headerScrollCleanup = null
    #lastScrollTop = 0
    #scrollMetrics = ''
    #headerTransitionUntil = 0
    #headerAutoHidden = false
    #headerHovering = false
    #headerHideTimer = null
    #dockHideTimer = null
    #dockHovering = false
    #dockHoldUntil = 0
    #ttsActive = false
    #ttsChunks = []
    #ttsIndex = 0
    #lookupToken = 0
    #lookupKind = ''
    #lookupQuery = ''
    #lookupAnchor = null
    #lookupFollowFrame = 0
    #annotationAnchorRect = null
    #annotationAnchorRange = null
    #coverObjectUrl = null
    // Static chrome elements consulted on scroll/relocate hot paths,
    // resolved once here instead of getElementById per event. The
    // elements are never replaced in the DOM (module scripts run
    // after parsing), so caching them is safe.
    #elReaderView = document.getElementById('reader-view')
    #elAppearancePop = document.getElementById('appearance-popover')
    #elSelectionPop = document.getElementById('selection-popover')
    #elAnnotationPop = document.getElementById('annotation-popover')
    #elLookupPop = document.getElementById('lookup-popover')
    #elFootnoteCard = document.getElementById('footnote-card')
    #elChapterMap = document.getElementById('chapter-map')
    // Open flags mirroring the selection/annotation popovers, set in
    // their show/open methods and cleared in hide. #onRelocate calls
    // hide on every relocation; with the popover closed the flag lets
    // hide early-return before any DOM lookup or write. (Every direct
    // #activeSelection assignment is immediately followed by
    // #showSelectionPopover, and #activeAnnotation is only set inside
    // #openAnnotationPopover, so flag-off implies nothing to clean.)
    #selectionPopOpen = false
    #annotationPopOpen = false
    #tocHighlightedEl = null
    #boundKeydown
    #boundDocClick
    #saveProgressDebounced

    constructor(settings, callbacks) {
        this.settings = settings
        this.#callbacks = callbacks
        this.#boundKeydown = this.#onKeydown.bind(this)
        this.#boundDocClick = this.#onGlobalClick.bind(this)
        this.#saveProgressDebounced = debounce(() => this.#persistProgress(), 600)

        this.#initStaticUI()
        this.#initFootnotes()
        // The panel binds its own buttons when constructed; the reader
        // owns the header button until then and constructs on first use.
        document.getElementById('ai-open-btn')?.addEventListener('click', async () => {
            const panel = await this.#ensureAiPanel()
            panel?.toggleDock()
        })
    }

    #aiPanelPromise = null
    #aiSyncedBook = null
    #aiSyncedSurface = null

    async #ensureAiPanel() {
        if (this.aiPanel) return this.aiPanel
        if (!this.#aiPanelPromise) {
            this.#aiPanelPromise = import('./ai/panel.js').then(({ AIPanel }) => {
                this.aiPanel = new AIPanel({
                    getSurface: () => this.surface,
                    getBook: () => this.bookRecord,
                    onToast: msg => this.#callbacks.onToast(msg),
                    getOverlayAI: () => !!this.settings.overlayAI,
                    bindOpenButton: false,
                })
                if (this.#aiSyncedBook) {
                    this.aiPanel.sync(this.#aiSyncedBook, this.#aiSyncedSurface)
                }
                return this.aiPanel
            }).catch(err => {
                console.warn('AI panel failed to load', err)
                this.#aiPanelPromise = null
                return null
            })
        }
        return this.#aiPanelPromise
    }

    // Record the AI context for the current book and forward to the panel
    // if it exists yet. The header button stays usable before the panel
    // module has ever loaded (click constructs it via #ensureAiPanel).
    #syncAiPanel(book, surface) {
        this.#aiSyncedBook = book || null
        this.#aiSyncedSurface = surface || null
        this.aiPanel?.sync(book, surface)
        if (!this.aiPanel) {
            const btn = document.getElementById('ai-open-btn')
            if (btn) btn.hidden = !book
        }
    }

    get isContinuousMode() {
        if (!this.surface) return false
        // PDFs always read as a continuous vertical stack of single pages.
        if (this.view?.book?.isPDF) return true
        return this.settings.layout === 'scrolled' && !this.view?.isFixedLayout
    }

    #initStaticUI() {
        const header = document.getElementById('reader-header')
        header?.addEventListener('pointerenter', () => this.#cancelHeaderHide())
        header?.addEventListener('pointerleave', () => this.#scheduleHeaderHide())

        document.getElementById('reader-view')?.addEventListener('pointermove', e => {
            if (e.pointerType === 'touch') return
            this.#onHeaderHover(e.clientY <= 58)
            this.#onDockHover(e.clientY >= window.innerHeight - 64)
        }, { passive: true })

        const dock = document.getElementById('bottom-dock')
        dock?.addEventListener('pointerenter', () => {
            this.#dockHovering = true
            this.#showDock()
        })
        dock?.addEventListener('pointerleave', () => {
            this.#dockHovering = false
            this.#scheduleDockHide()
        })
        dock?.addEventListener('click', () => {
            this.#showDock(3200)
        })

        // Header buttons
        document.getElementById('back-library-btn')?.addEventListener('click', () => {
            this.#callbacks.onCloseReader()
        })
        document.getElementById('drawer-toggle-btn')?.addEventListener('click', () => {
            this.toggleDrawer()
        })
        document.getElementById('drawer-close-btn')?.addEventListener('click', () => {
            this.closeDrawer()
        })
        document.getElementById('drawer-backdrop')?.addEventListener('click', () => {
            this.closeDrawer()
        })
        document.getElementById('history-back-btn')?.addEventListener('click', () => {
            this.view?.history.back()
        })
        document.getElementById('history-fwd-btn')?.addEventListener('click', () => {
            this.view?.history.forward()
        })
        document.getElementById('bookmark-btn')?.addEventListener('click', () => {
            this.#toggleBookmark()
        })
        document.getElementById('search-open-btn')?.addEventListener('click', () => {
            this.openDrawer('search')
        })
        document.getElementById('appearance-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#toggleAppearancePopover()
        })
        document.getElementById('book-info-btn')?.addEventListener('click', () => {
            this.#openBookInfoModal()
        })
        document.getElementById('fullscreen-btn')?.addEventListener('click', () => {
            this.#toggleFullscreen()
        })

        // Edge page turn buttons (paginated mode)
        document.getElementById('prev-page-btn')?.addEventListener('click', () => this.view?.goLeft())
        document.getElementById('next-page-btn')?.addEventListener('click', () => this.view?.goRight())

        // Bottom dock chapter prev/next buttons


        // Segmented chapter map interaction
        this.#initChapterMap()

        // Drawer tabs
        document.querySelectorAll('.drawer-tab').forEach(btn => {
            btn.addEventListener('click', () => this.#setDrawerTab(btn.dataset.tab))
        })

        // TOC rows are built in chunks on every book open; one delegated
        // listener on the persistent container serves all of them (and
        // the expand toggles) instead of per-row listeners.
        document.getElementById('toc-list')?.addEventListener('click', e =>
            this.#onTocListClick(e))

        // Export notes
        document.getElementById('export-notes-btn')?.addEventListener('click', () => {
            this.#exportNotes()
        })

        // Search form
        const searchForm = document.getElementById('book-search-form')
        const searchInput = document.getElementById('book-search-input')
        const searchClear = document.getElementById('book-search-clear')
        searchForm?.addEventListener('submit', e => {
            e.preventDefault()
            this.#runSearch(searchInput.value.trim())
        })
        searchClear?.addEventListener('click', () => {
            searchInput.value = ''
            this.#clearSearch()
            searchInput.focus()
        })

        window.addEventListener('pointerup', () => {
            document.getElementById('reader-view')?.classList.remove('is-selecting')
        }, true)
        window.addEventListener('pagehide', () => {
            this.#flushSurfaceProgress()
            this.#persistProgress().catch(() => {})
        })
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                this.#flushSurfaceProgress()
                this.#persistProgress().catch(() => {})
            }
        })

        // Appearance, Selection, Annotation
        this.#initAppearanceControls()
        this.#initSelectionPopover()
        this.#initAnnotationPopover()
        this.#initLookupPopover()
        this.#initTTSControls()

        // Footnote card controls
        document.getElementById('footnote-close-btn')?.addEventListener('click', () => {
            this.#closeFootnote()
        })
        document.getElementById('footnote-goto-btn')?.addEventListener('click', () => {
            if (this.#footnoteHref) {
                const href = this.#footnoteHref
                this.#closeFootnote()
                this.#navigateTo(href)
            }
        })
    }

    #initChapterMap() {
        const mapEl = document.getElementById('chapter-map')
        const tooltip = document.getElementById('chapter-map-tooltip')
        if (!mapEl) return

        const fracFromEvent = e => {
            const rect = mapEl.getBoundingClientRect()
            return Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
        }

        const updateTooltip = e => {
            if (!tooltip || !this.view) return
            const rect = mapEl.getBoundingClientRect()
            const frac = fracFromEvent(e)
            const chapter = this.#findChapterAtFraction(frac)
            const segment = this.#findSegmentAtFraction(frac)
            const segIdx = this.#findSegmentIndexAtFraction(frac)
            const pct = percentFmt.format(frac)
            let chapterPct = ''
            if (chapter) {
                const span = Math.max(0.0001, chapter.endFrac - chapter.startFrac)
                chapterPct = percentFmt.format(
                    Math.max(0, Math.min(1, (frac - chapter.startFrac) / span)))
            }
            const group = segment?.chapters || (chapter ? [chapter] : [])
            const rows = group.slice(0, 4).map(c => `
                <span class="${c === chapter ? 'on' : ''}">
                    <b>${Math.round(c.startFrac * 100)}%</b>${escapeHtml(c.label)}
                </span>`).join('')
            const extra = group.length > 4
                ? `<span class="more">+${group.length - 4} more</span>`
                : ''
            tooltip.innerHTML = `
                <div class="cmt-title">${escapeHtml(chapter?.label || 'Reading position')}</div>
                <div class="cmt-meta">
                    <span>${pct} book</span>
                    ${chapterPct ? `<span>${chapterPct} chapter</span>` : ''}
                </div>
                ${segment ? `
                <div class="cmt-sep"></div>
                <div class="cmt-group">Segment ${segIdx + 1} / ${this.#segments.length} · ${group.length} chapter${group.length === 1 ? '' : 's'}</div>
                <div class="cmt-list">${rows}${extra}</div>` : ''}
            `
            const half = 132
            const x = Math.max(half, Math.min(rect.width - half, e.clientX - rect.left))
            tooltip.style.left = `${x}px`
            tooltip.hidden = false
        }

        let dragging = false
        let releaseFrac = null
        let dragFrame = 0
        let dragPendingFrac = null

        // Coalesce drag pointermove progress-bar writes to at most
        // one per animation frame (pointermove can fire far faster
        // than frames); tooltip positioning stays per-event.
        const scheduleDragBars = frac => {
            dragPendingFrac = frac
            if (dragFrame) return
            dragFrame = requestAnimationFrame(() => {
                dragFrame = 0
                const pending = dragPendingFrac
                dragPendingFrac = null
                if (pending != null) this.#updateProgressBars(pending)
            })
        }
        const cancelDragBars = () => {
            if (dragFrame) cancelAnimationFrame(dragFrame)
            dragFrame = 0
            dragPendingFrac = null
        }

        const seekTo = frac => {
            this.#updateProgressBars(frac)
            this.#goToFraction(frac)
        }

        mapEl.addEventListener('pointerdown', e => {
            if (!this.view) return
            e.preventDefault()
            dragging = true
            releaseFrac = fracFromEvent(e)
            try { mapEl.setPointerCapture?.(e.pointerId) } catch { /* synthetic pointers */ }
            this.#updateProgressBars(releaseFrac)
            updateTooltip(e)
        })
        mapEl.addEventListener('pointermove', e => {
            updateTooltip(e)
            if (!dragging) return
            releaseFrac = fracFromEvent(e)
            scheduleDragBars(releaseFrac)
        })
        mapEl.addEventListener('pointerup', e => {
            if (!dragging) return
            dragging = false
            cancelDragBars()
            const frac = releaseFrac ?? fracFromEvent(e)
            releaseFrac = null
            seekTo(frac)
        })
        mapEl.addEventListener('pointercancel', () => {
            dragging = false
            cancelDragBars()
            releaseFrac = null
            // The drag moved the bars without navigating; put them
            // back at the actual reading position.
            const frac = this.#currentLocation?.fraction
            if (typeof frac === 'number' && !Number.isNaN(frac)) {
                this.#updateProgressBars(frac)
            }
        })
        mapEl.addEventListener('mouseleave', () => {
            if (tooltip) tooltip.hidden = true
        })

        mapEl.addEventListener('keydown', e => {
            if (e.key === 'ArrowLeft') {
                e.preventDefault()
                this.#stepChapter(-1)
            } else if (e.key === 'ArrowRight') {
                e.preventDefault()
                this.#stepChapter(1)
            }
        })
    }

    #initAppearanceControls() {
        const swatchBox = document.getElementById('theme-swatches')
        if (swatchBox) {
            swatchBox.innerHTML = Object.values(THEMES).map(t => `
                <button type="button" class="theme-swatch" data-theme-id="${t.id}" title="${t.name}">
                    <span class="swatch-tile" style="background:${t.swatchBg};border-color:${t.swatchRing}">
                        <span class="swatch-bar" style="background:${t.accent}"></span>
                    </span>
                    <span class="swatch-label">${t.name}</span>
                </button>
            `).join('')
            swatchBox.querySelectorAll('.theme-swatch').forEach(btn => {
                btn.addEventListener('click', () => {
                    this.updateSettings({ theme: btn.dataset.themeId })
                })
            })
        }

        const fontBox = document.getElementById('font-options')
        if (fontBox) {
            fontBox.innerHTML = Object.values(FONTS).map(f => `
                <button type="button" class="font-chip" data-font-id="${f.id}">
                    <span class="font-chip-sample" style="font-family:${f.previewStack}">${f.sample}</span>
                    <span class="font-chip-name">${f.name}</span>
                </button>
            `).join('')
            fontBox.querySelectorAll('.font-chip').forEach(btn => {
                btn.addEventListener('click', () => {
                    this.updateSettings({ fontFamily: btn.dataset.fontId })
                })
            })
        }

        document.querySelectorAll('[data-layout-mode]').forEach(btn => {
            btn.addEventListener('click', () => {
                this.updateSettings({ layout: btn.dataset.layoutMode })
            })
        })

        document.querySelectorAll('[data-page-width]').forEach(btn => {
            btn.addEventListener('click', () => {
                const key = this.view?.book?.isPDF ? 'pdfPageWidth' : 'pageWidth'
                this.updateSettings({ [key]: btn.dataset.pageWidth })
            })
        })

        document.getElementById('toggle-overlay-contents')?.addEventListener('change', e => {
            this.updateSettings({ overlayContents: e.target.checked })
        })
        document.getElementById('toggle-overlay-ai')?.addEventListener('change', e => {
            this.updateSettings({ overlayAI: e.target.checked })
        })

        const sizeSlider = document.getElementById('font-size-slider')
        document.getElementById('font-size-dec')?.addEventListener('click', () => {
            this.updateSettings({ fontSize: Math.max(13, this.settings.fontSize - 1) })
        })
        document.getElementById('font-size-inc')?.addEventListener('click', () => {
            this.updateSettings({ fontSize: Math.min(28, this.settings.fontSize + 1) })
        })
        sizeSlider?.addEventListener('input', e => {
            this.updateSettings({ fontSize: parseInt(e.target.value, 10) })
        })

        const lhSlider = document.getElementById('line-height-slider')
        lhSlider?.addEventListener('input', e => {
            this.updateSettings({ lineHeight: parseFloat(e.target.value) })
        })

        document.getElementById('toggle-justify')?.addEventListener('change', e => {
            this.updateSettings({ justify: e.target.checked })
        })
        document.getElementById('toggle-hyphenate')?.addEventListener('change', e => {
            this.updateSettings({ hyphenate: e.target.checked })
        })
        document.getElementById('toggle-override')?.addEventListener('change', e => {
            this.updateSettings({ overrideStyles: e.target.checked })
        })

        this.#syncAppearanceUI()
    }

    #syncAppearanceUI() {
        const s = this.settings
        document.querySelectorAll('.theme-swatch').forEach(el => {
            el.classList.toggle('active', el.dataset.themeId === s.theme)
        })
        document.querySelectorAll('.font-chip').forEach(el => {
            el.classList.toggle('active', el.dataset.fontId === s.fontFamily)
        })
        document.querySelectorAll('[data-layout-mode]').forEach(el => {
            el.classList.toggle('active', el.dataset.layoutMode === s.layout)
        })
        const isPdf = !!this.view?.book?.isPDF
        const activePdfWidth = s.pdfPageWidth || 'medium'
        document.querySelectorAll('[data-page-width]').forEach(el => {
            el.classList.toggle('active', el.dataset.pageWidth === (isPdf ? activePdfWidth : s.pageWidth))
        })
        const pageWidthLabel = document.getElementById('page-width-label')
        if (pageWidthLabel) pageWidthLabel.textContent = isPdf ? 'PDF page width' : 'Column width'

        const overlayContents = document.getElementById('toggle-overlay-contents')
        if (overlayContents) overlayContents.checked = !!s.overlayContents
        const overlayAI = document.getElementById('toggle-overlay-ai')
        if (overlayAI) overlayAI.checked = !!s.overlayAI
        this.#applyPanelModes()
        const sizeVal = document.getElementById('font-size-value')
        const sizeSlider = document.getElementById('font-size-slider')
        if (sizeVal) sizeVal.textContent = `${s.fontSize}px`
        if (sizeSlider) sizeSlider.value = String(s.fontSize)

        const lhVal = document.getElementById('line-height-value')
        const lhSlider = document.getElementById('line-height-slider')
        if (lhVal) lhVal.textContent = s.lineHeight.toFixed(2)
        if (lhSlider) lhSlider.value = String(s.lineHeight)

        const jEl = document.getElementById('toggle-justify')
        const hEl = document.getElementById('toggle-hyphenate')
        const oEl = document.getElementById('toggle-override')
        if (jEl) jEl.checked = !!s.justify
        if (hEl) hEl.checked = !!s.hyphenate
        if (oEl) oEl.checked = !!s.overrideStyles
    }

    #applyPanelModes() {
        const readerView = document.getElementById('reader-view')
        if (!readerView) return
        readerView.classList.toggle('drawer-overlay', !!this.settings.overlayContents)
        readerView.classList.toggle('ai-docked', !this.settings.overlayAI)
        // overlayAI controls only the dock: overlaying the page versus
        // sitting beside it (pushing the reader body). Floating Ask AI
        // popups are unaffected.
        this.aiPanel?.setDockOverlay(!!this.settings.overlayAI)
    }

    async updateSettings(patch) {
        const prevLayout = this.settings.layout
        Object.assign(this.settings, patch)
        saveSettings(this.settings)
        applyAppTheme(this.settings.theme)
        this.#syncAppearanceUI()

        if (this.view?.book?.isPDF) {
            // Page width is the only PDF reading setting: it re-renders each
            // page at the new CSS width (the ResizeObserver handles that).
            // Typography, layout, and justify controls are hidden in PDF mode.
            this.surface?.updateStyles(this.settings)
            return
        }

        if (this.view && !this.view.isFixedLayout) {
            const layoutChanged = patch.layout && patch.layout !== prevLayout
            const wantContinuous = this.settings.layout === 'scrolled'

            if (layoutChanged && wantContinuous && !this.surface) {
                this.#restoringLocation = true
                try {
                    await this.#activateSurface(this.#currentLocation?.cfi || this.#currentLocation?.fraction || 0)
                } finally {
                    this.#restoringLocation = false
                    this.#persistProgress().catch(() => {})
                }
            } else if (layoutChanged && !wantContinuous && this.surface) {
                const resumeTarget = this.surface.currentCfi || this.surface.currentBookIndex
                this.#deactivateSurface()
                this.#applyPaginatorStyles()
                this.#restoringLocation = true
                try {
                    if (resumeTarget != null) await this.view.goTo(resumeTarget)
                } finally {
                    this.#restoringLocation = false
                    this.#persistProgress().catch(() => {})
                }
            } else if (this.isContinuousMode) {
                this.surface.updateStyles(this.settings)
            } else {
                this.#applyPaginatorStyles()
            }
        }

        if (this.#footnoteView && !this.#footnoteView.isFixedLayout) {
            this.#footnoteView.renderer?.setStyles?.(
                buildBookCSS({ ...this.settings, fontSize: Math.max(14, this.settings.fontSize - 2) })
            )
        }
    }

    #applyPaginatorStyles() {
        if (!this.view || !this.view.renderer || this.view.isFixedLayout) return
        const renderer = this.view.renderer
        const s = this.settings
        const widthPreset = WIDTH_PRESETS[s.pageWidth] || WIDTH_PRESETS.medium

        renderer.setAttribute('flow', 'paginated')
        renderer.setAttribute('max-column-count', s.layout === 'single' ? '1' : '2')
        renderer.setAttribute('max-inline-size', widthPreset.maxInline)
        renderer.setAttribute('gap', '7%')
        renderer.setAttribute('margin', '44px')
        renderer.setAttribute('animated', '')
        renderer.setStyles?.(buildBookCSS(s))

        document.getElementById('reader-view')?.classList.remove('is-scrolled')
        this.#updateRunningMarginals()
    }

    async #activateSurface(startTarget) {
        if (!this.view || (this.view.isFixedLayout && !this.view.book?.isPDF)) return
        const contEl = document.getElementById('continuous-stage')
        if (!contEl) return

        this.view.hidden = true
        contEl.hidden = false
        contEl.classList.toggle('is-pdf', !!this.view.book?.isPDF)
        document.getElementById('reader-view')?.classList.add('is-scrolled')

        this.surface?.destroy()
        // One scroll container, two surfaces: PDFs get the first-class
        // main-DOM page stack; EPUBs keep the iframe ContinuousScroller.
        // Each module loads only for the book type that needs it.
        const viewAtStart = this.view
        const SurfaceClass = this.view.book?.isPDF
            ? (await import('./pdf-stack.js')).PdfPageStack
            : (await import('./continuous-scroll.js')).ContinuousScroller
        if (this.view !== viewAtStart) return
        this.surface = new SurfaceClass(contEl, this.view, this.settings, {
            onRelocate: detail => this.#onRelocate(detail),
            onSectionReady: bookIndex => this.#drawHighlightsForContinuous(bookIndex),
            onSelection: sel => {
                this.#activeSelection = sel
                this.#showSelectionPopover(sel.doc, sel.range)
            },
            onSelectionCleared: () => this.#hideSelectionPopover(),
            onShowAnnotation: (cfi, range, doc) => {
                const ann = this.#annotationsByCfi.get(cfi)
                if (ann) this.#openAnnotationPopover(ann, range, doc)
            },
            onShowPdfAnnotation: (id, range, doc, rect) => {
                const ann = this.#annotationsById.get(id)
                if (ann) this.#openAnnotationPopover(ann, range, doc, rect)
            },
            onInternalLink: ({ a, href }) => {
                let prevented = false
                const fakeEvent = {
                    detail: { a, href },
                    preventDefault: () => { prevented = true },
                }
                this.#footnoteHandler.handle(this.view.book, fakeEvent)
                return prevented
            },
            onPageClick: () => {
                if (!document.getElementById('selection-popover')?.hidden) {
                    this.#hideSelectionPopover()
                    this.#deselectAll()
                    return
                }
                if (!document.getElementById('lookup-popover')?.hidden) return this.#hideLookup()
                if (!document.getElementById('appearance-popover')?.hidden) return this.#closeAppearancePopover()
                if (!document.getElementById('annotation-popover')?.hidden) return this.#hideAnnotationPopover()
                if (!document.getElementById('footnote-card')?.hidden) return this.#closeFootnote()
            },
            onScrollStart: () => {
                this.#hideSelectionPopover()
            },
            onHeaderHover: atTop => this.#onHeaderHover(atTop),
            onDockHover: atBottom => this.#onDockHover(atBottom),
            onKeydown: e => this.#onKeydown(e),
        })

        await this.surface.open(startTarget)
        // Push persisted highlights onto the fresh surface (the PDF stack
        // filters to format:'pdf' records; ContinuousScroller to CFIs).
        this.#drawHighlightsForContinuous()

        this.#headerScrollCleanup?.()
        this.#lastScrollTop = contEl.scrollTop
        this.#scrollMetrics = this.#scrollMetricsFor(contEl)
        this.#headerTransitionUntil = 0
        // Direction of the last handled scroll event (-1/0/1). The
        // popover check only matters when direction flips to downward:
        // repeated downward events in the same run would otherwise
        // consult #readerUiOpen on every event. A popover that opens
        // and closes mid-run therefore waits for the next flip (or a
        // hover/top transition, which also re-evaluates) to hide.
        let lastScrollDir = 0
        const onHeaderScroll = () => {
            const top = contEl.scrollTop
            const delta = top - this.#lastScrollTop
            this.#lastScrollTop = top
            const metrics = this.#scrollMetricsFor(contEl)
            const prevMetrics = this.#scrollMetrics
            this.#scrollMetrics = metrics
            // A PDF pinch commit rewrites scrollTop/scrollLeft; hiding
            // the header in response would shift the stage under the
            // reader's fingers. PdfPageStack holds this off briefly
            // around the gesture (no-op for the EPUB surface). Optional
            // surface flags cover relayout/anchor restores as well.
            if (this.surface?.isPinchUiHeld?.()
                || this.surface?.isRestoringScroll?.()
                || this.surface?.isRelayouting?.()
                || performance.now() < this.#headerTransitionUntil) return
            // Layout reflows (window resize, drawer/docked-AI toggle, page
            // width preset, PDF anchor restores, bottom-pin max changes)
            // rewrite scrollTop without user intent. Comparing the scroll
            // geometry catches those before they can flip the header and
            // start a header-height/max-scroll feedback loop.
            if (prevMetrics && metrics !== prevMetrics) return
            if (Math.abs(delta) < 4) return
            if (top <= 4) {
                lastScrollDir = 0
                this.#headerAutoHidden = false
                this.#setFocusMode(false)
                return
            }
            if (delta > 0) {
                const directionTransition = lastScrollDir <= 0
                // While hovering the header stays visible by design,
                // but do not consume the transition or mark the run
                // downward: the first non-hovering downward event
                // after the pointer leaves must still evaluate the
                // popover check, or the header is stuck visible for
                // the rest of the downward run.
                if (this.#headerHovering) return
                lastScrollDir = 1
                this.#headerAutoHidden = true
                if (directionTransition && !this.#readerUiOpen()) this.#setFocusMode(true)
            } else {
                lastScrollDir = -1
                this.#headerAutoHidden = false
                this.#setFocusMode(false)
            }
        }
        contEl.addEventListener('scroll', onHeaderScroll, { passive: true })
        this.#headerScrollCleanup = () => contEl.removeEventListener('scroll', onHeaderScroll)
    }

    // Scroll geometry signature used to distinguish user scrolling from
    // layout-driven scrollTop rewrites (width/height/scrollHeight changes).
    #scrollMetricsFor(contEl) {
        if (!contEl) return ''
        return `${contEl.clientWidth}x${contEl.clientHeight}:${contEl.scrollHeight}:${contEl.scrollWidth}`
    }

    #deactivateSurface() {
        this.surface?.destroy()
        this.surface = null
        this.#headerScrollCleanup?.()
        this.#headerScrollCleanup = null
        this.#scrollMetrics = ''
        this.#headerTransitionUntil = 0
        const contEl = document.getElementById('continuous-stage')
        if (contEl) {
            contEl.hidden = true
            contEl.classList.remove('is-pdf')
        }
        if (this.view) this.view.hidden = false
        document.getElementById('reader-view')?.classList.remove('is-scrolled')
    }

    #drawHighlightsForContinuous() {
        if (!this.surface) return
        for (const ann of this.#annotations) {
            if (ann.type !== 'highlight') continue
            // Format-aware: PdfPageStack accepts only format:'pdf' records,
            // ContinuousScroller only CFI records; each ignores the other.
            if (ann.format === 'pdf' || ann.cfi) this.surface.addAnnotation(ann)
        }
    }

    async #navigateTo(target) {
        if (this.isContinuousMode) {
            await this.surface.goTo(target, false)
        } else {
            await this.view?.goTo(target)
        }
    }

    async #goToFraction(frac) {
        if (this.isContinuousMode) {
            await this.surface.goToFraction(frac)
        } else {
            await this.view?.goToFraction(frac)
        }
    }

    #initSelectionPopover() {
        const pop = document.getElementById('selection-popover')
        if (!pop) return

        const colorsEl = pop.querySelector('.selection-colors')
        if (colorsEl) {
            colorsEl.innerHTML = Object.values(HIGHLIGHT_COLORS).map(c => `
                <button type="button" class="hl-dot" data-hl-color="${c.id}" style="--dot-color:${c.swatch}" title="Highlight ${c.name}" aria-label="Highlight ${c.name}"></button>
            `).join('')
            colorsEl.querySelectorAll('.hl-dot').forEach(btn => {
                btn.addEventListener('click', e => {
                    e.stopPropagation()
                    this.#createHighlightFromSelection(btn.dataset.hlColor, false)
                })
            })
        }

        document.getElementById('sel-note-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#createHighlightFromSelection('blue', true)
        })
        document.getElementById('sel-copy-btn')?.addEventListener('click', async e => {
            e.stopPropagation()
            if (!this.#activeSelection?.text) return
            try {
                await navigator.clipboard.writeText(this.#activeSelection.text)
                this.#callbacks.onToast('Quote copied to clipboard')
            } catch {
                this.#callbacks.onToast('Could not copy to clipboard')
            }
            this.#hideSelectionPopover()
            this.#deselectAll()
        })
        document.getElementById('sel-search-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            const q = this.#activeSelection?.text
            this.#hideSelectionPopover()
            this.#deselectAll()
            this.#findText(q)
        })

        pop.querySelectorAll('[data-sel-action]').forEach(btn => {
            btn.addEventListener('click', e => {
                e.stopPropagation()
                const sel = this.#activeSelection
                if (!sel) return
                const text = sel.text
                const rest = this.#textFromSelection(sel)
                const action = btn.dataset.selAction
                const anchor = this.#anchorFromRange(sel.doc, sel.range, this.#getViewportRectForLookup)
                this.#hideSelectionPopover()
                this.#deselectAll()
                if (action === 'speak') this.#speakText(text)
                else if (action === 'speak-from') this.#speakText(rest || text)
                else if (action === 'dictionary') this.#lookupDictionary(text, anchor)
                else if (action === 'wikipedia') this.#lookupWikipedia(text, anchor)
                else if (action === 'translate') this.#lookupTranslate(text, anchor)
                else if (action === 'ask-ai') void this.#ensureAiPanel().then(p => p?.openSelection(text))
            })
        })

        const moreBtn = document.getElementById('sel-more-btn')
        const moreMenu = document.getElementById('sel-more-menu')
        moreBtn?.addEventListener('click', e => {
            e.stopPropagation()
            if (!moreMenu) return
            if (!moreMenu.hidden) {
                this.#closeSelectionMore()
                return
            }
            moreMenu.hidden = false
            moreBtn.setAttribute('aria-expanded', 'true')
            const height = moreMenu.offsetHeight
            const rect = moreBtn.getBoundingClientRect()
            if (rect.top < height + 16) {
                moreMenu.style.top = 'calc(100% + 7px)'
                moreMenu.style.bottom = 'auto'
            } else {
                moreMenu.style.top = 'auto'
                moreMenu.style.bottom = 'calc(100% + 7px)'
            }
        })
    }

    #closeSelectionMore() {
        const menu = document.getElementById('sel-more-menu')
        const btn = document.getElementById('sel-more-btn')
        if (menu) menu.hidden = true
        if (btn) btn.setAttribute('aria-expanded', 'false')
    }

    #findText(text) {
        const q = (text || '').slice(0, 80).trim()
        if (!q) return
        this.openDrawer('search')
        const input = document.getElementById('book-search-input')
        if (input) input.value = q
        this.#runSearch(q)
    }

    #textFromSelection(sel) {
        if (!sel?.range || !sel?.doc) return sel?.text || ''
        try {
            const end = sel.doc.createRange()
            end.setStart(sel.range.startContainer, sel.range.startOffset)
            // PDFs live in the main document: "read from here" stops at
            // the end of the page instead of swallowing the app chrome.
            // EPUB selections are in iframe documents and keep body scope.
            const startEl = sel.range.startContainer.nodeType === 1
                ? sel.range.startContainer
                : sel.range.startContainer.parentElement
            const pdfPage = startEl?.closest?.('.pdf-page')
            const endNode = pdfPage || sel.doc.body
            end.setEnd(endNode, endNode.childNodes.length)
            return end.toString().replace(/[ \t]+/g, ' ').trim()
        } catch {
            return sel.text || ''
        }
    }

    #chunkText(text) {
        const clean = (text || '').replace(/\s+/g, ' ').trim()
        if (!clean) return []
        const sentences = clean.match(/[^.!?]+[.!?]+[”’"']?|.+$/g) || [clean]
        const chunks = []
        let buffer = ''
        for (const sentence of sentences) {
            if ((buffer + ' ' + sentence).length > 900 && buffer) {
                chunks.push(buffer.trim())
                buffer = sentence
            } else {
                buffer += ` ${sentence}`
            }
        }
        if (buffer.trim()) chunks.push(buffer.trim())
        return chunks
    }

    #initTTSControls() {
        document.getElementById('tts-stop-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#stopTTS()
        })
    }

    #speakText(text) {
        if (!('speechSynthesis' in window)) {
            this.#callbacks.onToast('Speech is not supported in this browser')
            return
        }
        const voices = window.speechSynthesis.getVoices?.() || []
        if (!voices.length) {
            this.#callbacks.onToast('No speech voices are available in this browser')
            return
        }
        this.#stopTTS()
        const chunks = this.#chunkText(text)
        if (!chunks.length) return
        this.#ttsActive = true
        this.#ttsChunks = chunks
        this.#ttsIndex = 0
        const indicator = document.getElementById('tts-indicator')
        if (indicator) indicator.hidden = false
        this.#speakNextChunk()
    }

    #speakNextChunk() {
        if (!this.#ttsActive) return
        if (this.#ttsIndex >= this.#ttsChunks.length) {
            this.#stopTTS()
            return
        }
        const utterance = new SpeechSynthesisUtterance(this.#ttsChunks[this.#ttsIndex++])
        const lang = (this.bookRecord?.language || 'en').split('-')[0]
        if (lang) utterance.lang = lang
        utterance.rate = 1
        utterance.onend = () => this.#speakNextChunk()
        utterance.onerror = event => {
            if (event.error !== 'interrupted' && event.error !== 'canceled') this.#stopTTS()
        }
        window.speechSynthesis.speak(utterance)
    }

    #stopTTS() {
        this.#ttsActive = false
        this.#ttsChunks = []
        this.#ttsIndex = 0
        try { window.speechSynthesis?.cancel() } catch { /* ignore */ }
        const indicator = document.getElementById('tts-indicator')
        if (indicator) indicator.hidden = true
    }

    #initLookupPopover() {
        const pop = document.getElementById('lookup-popover')
        if (!pop) return
        document.getElementById('lookup-close-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#hideLookup()
        })
        const lang = document.getElementById('lookup-lang')
        if (!lang) return
        const options = [
            ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['hi', 'Hindi'],
            ['ja', 'Japanese'], ['zh', 'Chinese'], ['ru', 'Russian'], ['ar', 'Arabic'],
            ['pt', 'Portuguese'], ['it', 'Italian'],
        ]
        lang.innerHTML = options.map(([code, name]) =>
            `<option value="${code}">${name}</option>`).join('')
        const system = (navigator.language || 'en').split('-')[0]
        lang.value = system !== 'en' && options.some(([code]) => code === system) ? system : 'es'
        lang.addEventListener('change', () => {
            if (this.#lookupKind === 'translate' && this.#lookupQuery) {
                this.#lookupTranslate(this.#lookupQuery)
            }
        })
        // Placement is anchored to the selection, so it has to follow viewport
        // changes. Content growth needs no repositioning: attached cards grow
        // downward, docked cards grow upward.
        window.addEventListener('resize', () => {
            if (pop.hidden) return
            if (window.innerWidth < 760) this.#positionLookup()
            else this.#followLookup()
        })
        document.addEventListener('scroll', e => {
            // Cheap private flag first: with no lookup anchored there
            // is nothing to follow, and this capture listener fires
            // for every scrollable ancestor on every scroll event -
            // the closest() walk must not run in that common case.
            if (!this.#lookupAnchor) return
            if (e.target instanceof Element && e.target.closest('#lookup-popover')) return
            this.#followLookup()
        }, { capture: true, passive: true })
    }

    // A lookup anchor is { rect, measure? }: the last known viewport rect plus an
    // optional live measurement of the range. Ranges survive selection clearing
    // and reflow, so `measure` keeps the card attached to the text when the
    // window is resized or the book scrolls.
    #anchorFromRange(doc, range, measure) {
        if (!doc || !range) return null
        let rect = null
        try {
            rect = measure.call(this, doc, range)
        } catch {
            rect = null
        }
        return {
            rect,
            measure: () => measure.call(this, doc, range),
        }
    }

    #annotationLookupAnchor() {
        const range = this.#annotationAnchorRange
        const rect = this.#annotationAnchorRect
        if (!range) return rect ? { rect } : null
        return this.#anchorFromRange(range.doc, range.range, this.#getViewportRectForLookup)
    }

    #measureLookupAnchor(anchor = this.#lookupAnchor, strict = false) {
        if (!anchor) return null
        try {
            const rect = anchor.measure?.()
            if (rect && (rect.width > 0 || rect.height > 0)
                && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
                anchor.rect = rect
            } else if (strict && anchor.measure) {
                // The range's document was unloaded; there is nothing to attach to.
                return null
            }
        } catch {
            if (strict && anchor.measure) return null
            // Keep the last rect we measured.
        }
        return anchor.rect
    }

    #positionLookup(anchor = this.#lookupAnchor) {
        const pop = document.getElementById('lookup-popover')
        if (!pop) return
        const rect = this.#measureLookupAnchor(anchor)
        if (!rect || window.innerWidth < 760) {
            // Phones (and lookups with no anchor): fixed bottom sheet.
            pop.classList.remove('is-anchored', 'is-docked')
            pop.style.left = ''
            pop.style.top = ''
            pop.style.bottom = ''
            pop.style.maxHeight = ''
            return
        }
        pop.classList.add('is-anchored')
        pop.hidden = false

        const vw = window.innerWidth
        const vh = window.innerHeight
        const width = pop.offsetWidth

        // Horizontal: the card's top-left corner tracks the selection's left
        // edge, shifting left only when that would push it past the viewport.
        const left = Math.max(LOOKUP_PAD, Math.min(vw - width - LOOKUP_PAD, rect.left))
        const belowTop = rect.bottom + LOOKUP_GAP
        const roomBelow = vh - belowTop - LOOKUP_PAD
        const maxHeight = Math.min(LOOKUP_MAX_HEIGHT, Math.round(vh * LOOKUP_MAX_VH))
        pop.style.left = `${Math.round(left)}px`

        if (roomBelow >= Math.min(LOOKUP_MIN_ATTACHED, maxHeight)) {
            // Attached: hang the card off the selection's bottom edge. Height is
            // content-driven up to the room available below the selection.
            pop.classList.remove('is-docked')
            pop.style.bottom = ''
            pop.style.top = `${Math.round(Math.max(LOOKUP_MIN_TOP, belowTop))}px`
            pop.style.maxHeight = `${Math.round(Math.min(maxHeight, roomBelow))}px`
        } else {
            // No readable card fits below the selection: dock it to the bottom
            // edge at full size instead of clamping to a scrolling sliver. The
            // left edge still lines up with the selection.
            pop.classList.add('is-docked')
            pop.style.top = 'auto'
            pop.style.bottom = `${LOOKUP_PAD}px`
            pop.style.maxHeight = `${Math.round(Math.min(maxHeight, vh - LOOKUP_PAD * 2))}px`
        }
    }

    #isLookupAnchorVisible(rect) {
        // A selection is visible if it intersects the viewport on both axes.
        // The horizontal check matters in paginated mode, where the rendered
        // columns are much wider than the window and the selected text can end
        // up in a neighbouring column after a reflow or page turn.
        return rect.right > 0 && rect.left < window.innerWidth
            && rect.bottom >= LOOKUP_MIN_TOP && rect.top <= window.innerHeight
    }

    #followLookup() {
        if (!this.#lookupAnchor || window.innerWidth < 760) return
        const pop = document.getElementById('lookup-popover')
        if (!pop || pop.hidden) return
        if (this.#lookupFollowFrame) return
        this.#lookupFollowFrame = requestAnimationFrame(() => {
            this.#lookupFollowFrame = 0
            // The popup may have been closed while the frame was queued.
            const anchor = this.#lookupAnchor
            const card = document.getElementById('lookup-popover')
            if (!anchor || !card || card.hidden) return
            const rect = this.#measureLookupAnchor(anchor, true)
            // The selection scrolled or reflowed out of sight: dismiss the
            // lookup rather than stranding the card next to empty space.
            if (!rect || !this.#isLookupAnchorVisible(rect)) {
                this.#hideLookup()
                return
            }
            this.#positionLookup()
        })
    }

    #showLookup(kind, query, title, anchor = this.#lookupAnchor) {
        const pop = document.getElementById('lookup-popover')
        const titleEl = document.getElementById('lookup-title')
        const body = document.getElementById('lookup-body')
        const lang = document.getElementById('lookup-lang')
        if (!pop || !titleEl || !body) return 0
        this.#lookupKind = kind
        this.#lookupQuery = query
        this.#lookupToken++
        titleEl.textContent = title
        if (lang) lang.hidden = kind !== 'translate'
        body.innerHTML = '<div class="lookup-loading">Looking up…</div>'
        this.#lookupAnchor = anchor || null
        pop.hidden = false
        this.#positionLookup()
        return this.#lookupToken
    }

    #hideLookup() {
        this.#lookupToken++
        this.#lookupKind = ''
        this.#lookupQuery = ''
        this.#lookupAnchor = null
        if (this.#lookupFollowFrame) {
            cancelAnimationFrame(this.#lookupFollowFrame)
            this.#lookupFollowFrame = 0
        }
        const pop = document.getElementById('lookup-popover')
        if (pop) {
            pop.hidden = true
            pop.classList.remove('is-anchored', 'is-docked')
            pop.style.left = ''
            pop.style.top = ''
            pop.style.bottom = ''
            pop.style.maxHeight = ''
        }
    }

    #lookupError(message, url, label = 'Search the web') {
        const body = document.getElementById('lookup-body')
        if (!body) return
        body.innerHTML = `<p class="lookup-error">${escapeHtml(message)}</p>`
            + (url ? `<a class="lookup-source" href="${escapeHtml(url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>` : '')
    }

    async #lookupDictionary(text, anchor = this.#lookupAnchor) {
        const word = (text || '').match(/[\p{L}\p{N}'’-]+/u)?.[0] || ''
        if (!word) return
        const token = this.#showLookup('dictionary', text, 'Dictionary', anchor)
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 12000)
        try {
            const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, { signal: ctrl.signal })
            if (!res.ok) throw new Error(`No definition found for “${word}”`)
            const data = await res.json()
            if (token !== this.#lookupToken) return
            const entry = Array.isArray(data) ? data[0] : null
            if (!entry) throw new Error(`No definition found for “${word}”`)
            const phonetic = entry.phonetic || entry.phonetics?.find(p => p.text)?.text || ''
            const meanings = (entry.meanings || []).slice(0, 3).map(meaning => {
                const defs = (meaning.definitions || []).slice(0, 4).map(def =>
                    `<li>${escapeHtml(def.definition)}${def.example ? `<br><span class="lookup-pos">“${escapeHtml(def.example)}”</span>` : ''}</li>`).join('')
                return `<p class="lookup-pos">${escapeHtml(meaning.partOfSpeech || 'definition')}</p><ol>${defs}</ol>`
            }).join('')
            const body = document.getElementById('lookup-body')
            if (!body) return
            body.innerHTML = `<h4>${escapeHtml(entry.word || word)}</h4>`
                + (phonetic ? `<div class="lookup-phonetic">${escapeHtml(phonetic)}</div>` : '')
                + meanings
                + `<a class="lookup-source" href="https://www.dictionaryapi.dev" target="_blank" rel="noopener">dictionaryapi.dev</a>`
        } catch (error) {
            if (token !== this.#lookupToken) return
            this.#lookupError(error.message || 'Dictionary lookup failed',
                `https://www.google.com/search?q=define+${encodeURIComponent(word)}`, 'Search for a definition')
        } finally {
            clearTimeout(timer)
        }
    }

    async #lookupWikipedia(text, anchor = this.#lookupAnchor) {
        const query = (text || '').replace(/\s+/g, ' ').trim().slice(0, 120)
        if (!query) return
        const token = this.#showLookup('wikipedia', text, 'Wikipedia', anchor)
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 12000)
        try {
            const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`, {
                signal: ctrl.signal,
                headers: { Accept: 'application/json' },
            })
            if (!res.ok) throw new Error(`No Wikipedia article found for “${query}”`)
            const data = await res.json()
            if (token !== this.#lookupToken) return
            const body = document.getElementById('lookup-body')
            if (!body) return
            const thumb = data.thumbnail?.source
            body.innerHTML = (thumb ? `<img class="lookup-thumb" src="${escapeHtml(thumb)}" alt="">` : '')
                + `<h4>${escapeHtml(data.title || query)}</h4>`
                + `<p>${escapeHtml(data.extract || 'No summary available.')}</p>`
                + `<a class="lookup-source" href="${escapeHtml(data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(query)}`)}" target="_blank" rel="noopener">Read on Wikipedia</a>`
        } catch (error) {
            if (token !== this.#lookupToken) return
            this.#lookupError(error.message || 'Wikipedia lookup failed',
                `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(query)}`, 'Search Wikipedia')
        } finally {
            clearTimeout(timer)
        }
    }

    async #lookupTranslate(text, anchor = this.#lookupAnchor) {
        const query = (text || '').trim()
        if (!query) return
        const target = document.getElementById('lookup-lang')?.value || 'es'
        const source = (this.bookRecord?.language || 'en').split('-')[0].toLowerCase() || 'en'
        const token = this.#showLookup('translate', text, 'Translate', anchor)
        if (source === target) {
            this.#lookupError('Pick a different target language.', null)
            return
        }
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 12000)
        try {
            const res = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(query.slice(0, 500))}&langpair=${encodeURIComponent(source)}|${encodeURIComponent(target)}`, { signal: ctrl.signal })
            if (!res.ok) throw new Error('Translation service unavailable')
            const data = await res.json()
            if (token !== this.#lookupToken) return
            const translated = data?.responseData?.translatedText
            if (!translated || /MYMEMORY WARNING/i.test(translated)) throw new Error('No translation available')
            const body = document.getElementById('lookup-body')
            if (!body) return
            body.innerHTML = `<div class="lookup-translation">${escapeHtml(translated)}</div>`
                + `<p class="lookup-pos">${escapeHtml(source.toUpperCase())} → ${escapeHtml(target.toUpperCase())}</p>`
                + `<a class="lookup-source" href="https://translate.google.com/?sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&text=${encodeURIComponent(query.slice(0, 300))}" target="_blank" rel="noopener">Open in Google Translate</a>`
        } catch (error) {
            if (token !== this.#lookupToken) return
            this.#lookupError(error.message || 'Translation failed',
                `https://translate.google.com/?sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}&text=${encodeURIComponent(query.slice(0, 300))}`, 'Open in Google Translate')
        } finally {
            clearTimeout(timer)
        }
    }

    #deselectAll() {
        this.view?.deselect()
        this.surface?.deselect()
    }

    #initAnnotationPopover() {
        const pop = document.getElementById('annotation-popover')
        if (!pop) return

        const colorsEl = pop.querySelector('.ann-colors')
        if (colorsEl) {
            colorsEl.innerHTML = Object.values(HIGHLIGHT_COLORS).map(c => `
                <button type="button" class="hl-dot" data-ann-color="${c.id}" style="--dot-color:${c.swatch}" title="${c.name}" aria-label="${c.name}"></button>
            `).join('')
            colorsEl.querySelectorAll('.hl-dot').forEach(btn => {
                btn.addEventListener('click', async e => {
                    e.stopPropagation()
                    if (!this.#activeAnnotation) return
                    this.#activeAnnotation.color = btn.dataset.annColor
                    await saveAnnotation(this.#activeAnnotation)
                    if (this.#activeAnnotation.format === 'pdf') {
                        this.surface?.addAnnotation(this.#activeAnnotation)
                    } else {
                        this.view?.addAnnotation({ value: this.#activeAnnotation.cfi, ...this.#activeAnnotation })
                        this.surface?.addAnnotation(this.#activeAnnotation)
                    }
                    this.#renderNotesTab()
                    colorsEl.querySelectorAll('.hl-dot').forEach(d => d.classList.toggle('active', d === btn))
                })
            })
        }

        document.getElementById('ann-save-btn')?.addEventListener('click', async e => {
            e.stopPropagation()
            if (!this.#activeAnnotation) return
            const noteInput = document.getElementById('ann-note-input')
            this.#activeAnnotation.note = noteInput.value.trim()
            await saveAnnotation(this.#activeAnnotation)
            this.#renderNotesTab()
            this.#hideAnnotationPopover()
            this.#callbacks.onToast('Note saved')
        })

        document.getElementById('ann-copy-btn')?.addEventListener('click', async e => {
            e.stopPropagation()
            if (!this.#activeAnnotation?.text) return
            try {
                await navigator.clipboard.writeText(this.#activeAnnotation.text)
                this.#callbacks.onToast('Highlight copied')
            } catch {
                // ignore
            }
        })

        const annText = () => this.#activeAnnotation?.text?.trim() || ''
        document.getElementById('ann-speak-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#speakText(annText())
        })
        document.getElementById('ann-find-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            const text = annText()
            this.#hideAnnotationPopover()
            this.#findText(text)
        })
        document.getElementById('ann-dict-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            const text = annText()
            const anchor = this.#annotationLookupAnchor()
            this.#hideAnnotationPopover()
            this.#lookupDictionary(text, anchor)
        })
        document.getElementById('ann-wiki-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            const text = annText()
            const anchor = this.#annotationLookupAnchor()
            this.#hideAnnotationPopover()
            this.#lookupWikipedia(text, anchor)
        })
        document.getElementById('ann-translate-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            const text = annText()
            const anchor = this.#annotationLookupAnchor()
            this.#hideAnnotationPopover()
            this.#lookupTranslate(text, anchor)
        })

        document.getElementById('ann-delete-btn')?.addEventListener('click', async e => {
            e.stopPropagation()
            if (!this.#activeAnnotation) return
            const ann = this.#activeAnnotation
            this.#hideAnnotationPopover()
            await this.#removeAnnotation(ann)
        })

        document.getElementById('ann-close-btn')?.addEventListener('click', e => {
            e.stopPropagation()
            this.#hideAnnotationPopover()
        })
    }

    #initFootnotes() {
        this.#footnoteHandler.addEventListener('before-render', e => {
            const { view } = e.detail
            this.#closeFootnote()
            this.#footnoteView = view
            const card = document.getElementById('footnote-card')
            const body = document.getElementById('footnote-body')
            if (card && body) {
                body.replaceChildren(view)
                card.hidden = false
            }
            view.renderer.setAttribute('flow', 'scrolled')
            view.renderer.setAttribute('margin', '16px')
            view.renderer.setStyles?.(buildBookCSS({ ...this.settings, fontSize: Math.max(14, this.settings.fontSize - 2) }))
        })
        this.#footnoteHandler.addEventListener('render', e => {
            const { href } = e.detail
            this.#footnoteHref = href
            const card = document.getElementById('footnote-card')
            if (card) {
                card.hidden = false
                requestAnimationFrame(() => card.classList.add('open'))
            }
        })
    }

    #closeFootnote() {
        const card = document.getElementById('footnote-card')
        const body = document.getElementById('footnote-body')
        if (card) {
            card.classList.remove('open')
            card.hidden = true
        }
        if (this.#footnoteView) {
            this.#footnoteView.close()
            this.#footnoteView = null
        }
        if (body) body.replaceChildren()
        this.#footnoteHref = null
    }

    // Cheap liveness probe for a cached/threaded book. PDF adapters reject
    // every public method after a failed/superseding makePDF attempt
    // ('PDF book is closed'); an alive adapter answers resolveHref locally.
    async #bookIsAlive(book) {
        if (!book) return false
        if (book.isDead === true || book.destroyed === true) return false
        if (typeof book.isAlive === 'function') {
            try { return (await book.isAlive()) !== false } catch { return false }
        }
        if (book.isPDF && typeof book.resolveHref === 'function') {
            try {
                await book.resolveHref('#__folio_alive_probe__')
                return true
            } catch {
                return false
            }
        }
        return true
    }

    // `book` is an optional ready-made foliate book (from import-time
    // metadata extraction, or the 1-entry session cache): foliate's
    // view.open() accepts a book object directly and only calls
    // makeBook() for file/string inputs, so supplying one skips a
    // second parse of the same file. Ownership transfers to this
    // controller: on success close() caches/destroys it as usual, on
    // a failure before it attaches to the view it is destroyed here.
    async open(bookRecord, book = null) {
        this.close()
        const gen = ++this.#openGen
        this.#bookFullyOpen = false

        const cachedBook = this.#bookCache?.id === bookRecord.id ? this.#bookCache.book : null
        if (this.#bookCache && !cachedBook) this.#evictBookCache()
        this.#bookCache = null
        if (book && cachedBook && book !== cachedBook) this.#destroyBookObject(cachedBook)
        let suppliedBook = book || cachedBook
        if (suppliedBook) {
            const alive = await this.#bookIsAlive(suppliedBook)
            if (gen !== this.#openGen) {
                if (!this.#deadBooks.has(suppliedBook)) this.#destroyBookObject(suppliedBook)
                return
            }
            if (!alive) {
                // A later makePDF attempt (e.g. importing a bad PDF) marks
                // previously built PDF adapters dead. Drop the stale cached
                // adapter and fall back to a fresh getBook()+makeBook path.
                if (!this.#deadBooks.has(suppliedBook)) {
                    this.#deadBooks.add(suppliedBook)
                    this.#destroyBookObject(suppliedBook)
                }
                suppliedBook = null
            }
        }
        if (!suppliedBook && !bookRecord.file && bookRecord.id) {
            try {
                const full = await getBook(bookRecord.id)
                if (gen !== this.#openGen) return
                if (full) bookRecord = full
            } catch { /* fall back to the record as-is */ }
        }
        this.bookRecord = bookRecord
        this.#restoringLocation = true

        const stage = document.getElementById('reader-stage')
        const loading = document.getElementById('reader-loading')
        if (loading) loading.hidden = false

        this.#headerAutoHidden = false
        this.#headerHovering = false
        this.#cancelHeaderHide()
        this.#dockHovering = false
        this.#cancelDockHide()
        document.getElementById('reader-view')?.classList.remove('dock-open')
        this.#setFocusMode(false)
        this.#hideSelectionPopover()
        this.#hideAnnotationPopover()
        this.#closeFootnote()
        this.#closeAppearancePopover()

        const view = document.createElement('foliate-view')
        view.id = 'foliate-view-el'
        this.view = view

        try {
            this.#annotations = bookRecord.id ? await getAnnotations(bookRecord.id) : []
            if (gen !== this.#openGen) return
            this.#rebuildAnnotationMap()

            view.addEventListener('load', e => this.#onSectionLoad(e.detail))
            view.addEventListener('relocate', e => {
                if (!this.isContinuousMode) this.#onRelocate(e.detail)
            })
            view.addEventListener('link', e => {
                this.#footnoteHandler.handle(view.book, e)
            })
            view.addEventListener('external-link', e => {
                e.preventDefault()
                if (confirm(`Open external link?\n${e.detail.href_}`)) {
                    window.open(e.detail.href_, '_blank', 'noopener,noreferrer')
                }
            })
            view.addEventListener('create-overlay', () => {
                this.#drawAllHighlights()
            })
            view.addEventListener('draw-annotation', e => {
                const { draw, annotation } = e.detail
                const colorInfo = resolveHighlightColor(annotation.color)
                draw(Overlayer.highlight, { color: colorInfo.hex })
            })
            view.addEventListener('show-annotation', e => {
                const { value, range } = e.detail
                const ann = this.#annotationsByCfi.get(value)
                if (ann) this.#openAnnotationPopover(ann, range)
            })
            view.history.addEventListener('index-change', () => this.#updateHistoryButtons())

            stage.querySelector('foliate-view')?.remove()
            stage.prepend(view)

            await view.open(suppliedBook || bookRecord.file)
            if (gen !== this.#openGen || this.view !== view) return

            if (view.book.transformTarget && !this.#transformBoundBooks.has(view.book)) {
                this.#transformBoundBooks.add(view.book)
                view.book.transformTarget.addEventListener('data', ({ detail }) => {
                    detail.data = Promise.resolve(detail.data).catch(err => {
                        console.warn(`Failed to load resource ${detail.name}`, err)
                        return ''
                    })
                })
            }

            const title = bookRecord.title || 'Untitled Book'
            document.title = `${title} — Folio`
            document.getElementById('reader-book-title').textContent = title
            document.getElementById('reader-chapter-title').textContent = ''
            document.getElementById('drawer-book-title').textContent = title
            document.getElementById('drawer-book-author').textContent = bookRecord.author || ''

            const drawerCover = document.getElementById('drawer-book-cover')
            if (this.#coverObjectUrl) URL.revokeObjectURL(this.#coverObjectUrl)
            this.#coverObjectUrl = null
            if (bookRecord.cover instanceof Blob && bookRecord.cover.size > 0) {
                this.#coverObjectUrl = URL.createObjectURL(bookRecord.cover)
                drawerCover.src = this.#coverObjectUrl
                drawerCover.hidden = false
            } else {
                drawerCover.removeAttribute('src')
                drawerCover.hidden = true
            }

            // TOC & Segmented Chapter Map are built after the surface
            // is positioned (below): segment resolution awaits one
            // destination lookup per outline leaf and the TOC is a
            // full DOM tree, so neither must gate the first painted
            // page. Both are scheduled there like-for-like.
            this.#renderNotesTab()
            this.#clearSearch()

            // PDFs are always a continuous, single-page vertical stack.
            // EPUBs keep their existing paginated/scroll preference.
            const isPdf = !!view.book?.isPDF
            document.getElementById('reader-view')?.classList.toggle('pdf-mode', isPdf)
            const selAiBtn = document.getElementById('sel-ai-btn')
            if (selAiBtn) selAiBtn.hidden = false
            this.#syncAppearanceUI()
            if (isPdf) {
                await this.#migratePdfLegacyAnnotations()
                await this.#activateSurface(this.#pdfStartTarget(bookRecord))
            } else if (this.settings.layout === 'scrolled' && !view.isFixedLayout) {
                this.#applyPaginatorStyles()
                await this.#activateSurface(bookRecord.lastCfi || 0)
            } else {
                this.#deactivateSurface()
                this.#applyPaginatorStyles()
                await view.init({
                    lastLocation: bookRecord.lastCfi || null,
                    showTextStart: true,
                })
            }
            if (gen !== this.#openGen || this.view !== view) return

            this.#epubAiContext?.destroy()
            this.#epubAiContext = null
            if (!isPdf) {
                const { EpubAiContext } = await import('./ai/epub-context.js')
                if (this.view !== view) return
                this.#epubAiContext = new EpubAiContext({
                    book: view.book,
                    getCurrentSection: () => {
                        if (this.surface && Number.isFinite(this.surface.currentBookIndex)) {
                            return this.surface.currentBookIndex
                        }
                        const contents = this.view?.renderer?.getContents?.() || []
                        const current = contents.find(item => Number.isInteger(item?.index))
                        return current?.index ?? 0
                    },
                    goTo: async index => {
                        if (this.surface?.goTo) await this.surface.goTo(index)
                        else await this.view?.goTo(index)
                    },
                })
            }
            this.#syncAiPanel(bookRecord, isPdf ? this.surface : this.#epubAiContext)
            // Deferred segment build (see note at #renderTOC above): the
            // bottom chapter map pops in once destinations resolve.
            void this.#buildChapterSegments().catch(() => {})
            // Deferred TOC build, same rationale: rows chunk in on idle
            // slices after first paint instead of blocking the open.
            void this.#renderTOC(view.book.toc || []).catch(() => {})

            this.#restoringLocation = false
            // Fire-and-forget: #persistProgress already stamps
            // lastOpenedAt, so no separate progress write is needed,
            // and the IDB round-trip must not delay hiding the loading
            // spinner in the finally below.
            this.#persistProgress().catch(() => {})

            document.addEventListener('keydown', this.#boundKeydown)
            document.addEventListener('click', this.#boundDocClick)
            this.#updateHistoryButtons()
            // Open fully succeeded from here on: close() may cache
            // this book for session reuse (see #bookFullyOpen).
            this.#bookFullyOpen = true
            // PDFs import without a cover (see app.js #extractMetadata:
            // rendering page 1 at import can cost seconds of font
            // compilation in a throwaway worker). Capture the thumbnail
            // from the already-rendered page-1 canvas instead.
            if (isPdf && bookRecord.id && !bookRecord.cover) {
                void this.#capturePdfCover(bookRecord, view)
            }
        } catch (err) {
            // Any open failure poisons the book for reuse, whether it
            // came from handoff/cache or was just made from the file
            // and attached before a later step failed: dead-mark and
            // destroy it so close() can never stash it into the
            // session cache and resurrect it on the next open.
            const failedBook = view.book || suppliedBook
            this.#bookFullyOpen = false
            if (failedBook && !this.#deadBooks.has(failedBook)) {
                this.#deadBooks.add(failedBook)
                this.#destroyBookObject(failedBook)
            }
            if (bookRecord?.id) this.invalidateCachedBook(bookRecord.id)
            throw err
        } finally {
            if (gen === this.#openGen) {
                this.#restoringLocation = false
                if (loading) loading.hidden = true
            }
        }
    }

    // Deferred PDF cover: poll (bounded, this book/view only) for the
    // page-1 canvas to be painted, then thumbnail it into the record.
    // If the reader resumes mid-book and never visits page 1, no cover
    // is captured and the shelf keeps showing the palette fallback.
    async #capturePdfCover(bookRecord, viewAtOpen) {
        try {
            for (let attempt = 0; attempt < 60; attempt++) {
                if (this.view !== viewAtOpen || this.bookRecord !== bookRecord) return
                const src = document.querySelector(
                    '.pdf-page[data-page-index="0"] canvas.pdf-canvas')
                if (src && src.width > 0) {
                    // Give the raster a moment to actually paint the
                    // sized bitmap (width is set before page.render).
                    await new Promise(r => setTimeout(r, 350))
                    if (this.view !== viewAtOpen || this.bookRecord !== bookRecord) return
                    const scale = Math.min(1, 340 / src.width)
                    const canvas = document.createElement('canvas')
                    canvas.width = Math.max(1, Math.round(src.width * scale))
                    canvas.height = Math.max(1, Math.round(src.height * scale))
                    const ctx = canvas.getContext('2d')
                    ctx.fillStyle = '#fff'
                    ctx.fillRect(0, 0, canvas.width, canvas.height)
                    ctx.drawImage(src, 0, 0, canvas.width, canvas.height)
                    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.82))
                    if (!blob || this.view !== viewAtOpen) return
                    bookRecord.cover = blob
                    await updateBookCover(bookRecord.id, blob)
                    return
                }
                await new Promise(r => setTimeout(r, 500))
            }
        } catch { /* cover is best-effort */ }
    }

    #destroyBookObject(book) {
        try {
            Promise.resolve(book?.destroy?.()).catch(() => {})
        } catch { /* already destroyed */ }
    }

    #stashBookCache(id, book) {
        if (this.#bookCache?.book === book) {
            this.#bookCache.id = id
            return
        }
        this.#evictBookCache()
        this.#bookCache = { id, book }
    }

    #evictBookCache() {
        const cached = this.#bookCache
        this.#bookCache = null
        if (cached) this.#destroyBookObject(cached.book)
    }

    // Drop the session-cached book for a record (e.g. it was deleted
    // from the library), destroying it so it cannot be resurrected.
    invalidateCachedBook(id) {
        // id == null invalidates whichever book is cached (app-level signal
        // that a new makePDF attempt may have invalidated its adapter).
        if (id == null || this.#bookCache?.id === id) this.#evictBookCache()
    }

    close() {
        // Invalidate any in-flight open()/segment build (see #openGen).
        this.#openGen++
        // Capture/persist the live surface BEFORE tearing down panels/layout:
        // hiding a docked AI panel or drawer can reflow the stage and would
        // make the DOM-derived locator describe the wrong scroll position.
        this.#flushSurfaceProgress()
        this.#persistProgress().catch(() => {})
        this.#syncAiPanel(null, null)
        this.#epubAiContext?.destroy()
        this.#epubAiContext = null
        this.#restoringLocation = false
        document.removeEventListener('keydown', this.#boundKeydown)
        document.removeEventListener('click', this.#boundDocClick)
        this.#stopTTS()
        this.#hideLookup()
        this.#cancelHeaderHide()
        this.#headerAutoHidden = false
        this.#headerHovering = false
        this.#dockHovering = false
        this.#dockHoldUntil = 0
        this.#cancelDockHide()
        document.getElementById('reader-view')?.classList.remove('dock-open')
        this.#headerScrollCleanup?.()
        this.#headerScrollCleanup = null
        document.getElementById('reader-view')?.classList.remove('is-selecting', 'has-selection')
        this.#closeFootnote()
        this.#hideSelectionPopover()
        this.#hideAnnotationPopover()
        this.#closeAppearancePopover()
        this.closeDrawer()
        try {
            this.#deactivateSurface()
        } catch (err) {
            console.error('Failed to leave continuous scroll:', err)
        }
        this.#searchToken++
        // Cancel any in-flight chunked TOC build / pending label
        // enrichment for the closing book (build slices also check
        // the token and the view identity before touching the DOM).
        this.#tocRenderToken++
        this.#tocEnrichQueue = []
        this.#tocCurrentHref = null
        this.#tocHighlightedEl = null
        // Drop the closing book's TOC outright: its rows, anchors and
        // flat label list must not leak into the next book (the
        // deferred segment build reads #tocFlat for fallback labels,
        // and a stale drawer would show the previous book's TOC).
        this.#tocFlat = []
        this.#tocAnchors.clear()
        document.getElementById('toc-list')?.replaceChildren()
        if (this.view) {
            const closingBook = this.view.book || null
            const closingId = this.bookRecord?.id || null
            try {
                this.view.close()
            } catch (err) {
                console.error('Failed to close book view:', err)
            }
            // foliate-view.close() destroys the renderer only, never
            // the book. Retain this one book as the 1-entry session
            // cache instead of dropping it: reopening the same record
            // then skips makeBook entirely. The cache is bounded -
            // stashing a different book, evicting on a different open,
            // or deleting this record destroys the evicted book,
            // which for PDFs terminates the PDF worker/transport
            // that retaining it would otherwise leak (the reason PDF
            // books used to be destroyed unconditionally here). A
            // book with no record id, one from an open that never
            // fully succeeded (#bookFullyOpen false), or one already
            // destroyed after a failed open, is destroyed/not cached.
            if (closingBook && !this.#deadBooks.has(closingBook)) {
                if (closingId && this.#bookFullyOpen) this.#stashBookCache(closingId, closingBook)
                else this.#destroyBookObject(closingBook)
            }
            this.#bookFullyOpen = false
            this.view.remove()
            this.view = null
        }
        if (this.#coverObjectUrl) {
            URL.revokeObjectURL(this.#coverObjectUrl)
            this.#coverObjectUrl = null
        }
        this.bookRecord = null
        this.#currentLocation = null
        this.#currentChapter = null
        this.#tocEntriesByPage.clear()
        this.#tocEntriesSorted = []
        this.#scrollMetrics = ''
        this.#headerTransitionUntil = 0
        this.#annotations = []
        document.getElementById('reader-view')?.classList.remove('pdf-mode')
        this.#syncAppearanceUI()
        this.#annotationsByCfi.clear()
        this.#annotationsById.clear()
        this.#segments = []
        this.#segmentsExact = []
        this.#chapters = []
        this.#segNodes = []
        this.#segFills = []
        this.#segBarState = []
        document.title = 'Folio'
    }

    #rebuildAnnotationMap() {
        this.#annotationsByCfi.clear()
        this.#annotationsById.clear()
        for (const a of this.#annotations) {
            if (a.id) this.#annotationsById.set(a.id, a)
            // CFI keys are EPUB-only; PDF highlights key by id instead.
            if (a.type === 'highlight' && a.format !== 'pdf' && a.cfi) {
                this.#annotationsByCfi.set(a.cfi, a)
            }
        }
    }

    #isPdfBook() {
        return !!this.view?.book?.isPDF
    }

    // 0-based PDF page for an annotation, or null (EPUB/unknown).
    #pdfAnnotationPage(ann) {
        if (!ann) return null
        const locPage = pdfLocatorPage(ann.pdfLocation)
        if (locPage != null) return locPage
        if (typeof ann.page === 'number') return ann.page
        if (typeof ann.anchor?.page === 'number') return ann.anchor.page
        if (Array.isArray(ann.anchor?.segments) && typeof ann.anchor.segments[0]?.page === 'number') {
            return ann.anchor.segments[0].page
        }
        return null
    }

    async #navigateToAnnotation(ann) {
        if (!ann) return
        if (ann.format === 'pdf' || (this.#isPdfBook() && this.#pdfAnnotationPage(ann) != null)) {
            if (ann.type === 'bookmark') {
                const target = isPdfLocator(ann.pdfLocation) ? ann.pdfLocation
                    : { v: 1, kind: 'pdf', page: this.#pdfAnnotationPage(ann), y: 0 }
                if (this.surface?.goTo) await this.surface.goTo(target, false)
            } else if (ann.anchor && this.surface?.goToPdfAnchor) {
                await this.surface.goToPdfAnchor(ann.anchor, { flash: true })
            } else if (ann.cfi) {
                await this.#navigateTo(ann.cfi)
            }
            return
        }
        if (ann.cfi) await this.#navigateTo(ann.cfi)
    }

    #drawAllHighlights() {
        if (!this.view || this.#isPdfBook()) return
        for (const ann of this.#annotations) {
            if (ann.type === 'highlight' && ann.format !== 'pdf' && ann.cfi) {
                this.view.addAnnotation({ value: ann.cfi, ...ann }).catch(() => {})
            }
        }
    }

    #onSectionLoad({ doc, index }) {
        doc.addEventListener('keydown', this.#boundKeydown)

        doc.addEventListener('pointerdown', () => {
            document.getElementById('reader-view')?.classList.add('is-selecting')
        })
        doc.addEventListener('pointerup', () => {
            document.getElementById('reader-view')?.classList.remove('is-selecting')
        })
        doc.addEventListener('pointercancel', () => {
            document.getElementById('reader-view')?.classList.remove('is-selecting')
        })

        doc.addEventListener('pointermove', e => {
            if (e.pointerType === 'touch') return
            const rect = doc.defaultView?.frameElement?.getBoundingClientRect()
            if (!rect) return
            const viewportY = rect.top + e.clientY
            this.#onHeaderHover(viewportY <= 58)
            this.#onDockHover(viewportY >= window.innerHeight - 64)
        }, { passive: true })

        const handleSelectEnd = () => {
            requestAnimationFrame(() => {
                const sel = doc.getSelection()
                if (!sel || sel.isCollapsed || !sel.rangeCount) {
                    this.#hideSelectionPopover()
                    return
                }
                const text = sel.toString().replace(/\s+/g, ' ').trim()
                if (!text) {
                    this.#hideSelectionPopover()
                    return
                }
                const range = sel.getRangeAt(0).cloneRange()
                const cfi = this.view?.getCFI(index, range)
                if (!cfi) return
                this.#activeSelection = { text, cfi, range, doc, index }
                document.getElementById('reader-view')?.classList.add('has-selection')
                this.#showSelectionPopover(doc, range)
            })
        }

        doc.addEventListener('mouseup', handleSelectEnd)
        doc.addEventListener('touchend', () => setTimeout(handleSelectEnd, 60))

        doc.addEventListener('click', e => {
            if (!document.getElementById('selection-popover')?.hidden) {
                this.#hideSelectionPopover()
                this.#deselectAll()
                return
            }
            if (!document.getElementById('lookup-popover')?.hidden) return this.#hideLookup()
            if (!document.getElementById('appearance-popover')?.hidden) return this.#closeAppearancePopover()
            if (!document.getElementById('annotation-popover')?.hidden) return this.#hideAnnotationPopover()
            if (!document.getElementById('footnote-card')?.hidden) return this.#closeFootnote()

            if (e.target.closest('a, button, input, textarea, select, summary, video, audio')) return
            const sel = doc.getSelection()
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return

            const frame = doc.defaultView?.frameElement
            const frameRect = frame ? frame.getBoundingClientRect() : { left: 0 }
            const screenX = frameRect.left + e.clientX
            const stageRect = document.getElementById('reader-stage')?.getBoundingClientRect()
                || { left: 0, width: window.innerWidth }
            const relX = (screenX - stageRect.left) / Math.max(1, stageRect.width)

            if (!this.isContinuousMode) {
                if (relX < 0.16) {
                    this.view?.goLeft()
                    return
                }
                if (relX > 0.84) {
                    this.view?.goRight()
                    return
                }
            }
        })

        doc.addEventListener('contextmenu', e => {
            const sel = doc.getSelection()
            const text = sel?.toString().replace(/\s+/g, ' ').trim() || ''
            if (!sel || sel.isCollapsed || !text) return
            e.preventDefault()
            requestAnimationFrame(() => {
                const current = doc.getSelection()
                if (!current || current.isCollapsed) return
                const range = current.getRangeAt(0).cloneRange()
                const cfi = this.view?.getCFI(index, range)
                if (!cfi) return
                this.#activeSelection = {
                    text: current.toString().replace(/\s+/g, ' ').trim(),
                    cfi, range, doc, index,
                }
                this.#showSelectionPopover(doc, range)
            })
        })

        let wheelCooldown = 0
        doc.addEventListener('wheel', e => {
            if (this.isContinuousMode || this.view?.isFixedLayout) return
            const now = Date.now()
            if (now - wheelCooldown < 240) return
            const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
            if (Math.abs(delta) < 28) return
            wheelCooldown = now
            if (delta > 0) {
                this.#headerAutoHidden = true
                if (!this.#headerHovering && !this.#readerUiOpen()) this.#setFocusMode(true)
                this.view?.next()
            } else {
                this.#headerAutoHidden = false
                this.#setFocusMode(false)
                this.view?.prev()
            }
        }, { passive: true })
    }

    // Read the current PDF scroll state directly from the live page boxes.
    // The locator uses the page at the STAGE TOP (matching restore math:
    // entryTop + y*height), while progress keeps the stack's 100px probe
    // and clamps to exactly 1.0 at maxScroll.
    #readPdfScrollStateFromDom() {
        if (!this.isContinuousMode || !this.#isPdfBook()) return null
        const cont = document.getElementById('continuous-stage')
        if (!cont) return null
        const pages = cont.querySelectorAll('.pdf-page')
        const count = pages.length
        if (!count) return null
        const cr = cont.getBoundingClientRect()
        const st = cont.scrollTop
        const rectAt = i => pages[i].getBoundingClientRect()

        // Page containing the stage top: last page whose top <= stage top.
        let lo = 0
        let hi = count - 1
        let locIdx = 0
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            if (rectAt(mid).top - cr.top <= 0.5) {
                locIdx = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        const locRect = rectAt(locIdx)
        const locTopContent = locRect.top - cr.top + st
        const locHeight = locRect.height
        const y = locHeight > 0
            ? Math.max(0, Math.min(1, (st - locTopContent) / locHeight))
            : 0
        const rawPage = pages[locIdx].dataset.pageIndex
        const page = rawPage != null && Number.isInteger(Number(rawPage))
            ? Number(rawPage) : locIdx

        const maxScroll = Math.max(0, cont.scrollHeight - cont.clientHeight)
        const atBottom = maxScroll <= 0 ? true : st >= maxScroll - 1
        let fraction = 1
        if (!atBottom) {
            const probeOffset = 100
            let plo = 0
            let phi = count - 1
            let probeIdx = 0
            while (plo <= phi) {
                const mid = (plo + phi) >> 1
                if (rectAt(mid).top - cr.top <= probeOffset + 0.5) {
                    probeIdx = mid
                    plo = mid + 1
                } else {
                    phi = mid - 1
                }
            }
            const pRect = rectAt(probeIdx)
            const pTopContent = pRect.top - cr.top + st
            const pH = pRect.height
            const lastRect = rectAt(count - 1)
            const padTop = parseFloat(getComputedStyle(cont).paddingTop) || 0
            const total = Math.max(1, (lastRect.bottom - cr.top + st) - padTop)
            const before = Math.max(0, pTopContent - padTop)
            const probeFrac = pH > 0
                ? Math.max(0, Math.min(1, (st + probeOffset - pTopContent) / pH))
                : 0
            fraction = Math.max(0, Math.min(1, (before + probeFrac * pH) / total))
        }
        return {
            page,
            y: Math.round(y * 1e6) / 1e6,
            fraction: Math.round(fraction * 1e6) / 1e6,
        }
    }

    // Canonicalize continuous-PDF relocation details so progress reaches
    // 100% at maxScroll and the saved locator matches restore math even near
    // page boundaries (the stack's probe page can be one page ahead).
    #normalizeContinuousPdfDetail(detail) {
        if (!this.isContinuousMode || !this.#isPdfBook()) return detail
        const state = this.#readPdfScrollStateFromDom()
        if (!state) return detail
        const base = detail && typeof detail === 'object' ? detail : {}
        const prevLoc = isPdfLocator(base.pdfLocation) ? base.pdfLocation : null
        const pdfLocation = { v: 1, kind: 'pdf', page: state.page, y: state.y }
        if (prevLoc && prevLoc.page === state.page && Number.isFinite(prevLoc.textOffset)) {
            pdfLocation.textOffset = prevLoc.textOffset
        }
        return {
            ...base,
            fraction: state.fraction,
            pdfLocation,
            index: state.page,
            sectionPos: state.page,
            sectionCount: base.sectionCount ?? this.surface?.getPageCount?.() ?? undefined,
        }
    }

    // Best-effort flush before close/pagehide. Stack lanes can expose a
    // synchronous flushProgress()/flushScrollProgress() to drain the 90ms
    // scroll debounce; the DOM read below still updates the persisted
    // PDF locator/fraction when that API is absent.
    #flushSurfaceProgress() {
        const surface = this.surface
        if (!surface) return
        try {
            if (typeof surface.flushProgress === 'function') surface.flushProgress()
            else if (typeof surface.flushScrollProgress === 'function') surface.flushScrollProgress()
        } catch { /* best-effort */ }
        if (!this.isContinuousMode || !this.#isPdfBook()) return
        if (!this.#currentLocation) return
        const detail = this.#normalizeContinuousPdfDetail(this.#currentLocation)
        if (!detail) return
        this.#currentLocation = detail
        const fraction = typeof detail.fraction === 'number' && !Number.isNaN(detail.fraction)
            ? Math.max(0, Math.min(1, detail.fraction)) : 0
        this.#currentChapter = this.#resolveCurrentChapter(detail, fraction)
    }

    #resolveCurrentChapter(detail, fraction) {
        if (this.#isPdfBook() && this.#tocEntriesSorted.length) {
            const loc = detail?.pdfLocation
            if (isPdfLocator(loc)) {
                const page = loc.page
                const y = typeof loc.y === 'number' && Number.isFinite(loc.y) ? loc.y : 0
                let selected = null
                for (const entry of this.#tocEntriesSorted) {
                    if (entry.page < page
                        || (entry.page === page && entry.pageFrac <= y + 0.002)) {
                        selected = entry
                    } else {
                        break
                    }
                }
                if (selected) {
                    if (selected.chapter) return selected.chapter
                    const idx = this.#tocEntriesSorted.indexOf(selected)
                    const next = this.#tocEntriesSorted[idx + 1]
                    const endFrac = next
                        ? Math.max(selected.startFrac + 0.0001, next.startFrac)
                        : 1
                    return {
                        ...selected,
                        startFrac: selected.startFrac,
                        endFrac,
                        weight: Math.max(0.004, endFrac - selected.startFrac),
                        fromTOC: true,
                    }
                }
                // Before the first TOC destination: Front Matter / the
                // leading fallback chapter, never the first TOC entry.
                return this.#chapters[0] || null
            }
        }
        return this.#findChapterAtFraction(fraction)
    }

    #chapterLabelFor(current, detail = this.#currentLocation) {
        const currentLabel = current?.label?.trim() || ''
        const detailLabel = detail?.tocItem?.label?.trim() || ''
        if (this.#isPdfBook() && this.#tocEntriesSorted.length) {
            return currentLabel || detailLabel
        }
        return current?.fromTOC ? currentLabel : detailLabel || currentLabel
    }

    #currentChapterLabel(fallback = '') {
        return this.#chapterLabelFor(this.#currentChapter, this.#currentLocation) || fallback
    }

    #tocHrefForLocation(detail, current) {
        if (this.#isPdfBook() && this.#tocEntriesSorted.length) {
            return current?.href || null
        }
        return current?.href || detail?.tocItem?.href || null
    }

    #updateChapterHeader(detail, current, fraction) {
        const pct = percentFmt.format(fraction)
        const chapterLabel = this.#chapterLabelFor(current, detail)
        let chapterPct = ''
        if (current) {
            const span = Math.max(0.0001, current.endFrac - current.startFrac)
            const local = Math.max(0, Math.min(1, (fraction - current.startFrac) / span))
            chapterPct = percentFmt.format(local)
        }
        document.getElementById('reader-chapter-title').textContent = chapterLabel
        document.getElementById('dock-chapter').textContent = chapterLabel || this.bookRecord?.title || ''
        document.getElementById('dock-progress').textContent = chapterPct ? `${pct}/${chapterPct}` : pct
    }

    #onRelocate(rawDetail) {
        const detail = this.#normalizeContinuousPdfDetail(rawDetail)
        this.#currentLocation = detail
        this.#hideSelectionPopover()
        this.#hideAnnotationPopover()
        // Paginated page turns scroll inside foliate-view's shadow root, so no
        // scroll event reaches the document. Relocation is the only signal that
        // the anchored text may have moved off the page.
        this.#followLookup()

        const fraction = typeof detail.fraction === 'number' && !Number.isNaN(detail.fraction)
            ? Math.max(0, Math.min(1, detail.fraction))
            : 0
        const current = this.#resolveCurrentChapter(detail, fraction)
        this.#currentChapter = current
        this.#updateChapterHeader(detail, current, fraction)

        this.#updateProgressBars(fraction)
        this.#highlightCurrentTOC(this.#tocHrefForLocation(detail, current))
        this.#updateRunningMarginals()
        this.#updateBookmarkButton()
        if (!this.#restoringLocation) this.#saveProgressDebounced()
    }

    #updateRunningMarginals() {
        const renderer = this.view?.renderer
        if (!renderer || this.view.isFixedLayout || this.isContinuousMode) return

        const title = this.bookRecord?.title || ''
        const chapter = this.#currentLocation?.tocItem?.label?.trim() || ''
        const fraction = this.#currentLocation?.fraction ?? 0
        const pct = percentFmt.format(fraction)
        const loc = this.#currentLocation?.pageItem?.label
            ? `Page ${this.#currentLocation.pageItem.label}`
            : this.#currentLocation?.location?.current != null
                ? `Loc ${this.#currentLocation.location.current}`
                : ''

        if (renderer.heads?.length) {
            if (renderer.heads.length >= 2) {
                renderer.heads[0].textContent = title
                renderer.heads[1].textContent = chapter || title
            } else {
                renderer.heads[0].textContent = chapter || title
            }
        }
        if (renderer.feet?.length) {
            if (renderer.feet.length >= 2) {
                renderer.feet[0].textContent = loc
                renderer.feet[1].textContent = pct
            } else {
                renderer.feet[0].textContent = [loc, pct].filter(Boolean).join(' · ')
            }
        }
    }

    // PDF resume target: locator first (source of truth), then the legacy
    // fake-CFI page index, then the fraction cache. EPUBs never enter here.
    #pdfStartTarget(bookRecord) {
        if (isPdfLocator(bookRecord.pdfLocation)) return bookRecord.pdfLocation
        if (bookRecord.lastCfi) {
            try {
                const resolved = this.view?.resolveCFI?.(bookRecord.lastCfi)
                const pageCount = this.view?.book?.pageCount
                if (resolved && typeof resolved.index === 'number'
                    && resolved.index >= 0
                    && (typeof pageCount !== 'number' || resolved.index < pageCount)) {
                    return { v: 1, kind: 'pdf', page: resolved.index, y: 0 }
                }
            } catch { /* fall through to fraction */ }
        }
        if (typeof bookRecord.fraction === 'number' && bookRecord.fraction > 0) {
            return { fraction: bookRecord.fraction }
        }
        return 0
    }

    // Migrate legacy PDF bookmarks/highlights (fake spine CFI -> page
    // locator / page+quote anchor) once, archiving the old CFI. EPUB
    // annotations are untouched. A highlight migrates only when its CFI
    // resolves to an in-range page and it carries quote text; the anchor
    // starts rect-less (start/end 0) and PdfPageStack re-anchors it by
    // exact-then-normalized quote match on that page, drawing nothing
    // (never a wrong location) when the quote cannot be found.
    async #migratePdfLegacyAnnotations() {
        const pageCount = this.view?.book?.pageCount
        let changed = false
        for (const ann of this.#annotations) {
            if (ann.format === 'pdf' || !ann.cfi) continue
            if (ann.type !== 'bookmark' && ann.type !== 'highlight') continue
            if (ann.type === 'highlight' && !ann.text?.trim()) continue
            let page = null
            try {
                const resolved = this.view?.resolveCFI?.(ann.cfi)
                if (resolved && typeof resolved.index === 'number') page = resolved.index
            } catch { page = null }
            if (page == null || page < 0) continue
            if (typeof pageCount === 'number' && page >= pageCount) continue
            ann.format = 'pdf'
            ann.schemaV = 1
            ann.page = page
            ann.pdfLocation = { v: 1, kind: 'pdf', page, y: 0 }
            if (ann.type === 'highlight') {
                ann.anchor = { page, start: 0, end: 0, text: ann.text, rects: [] }
            }
            ann.legacyCfi = ann.cfi
            ann.cfi = null
            changed = true
            try { await saveAnnotation(ann) } catch { /* in-memory migration still applies */ }
        }
        if (changed) {
            this.#rebuildAnnotationMap()
            // The notes tab was rendered before this migration ran; repaint
            // it so migrated bookmarks show their Page label immediately.
            this.#renderNotesTab()
        }
    }

    async #persistProgress() {
        if (!this.bookRecord?.id) return
        if (!this.#currentLocation) {
            // No relocation has landed yet (open tail firing before
            // first paint settles, or close before any relocate): the
            // full patch has no location to write, but lastOpenedAt
            // must still be stamped or library ordering never
            // reflects this open.
            const lastOpenedAt = Date.now()
            this.bookRecord.lastOpenedAt = lastOpenedAt
            await updateBookProgress(this.bookRecord.id, { lastOpenedAt })
            return
        }
        const { cfi, fraction } = this.#currentLocation
        const patch = {
            fraction: typeof fraction === 'number' && !Number.isNaN(fraction) ? fraction : (this.bookRecord.fraction || 0),
            chapterTitle: this.#currentChapterLabel() || this.bookRecord.chapterTitle || '',
            lastOpenedAt: Date.now(),
        }
        if (this.#isPdfBook()) {
            // pdfLocation is the source of truth; lastCfi was a fake spine
            // CFI for PDFs and is archived (once) then cleared.
            const loc = this.#currentLocation.pdfLocation
            if (isPdfLocator(loc)) {
                patch.pdfLocation = loc
                if (this.bookRecord.lastCfi && !this.bookRecord.legacyPdfCfi) {
                    patch.legacyPdfCfi = this.bookRecord.lastCfi
                }
                // Only a valid locator may retire the legacy CFI; otherwise
                // keep it so resume can still fall back to it.
                patch.lastCfi = null
            }
        } else {
            patch.lastCfi = cfi || this.bookRecord.lastCfi
        }
        Object.assign(this.bookRecord, patch)
        await updateBookProgress(this.bookRecord.id, patch)
    }

    #updateHistoryButtons() {
        const backBtn = document.getElementById('history-back-btn')
        const fwdBtn = document.getElementById('history-fwd-btn')
        if (!this.view) return
        if (backBtn) backBtn.disabled = !this.view.history.canGoBack
        if (fwdBtn) fwdBtn.disabled = !this.view.history.canGoForward
    }

    // ---- Segmented Bottom Chapter Map ----
    async #buildChapterSegments() {
        const segEl = document.getElementById('chapter-segments')
        if (!segEl || !this.view) return
        const segGen = this.#openGen
        const segView = this.view

        const fractions = this.view.getSectionFractions() || []
        const book = this.view.book
        const leaves = items => items.flatMap(item =>
            item.subitems?.length ? leaves(item.subitems) : [item])

        // Resolve destinations with bounded concurrency (PDF outlines can
        // have hundreds of leaves; serial resolution gated book open).
        const leafItems = leaves(book.toc || [])
            .map(item => ({
                label: (item.label || '').replace(/\s+/g, ' ').trim(),
                href: item.href,
            }))
            .filter(item => item.label && item.href)
        const resolvedItems = new Array(leafItems.length)
        let cursor = 0
        const workers = Array.from({ length: Math.min(8, leafItems.length) }, async () => {
            while (cursor < leafItems.length) {
                const i = cursor++
                try {
                    const item = leafItems[i]
                    if (typeof book.resolveDestination === 'function') {
                        resolvedItems[i] = await book.resolveDestination(item.href)
                    } else {
                        resolvedItems[i] = await book.resolveHref?.(item.href)
                    }
                } catch {
                    resolvedItems[i] = null
                }
            }
        })
        await Promise.all(workers)
        // Superseded while resolving destinations: do not assign this
        // book's chapters/segments over the current book's.
        if (segGen !== this.#openGen || this.view !== segView) return

        const rawEntries = []
        leafItems.forEach((item, i) => {
            const resolved = resolvedItems[i]
            if (!resolved) return
            const page = typeof resolved.index === 'number' ? resolved.index
                : typeof resolved.page === 'number' ? resolved.page
                    : typeof resolved.dest?.page === 'number' ? resolved.dest.page : null
            if (!Number.isInteger(page) || page < 0) return
            let top = resolved.top ?? resolved.offsetTopPt
            if (top == null) top = resolved.dest?.top ?? resolved.dest?.topPt
            let left = resolved.left ?? resolved.offsetLeftPt
            if (left == null) left = resolved.dest?.left ?? resolved.dest?.leftPt
            rawEntries.push({
                page,
                top: typeof top === 'number' && Number.isFinite(top) ? top : null,
                left: typeof left === 'number' && Number.isFinite(left) ? left : null,
                label: item.label,
                href: item.href,
                order: i,
            })
        })

        // PDF destinations carry a per-page top offset; resolve page dims to
        // turn it into a display fraction (rotation-aware).
        const dimsByPage = new Map()
        if (book.isPDF && typeof book.getPageDims === 'function') {
            const needDims = new Set(rawEntries.filter(e => e.top != null).map(e => e.page))
            await Promise.all([...needDims].map(async page => {
                try { dimsByPage.set(page, await book.getPageDims(page)) } catch { /* keep page top */ }
            }))
            if (segGen !== this.#openGen || this.view !== segView) return
        }
        const pageCount = fractions.length > 1 ? fractions.length - 1
            : (book.pageCount || book.sections?.length || 0)
        const tocEntries = rawEntries.map(entry => {
            const dims = dimsByPage.get(entry.page)
            const pageFrac = entry.top != null && dims
                ? pdfDestDisplayFraction(dims, entry.top, entry.left) : 0
            const pageStart = typeof fractions[entry.page] === 'number'
                ? fractions[entry.page]
                : (pageCount > 0 ? entry.page / pageCount : 0)
            const pageEnd = typeof fractions[entry.page + 1] === 'number'
                ? fractions[entry.page + 1]
                : (pageCount > 0 ? (entry.page + 1) / pageCount : 1)
            const pageSpan = Math.max(0, pageEnd - pageStart)
            return {
                page: entry.page,
                pageFrac,
                startFrac: Math.max(0, Math.min(0.999999, pageStart + pageFrac * pageSpan)),
                label: entry.label,
                href: entry.href,
                order: entry.order,
                bookIndex: entry.page,
                fromTOC: true,
            }
        }).sort((a, b) => (a.startFrac - b.startFrac)
            || (a.page - b.page) || (a.pageFrac - b.pageFrac) || (a.order - b.order))

        const entriesByPage = new Map()
        for (const entry of tocEntries) {
            let list = entriesByPage.get(entry.page)
            if (!list) {
                list = []
                entriesByPage.set(entry.page, list)
            }
            list.push(entry)
        }

        // EPUB keeps its old one-chapter-per-page fallback (only PDF has
        // multiple TOC entries in one page with top offsets).
        let chapterEntries = tocEntries
        if (!this.#isPdfBook()) {
            const lastByPage = new Map()
            for (const entry of tocEntries) lastByPage.set(entry.page, entry)
            chapterEntries = [...lastByPage.values()]
                .sort((a, b) => a.startFrac - b.startFrac)
        }

        const chapters = []
        if (chapterEntries.length >= 3) {
            const items = chapterEntries.slice()
            if (items[0].startFrac > 0.0005) {
                items.unshift({
                    startFrac: 0,
                    label: 'Front Matter',
                    bookIndex: 0,
                    fromTOC: false,
                })
            }
            for (let i = 0; i < items.length; i++) {
                const item = items[i]
                const startFrac = item.startFrac
                const endFrac = i + 1 < items.length ? items[i + 1].startFrac : 1
                const span = endFrac - startFrac
                if (span <= 0.0001) continue
                const chapter = {
                    ...item,
                    startFrac,
                    endFrac,
                    weight: Math.max(0.004, span),
                }
                if (item.fromTOC) item.chapter = chapter
                chapters.push(chapter)
            }
        } else {
            const count = Math.max(1, fractions.length)
            for (let i = 0; i < count; i++) {
                const startFrac = fractions[i] ?? i / count
                const endFrac = i + 1 < count ? fractions[i + 1] : 1
                const span = endFrac - startFrac
                if (span <= 0.0001) continue
                const prog = this.view.getProgressOf(i)
                const detailLabel = prog?.tocItem?.label?.trim()
                const label = detailLabel && !isBareChapterNumber(detailLabel)
                    ? detailLabel
                    : this.#tocFlat[i]?.label || `Section ${i + 1}`
                chapters.push({
                    startFrac,
                    endFrac,
                    weight: Math.max(0.004, span),
                    label,
                    bookIndex: i,
                    fromTOC: false,
                })
            }
        }

        this.#tocEntriesByPage = entriesByPage
        this.#tocEntriesSorted = tocEntries
        this.#chapters = chapters
        if (this.#currentLocation) {
            const fraction = typeof this.#currentLocation.fraction === 'number'
                && !Number.isNaN(this.#currentLocation.fraction)
                ? Math.max(0, Math.min(1, this.#currentLocation.fraction))
                : 0
            const current = this.#resolveCurrentChapter(this.#currentLocation, fraction)
            this.#currentChapter = current
            this.#updateChapterHeader(this.#currentLocation, current, fraction)
            this.#highlightCurrentTOC(this.#tocHrefForLocation(this.#currentLocation, current))
            this.#updateBookmarkButton()
        }

        // Keep the rail to at most ten visual groups, but never split a chapter.
        const MAX_RAIL_SEGMENTS = 10
        const segments = []
        if (chapters.length <= MAX_RAIL_SEGMENTS) {
            for (const chapter of chapters) {
                segments.push({ ...chapter, chapters: [chapter] })
            }
        } else {
            for (let g = 0; g < MAX_RAIL_SEGMENTS; g++) {
                const start = Math.floor(g * chapters.length / MAX_RAIL_SEGMENTS)
                const end = Math.floor((g + 1) * chapters.length / MAX_RAIL_SEGMENTS)
                if (start >= end) continue
                const group = chapters.slice(start, end)
                const first = group[0]
                const last = group[group.length - 1]
                segments.push({
                    startFrac: first.startFrac,
                    endFrac: last.endFrac,
                    weight: Math.max(0.004, last.endFrac - first.startFrac),
                    label: first.label,
                    bookIndex: first.bookIndex,
                    fromTOC: first.fromTOC,
                    chapters: group,
                })
            }
        }

        this.#segments = segments
        this.#segmentsExact = chapters
        segEl.style.setProperty('--seg-gap', '3px')
        segEl.innerHTML = segments.map((s, idx) => `
            <div class="chapter-seg" data-seg-idx="${idx}" style="flex:${s.weight.toFixed(4)}">
                <div class="chapter-seg-fill"></div>
            </div>
        `).join('')
        // Cache the freshly built nodes/fills and reset per-segment
        // write state so #updateProgressBars never re-queries the DOM
        // and only writes values that actually changed.
        this.#segNodes = Array.from(segEl.querySelectorAll('.chapter-seg'))
        this.#segFills = this.#segNodes.map(node => node.querySelector('.chapter-seg-fill'))
        this.#segBarState = segments.map(() => ({ width: null, past: null, current: null }))
    }

    #findSegmentIndexAtFraction(frac) {
        if (!this.#segments.length) return 0
        for (let i = this.#segments.length - 1; i >= 0; i--) {
            if (frac >= this.#segments[i].startFrac - 0.0005) return i
        }
        return 0
    }

    #findSegmentAtFraction(frac) {
        return this.#segments[this.#findSegmentIndexAtFraction(frac)] || null
    }

    #findExactSegmentAtFraction(frac) {
        if (!this.#segmentsExact.length) return null
        for (let i = this.#segmentsExact.length - 1; i >= 0; i--) {
            if (frac >= this.#segmentsExact[i].startFrac - 0.0005) return this.#segmentsExact[i]
        }
        return this.#segmentsExact[0]
    }

    #findChapterAtFraction(frac) {
        const chapters = this.#chapters
        if (!chapters.length) return null
        // #chapters startFrac is non-decreasing by construction (see
        // #buildChapterSegments: the TOC branch sorts by startFrac,
        // the fallback walks foliate's cumulative section fractions
        // in order), so binary-search the last chapter starting at
        // or before frac. The 0.0005 tolerance and the fallthrough to
        // chapters[0] when before the first start match the previous
        // reverse linear scan exactly, duplicates included.
        const target = frac + 0.0005
        let lo = 0
        let hi = chapters.length
        while (lo < hi) {
            const mid = (lo + hi) >>> 1
            if (chapters[mid].startFrac <= target) lo = mid + 1
            else hi = mid
        }
        return chapters[Math.max(0, lo - 1)]
    }

    #updateProgressBars(fraction) {
        const clamped = Math.max(0, Math.min(1, fraction))
        const mapEl = this.#elChapterMap
        if (mapEl) {
            const aria = String(Math.round(clamped * 100))
            if (aria !== this.#chapterMapAria) {
                mapEl.setAttribute('aria-valuenow', aria)
                this.#chapterMapAria = aria
            }
        }

        const segNodes = this.#segNodes
        const segFills = this.#segFills
        const segStates = this.#segBarState
        for (let idx = 0; idx < segNodes.length; idx++) {
            const seg = this.#segments[idx]
            if (!seg) continue
            const span = Math.max(0.0001, seg.endFrac - seg.startFrac)
            const local = Math.max(0, Math.min(1, (clamped - seg.startFrac) / span))
            const past = clamped > seg.endFrac + 0.0005
            const width = past ? '100%' : `${(local * 100).toFixed(1)}%`
            const current = clamped >= seg.startFrac - 0.0005 && clamped <= seg.endFrac + 0.0005
            let state = segStates[idx]
            if (!state) state = segStates[idx] = { width: null, past: null, current: null }
            const fill = segFills[idx]
            if (fill && state.width !== width) {
                fill.style.width = width
                state.width = width
            }
            if (state.past !== past) {
                segNodes[idx].classList.toggle('past', past)
                state.past = past
            }
            if (state.current !== current) {
                segNodes[idx].classList.toggle('current', current)
                state.current = current
            }
        }
    }

    async #stepChapter(delta) {
        if (!this.#segments.length) return
        const curFrac = this.#currentLocation?.fraction ?? 0
        const curIdx = this.#findSegmentIndexAtFraction(curFrac)
        const nextIdx = Math.max(0, Math.min(this.#segments.length - 1, curIdx + delta))
        const seg = this.#segments[nextIdx]
        if (seg) await this.#navigateTo(seg.bookIndex)
    }

    // ---- TOC with Full Chapter Names & Enrichment ----
    // Rows are built in idle/rAF slices after first paint (see the
    // deferred call in open()): a large TOC used to build its whole
    // DOM tree synchronously before the surface positioned. One
    // delegated click listener on the persistent #toc-list container
    // (bound in #initStaticUI) serves every row and expand toggle,
    // and labels are set via textContent, never innerHTML.
    async #renderTOC(toc) {
        const container = document.getElementById('toc-list')
        const token = ++this.#tocRenderToken
        const view = this.view
        this.#tocAnchors.clear()
        this.#tocFlat = []
        this.#tocEnrichQueue = []
        // Anchors are rebuilt below; drop the stale highlighted
        // element so the post-build re-apply sets the new one.
        this.#tocHighlightedEl = null
        if (!container) return

        if (!toc.length) {
            const empty = document.createElement('div')
            empty.className = 'drawer-empty'
            empty.textContent = 'This book does not include a table of contents.'
            container.replaceChildren(empty)
            return
        }

        const root = document.createElement('ol')
        root.className = 'toc-tree'
        container.replaceChildren(root)

        // Let the first painted page win before the first slice.
        await this.#nextIdleFrame()
        if (token !== this.#tocRenderToken || this.view !== view) return

        let topLevelCounter = 0
        const enrichQueue = []
        // Explicit stack instead of recursion so the build can pause
        // between slices; frames are { items, index, depth, ol } and
        // are visited depth-first, matching the old recursive order.
        const stack = [{ items: toc, index: 0, depth: 0, ol: root }]

        const buildOne = () => {
            const frame = stack[stack.length - 1]
            const { depth, ol } = frame
            const item = frame.items[frame.index++]
            if (frame.index >= frame.items.length) stack.pop()

            const rawLabel = (item.label || '').replace(/\s+/g, ' ').trim()
            if (rawLabel) this.#tocFlat.push({ label: rawLabel, href: item.href })
            if (depth === 0) topLevelCounter++

            const li = document.createElement('li')
            const row = document.createElement('div')
            row.className = 'toc-row'
            row.style.setProperty('--depth', String(depth))

            const hasKids = Array.isArray(item.subitems) && item.subitems.length > 0
            if (hasKids) {
                const expBtn = document.createElement('button')
                expBtn.type = 'button'
                expBtn.className = 'toc-expand'
                expBtn.setAttribute('aria-expanded', 'true')
                expBtn.setAttribute('aria-label', 'Toggle subsections')
                expBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square"><path d="m6 9 6 6 6-6"/></svg>'
                row.append(expBtn)
            }

            const link = document.createElement(item.href ? 'a' : 'span')
            link.className = 'toc-link'

            // Split optional "Title — Subtitle" nicely so chapter name stands out clearly
            const parts = rawLabel.split(/\s+[—–]\s+/)
            const mainTitle = parts[0] || 'Untitled Section'
            const subTitle = parts.slice(1).join(' — ')

            if (depth === 0) {
                const num = document.createElement('span')
                num.className = 'toc-num'
                num.textContent = String(topLevelCounter).padStart(2, '0')
                link.append(num)
            }
            const text = document.createElement('span')
            text.className = 'toc-text'
            const name = document.createElement('span')
            name.className = 'toc-name'
            name.textContent = mainTitle
            text.append(name)
            if (subTitle) {
                const sub = document.createElement('span')
                sub.className = 'toc-sub'
                sub.textContent = subTitle
                text.append(sub)
            }
            link.append(text)

            if (item.href) {
                link.href = '#'
                link.dataset.tocHref = item.href
                this.#tocAnchors.set(item.href, link)

                // Queue heading enrichment if the TOC entry only gave a bare chapter number.
                // It is parked in #tocEnrichQueue and only drained when
                // the drawer first opens (see #drainTocEnrich).
                if (isBareChapterNumber(rawLabel)) {
                    enrichQueue.push({ href: item.href, link, rawLabel })
                }
            }
            row.append(link)
            li.append(row)
            ol.append(li)

            if (hasKids) {
                const subOl = document.createElement('ol')
                subOl.className = 'toc-sublist'
                li.append(subOl)
                stack.push({ items: item.subitems, index: 0, depth: depth + 1, ol: subOl })
            }
        }

        const SLICE = 80
        while (stack.length) {
            if (token !== this.#tocRenderToken || this.view !== view) return
            let built = 0
            while (built++ < SLICE && stack.length) buildOne()
            if (stack.length) await this.#nextIdleFrame()
        }

        // Build finished for the current book: park the enrichment
        // queue (drained on first drawer open, or right away if the
        // drawer is already open) and re-apply the current-page
        // highlight, which may have fired while rows were building.
        this.#tocEnrichQueue = enrichQueue
        if (this.#tocCurrentHref) this.#highlightCurrentTOC(this.#tocCurrentHref)
        if (this.#drawerOpen) this.#drainTocEnrich()
    }

    #nextIdleFrame() {
        return new Promise(resolve => {
            if (typeof requestIdleCallback === 'function') {
                requestIdleCallback(() => resolve(), { timeout: 300 })
            } else {
                requestAnimationFrame(() => resolve())
            }
        })
    }

    // Single delegated handler for all TOC rows (bound once on the
    // container): expand toggles flip their sublist, links navigate.
    #onTocListClick(e) {
        const toggle = e.target.closest?.('.toc-expand')
        if (toggle) {
            const expanded = toggle.getAttribute('aria-expanded') === 'true'
            toggle.setAttribute('aria-expanded', String(!expanded))
            const sub = toggle.closest('li')?.querySelector(':scope > .toc-sublist')
            if (sub) sub.hidden = expanded
            return
        }
        const link = e.target.closest?.('a.toc-link')
        if (!link) return
        const href = link.dataset?.tocHref
        if (!href) return
        e.preventDefault()
        this.#navigateTo(href).catch(err => console.error(err))
        if (window.innerWidth < 900) this.closeDrawer()
    }

    // Enrichment parses up to 40 section documents; it must not compete
    // with the first painted page, so it only runs once the drawer has
    // been opened for this book. Draining clears the queue, so it runs
    // at most once per TOC build.
    #drainTocEnrich() {
        if (!this.#tocEnrichQueue.length) return
        const queue = this.#tocEnrichQueue
        this.#tocEnrichQueue = []
        void this.#enrichBareTOCLabels(queue, this.view, this.#tocRenderToken)
    }

    async #enrichBareTOCLabels(queue, view, token) {
        if (!view?.book) return
        const book = view.book
        for (const item of queue.slice(0, 40)) {
            // Cancel-safe: a book change (or close) bumps the token and
            // swaps the view, and stale rows are detached from the DOM.
            if (token !== this.#tocRenderToken || this.view !== view || !item.link?.isConnected) continue
            try {
                // PDF resolveHref is async (EPUB's is sync); awaiting
                // either keeps the section lookup correct for both.
                const resolved = await book.resolveHref?.(item.href)
                const sec = resolved != null ? book.sections[resolved.index] : null
                if (!sec?.createDocument) continue
                const doc = await sec.createDocument()
                if (token !== this.#tocRenderToken || this.view !== view || !item.link?.isConnected) continue
                const headings = Array.from(doc.querySelectorAll('h1, h2, h3'))
                    .map(h => h.textContent.replace(/\s+/g, ' ').trim())
                    .filter(t => t && t.length > 1 && t.length < 120 && !isBareChapterNumber(t))
                if (headings[0]) {
                    const nameEl = item.link.querySelector('.toc-name')
                    const textWrap = item.link.querySelector('.toc-text')
                    if (nameEl) nameEl.textContent = headings[0]
                    if (textWrap && !textWrap.querySelector('.toc-sub')) {
                        const sub = document.createElement('span')
                        sub.className = 'toc-sub'
                        sub.textContent = item.rawLabel
                        textWrap.append(sub)
                    }
                }
            } catch {
                // skip gracefully
            }
        }
    }

    #highlightCurrentTOC(href) {
        this.#tocCurrentHref = href || null
        const active = href ? (this.#tocAnchors.get(href) || null) : null
        // Only the previously highlighted anchor can carry the
        // attribute, so moving the highlight is one remove + one set;
        // an unchanged target (the common case when relocating within
        // a chapter) writes nothing.
        if (this.#tocHighlightedEl === active) return
        if (this.#tocHighlightedEl) this.#tocHighlightedEl.removeAttribute('aria-current')
        this.#tocHighlightedEl = active
        if (active) active.setAttribute('aria-current', 'page')
    }

    // ---- Bookmarks & Highlights ----
    #findCurrentBookmark() {
        if (this.#isPdfBook()) {
            const page = pdfLocatorPage(this.#currentLocation?.pdfLocation)
                ?? this.#currentLocation?.index
            if (page == null) return null
            return this.#annotations.find(a =>
                a.type === 'bookmark' && this.#pdfAnnotationPage(a) === page) || null
        }
        const curCfi = this.#currentLocation?.cfi
        const curFrac = this.#currentLocation?.fraction
        if (!curCfi) return null
        return this.#annotations.find(a =>
            a.type === 'bookmark'
            && (a.cfi === curCfi || (curFrac != null && a.fraction != null && Math.abs(a.fraction - curFrac) < 0.003))
        ) || null
    }

    #updateBookmarkButton() {
        const btn = document.getElementById('bookmark-btn')
        if (!btn) return
        const has = !!this.#findCurrentBookmark()
        btn.classList.toggle('bookmarked', has)
        btn.setAttribute('aria-pressed', String(has))
        btn.title = has ? 'Remove bookmark (B)' : 'Bookmark this page (B)'
    }

    async #toggleBookmark() {
        if (!this.bookRecord?.id) return
        if (!this.#isPdfBook() && !this.#currentLocation?.cfi) return
        if (this.#isPdfBook()) {
            const loc = this.#currentLocation?.pdfLocation
            const page = pdfLocatorPage(loc) ?? this.#currentLocation?.index
            if (page == null) return
            const existing = this.#findCurrentBookmark()
            if (existing) {
                await this.#removeAnnotation(existing)
                this.#callbacks.onToast('Bookmark removed')
            } else {
                const ann = {
                    id: uid(),
                    bookId: this.bookRecord.id,
                    type: 'bookmark',
                    format: 'pdf',
                    schemaV: 1,
                    page,
                    pdfLocation: isPdfLocator(loc) ? loc : { v: 1, kind: 'pdf', page, y: 0 },
                    cfi: null,
                    chapter: this.#currentChapterLabel() || 'Bookmark',
                    fraction: this.#currentLocation.fraction ?? 0,
                    text: '',
                    note: '',
                    createdAt: Date.now(),
                }
                await saveAnnotation(ann)
                this.#annotations.push(ann)
                this.#annotations.sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0))
                this.#rebuildAnnotationMap()
                this.#updateBookmarkButton()
                this.#renderNotesTab()
                this.#callbacks.onToast('Page bookmarked')
            }
            return
        }
        const existing = this.#findCurrentBookmark()
        if (existing) {
            await this.#removeAnnotation(existing)
            this.#callbacks.onToast('Bookmark removed')
        } else {
            const ann = {
                id: uid(),
                bookId: this.bookRecord.id,
                type: 'bookmark',
                cfi: this.#currentLocation.cfi,
                chapter: this.#currentLocation.tocItem?.label?.trim() || 'Bookmark',
                fraction: this.#currentLocation.fraction ?? 0,
                text: '',
                note: '',
                createdAt: Date.now(),
            }
            await saveAnnotation(ann)
            this.#annotations.push(ann)
            this.#annotations.sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0))
            this.#updateBookmarkButton()
            this.#renderNotesTab()
            this.#callbacks.onToast('Page bookmarked')
        }
    }

    #getViewportRectForLookup(doc, range) {
        const frame = doc.defaultView?.frameElement
        const frameRect = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 }
        const r = range.getBoundingClientRect()
        return {
            left: frameRect.left + r.left,
            right: frameRect.left + r.right,
            top: frameRect.top + r.top,
            bottom: frameRect.top + r.bottom,
            width: r.width,
            height: r.height,
        }
    }

    #getViewportRectForRange(doc, range) {
        const frame = doc.defaultView?.frameElement
        const frameRect = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 }
        const rects = range.getClientRects()
        const r = rects.length ? rects[0] : range.getBoundingClientRect()
        return {
            left: frameRect.left + r.left,
            right: frameRect.left + r.right,
            top: frameRect.top + r.top,
            bottom: frameRect.top + r.bottom,
            width: r.width,
            height: r.height,
        }
    }

    #positionPopover(pop, anchorRect) {
        pop.hidden = false
        const popRect = pop.getBoundingClientRect()
        const pad = 12
        let left = anchorRect.left + anchorRect.width / 2 - popRect.width / 2
        left = Math.max(pad, Math.min(window.innerWidth - popRect.width - pad, left))

        const minTop = 56
        let top = anchorRect.top - popRect.height - 10
        if (top < minTop) top = anchorRect.bottom + 10
        top = Math.max(minTop, Math.min(window.innerHeight - popRect.height - pad, top))

        pop.style.left = `${Math.round(left)}px`
        pop.style.top = `${Math.round(top)}px`
    }

    #showSelectionPopover(doc, range) {
        const pop = this.#elSelectionPop
        if (!pop) return
        this.#selectionPopOpen = true
        this.#cancelDockHide()
        this.#dockHoldUntil = 0
        this.#elReaderView?.classList.remove('dock-open')
        this.#elReaderView?.classList.add('has-selection')
        const rect = this.#getViewportRectForRange(doc, range)
        this.#positionPopover(pop, rect)
    }

    #hideSelectionPopover() {
        // Hot path: #onRelocate calls this on every relocation. When
        // the popover (and its more-menu) is already closed and no
        // selection is active, there is nothing to clean up.
        if (!this.#selectionPopOpen) return
        this.#selectionPopOpen = false
        const pop = this.#elSelectionPop
        if (pop) pop.hidden = true
        this.#elReaderView?.classList.remove('has-selection')
        this.#closeSelectionMore()
        this.#activeSelection = null
    }

    async #createHighlightFromSelection(colorId, openNoteAfter) {
        const sel = this.#activeSelection
        if (!sel || !this.bookRecord?.id) return
        if (this.view?.book?.isPDF) {
            const anchor = sel.pdfAnchor
            if (!anchor) {
                this.#callbacks.onToast('Could not capture this PDF selection position')
                this.#hideSelectionPopover()
                return
            }
            const ann = {
                id: uid(),
                bookId: this.bookRecord.id,
                type: 'highlight',
                format: 'pdf',
                schemaV: 1,
                page: anchor.page,
                anchor,
                pdfLocation: { v: 1, kind: 'pdf', page: anchor.page, y: anchor.rects?.[0]?.y ?? 0 },
                cfi: null,
                text: sel.text,
                note: '',
                color: colorId || 'blue',
                chapter: this.#currentChapterLabel() || '',
                fraction: typeof sel.fraction === 'number' ? sel.fraction : (this.#currentLocation?.fraction ?? 0),
                createdAt: Date.now(),
            }
            const savedRange = sel.range
            const savedDoc = sel.doc
            await saveAnnotation(ann)
            this.#annotations.push(ann)
            this.#annotations.sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0))
            this.#rebuildAnnotationMap()
            this.surface?.addAnnotation(ann)
            this.#deselectAll()
            this.#hideSelectionPopover()
            this.#renderNotesTab()
            if (openNoteAfter) {
                this.#openAnnotationPopover(ann, savedRange, savedDoc)
            } else {
                this.#callbacks.onToast('Highlight saved')
            }
            return
        }

        const ann = {
            id: uid(),
            bookId: this.bookRecord.id,
            type: 'highlight',
            cfi: sel.cfi,
            text: sel.text,
            note: '',
            color: colorId || 'blue',
            chapter: this.#currentLocation?.tocItem?.label?.trim() || '',
            fraction: this.#currentLocation?.fraction ?? 0,
            createdAt: Date.now(),
        }

        const savedRange = sel.range
        const savedDoc = sel.doc

        await saveAnnotation(ann)
        this.#annotations.push(ann)
        this.#annotations.sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0))
        this.#rebuildAnnotationMap()

        this.view?.addAnnotation({ value: ann.cfi, ...ann })
        this.surface?.addAnnotation(ann)
        this.#deselectAll()
        this.#hideSelectionPopover()
        this.#renderNotesTab()

        if (openNoteAfter) {
            this.#openAnnotationPopover(ann, savedRange, savedDoc)
        } else {
            this.#callbacks.onToast('Highlight saved')
        }
    }

    #openAnnotationPopover(ann, range, docOverride = null, anchorRect = null) {
        const pop = this.#elAnnotationPop
        if (!pop) return
        this.#annotationPopOpen = true
        this.#hideSelectionPopover()
        this.#activeAnnotation = ann

        const quoteEl = document.getElementById('ann-quote')
        const noteEl = document.getElementById('ann-note-input')
        if (quoteEl) quoteEl.textContent = ann.text || ''
        if (noteEl) noteEl.value = ann.note || ''

        const activeColor = resolveHighlightColor(ann.color).id
        pop.querySelectorAll('[data-ann-color]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.annColor === activeColor)
        })

        const doc = docOverride || range?.startContainer?.ownerDocument
        if (doc && range) {
            const rect = this.#getViewportRectForRange(doc, range)
            this.#annotationAnchorRect = rect
            this.#annotationAnchorRange = { doc, range }
            this.#positionPopover(pop, rect)
        } else if (anchorRect) {
            this.#annotationAnchorRect = anchorRect
            this.#annotationAnchorRange = null
            this.#positionPopover(pop, anchorRect)
        } else {
            this.#annotationAnchorRect = null
            this.#annotationAnchorRange = null
            pop.hidden = false
            pop.style.left = `${Math.round((window.innerWidth - 300) / 2)}px`
            pop.style.top = '110px'
        }
        noteEl?.focus()
    }

    #hideAnnotationPopover() {
        // Same relocate-hot-path guard as #hideSelectionPopover:
        // #activeAnnotation/anchor are only set inside
        // #openAnnotationPopover (which sets the flag), so flag-off
        // means there is nothing to clean up.
        if (!this.#annotationPopOpen) return
        this.#annotationPopOpen = false
        const pop = this.#elAnnotationPop
        if (pop) pop.hidden = true
        this.#annotationAnchorRect = null
        this.#annotationAnchorRange = null
        this.#activeAnnotation = null
    }

    async #removeAnnotation(ann) {
        await deleteAnnotation(ann.id)
        this.#annotations = this.#annotations.filter(a => a.id !== ann.id)
        this.#rebuildAnnotationMap()
        if (ann.format === 'pdf') {
            this.surface?.deleteAnnotation(ann.id)
        } else if (ann.type === 'highlight' && ann.cfi) {
            this.view?.deleteAnnotation({ value: ann.cfi })
            this.surface?.deleteAnnotation(ann.cfi)
        }
        this.#updateBookmarkButton()
        this.#renderNotesTab()
    }

    #renderNotesTab() {
        const listEl = document.getElementById('notes-list')
        const countBadge = document.getElementById('notes-count-badge')
        const exportBtn = document.getElementById('export-notes-btn')
        if (!listEl) return

        if (countBadge) {
            countBadge.textContent = this.#annotations.length ? String(this.#annotations.length) : ''
            countBadge.hidden = !this.#annotations.length
        }
        if (exportBtn) exportBtn.hidden = !this.#annotations.length

        if (!this.#annotations.length) {
            listEl.innerHTML = `<div class="drawer-empty">No notes yet.</div>`
            return
        }

        listEl.innerHTML = this.#annotations.map(ann => {
            const pct = ann.fraction != null ? percentFmt.format(ann.fraction) : ''
            const pdfPage = this.#pdfAnnotationPage(ann)
            const pageLabel = ann.format === 'pdf' && pdfPage != null ? `Page ${pdfPage + 1}` : ''
            const meta = [ann.chapter, pageLabel, pct].filter(Boolean).join(' · ')
            if (ann.type === 'bookmark') {
                return `
                    <div class="note-item note-bookmark" data-note-id="${escapeHtml(ann.id)}">
                        <div class="note-item-head">
                            <span class="note-badge-bm">
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M5 3h14v18l-7-4-7 4V3z"/></svg>
                                Bookmark
                            </span>
                            <span class="note-meta">${escapeHtml([pageLabel, pct].filter(Boolean).join(' · '))}</span>
                            <button type="button" class="note-del-btn" data-del-note="${escapeHtml(ann.id)}" title="Delete">&times;</button>
                        </div>
                        <div class="note-bm-title">${escapeHtml(ann.chapter || 'Saved position')}</div>
                    </div>
                `
            }
            const color = resolveHighlightColor(ann.color)
            return `
                <div class="note-item" data-note-id="${escapeHtml(ann.id)}">
                    <div class="note-item-head">
                        <span class="note-color-swatch" style="background:${color.swatch}"></span>
                        <span class="note-meta">${escapeHtml(meta || 'Highlight')}</span>
                        <button type="button" class="note-del-btn" data-del-note="${escapeHtml(ann.id)}" title="Delete">&times;</button>
                    </div>
                    <blockquote class="note-quote" style="border-left-color:${color.swatch}">${escapeHtml(ann.text)}</blockquote>
                    ${ann.note ? `<p class="note-comment">${escapeHtml(ann.note)}</p>` : ''}
                </div>
            `
        }).join('')

        listEl.querySelectorAll('.note-item').forEach(el => {
            const id = el.dataset.noteId
            const ann = this.#annotations.find(a => a.id === id)
            el.addEventListener('click', e => {
                if (e.target.closest('.note-del-btn')) return
                if (ann) {
                    this.#navigateToAnnotation(ann).catch(err => console.error(err))
                    if (window.innerWidth < 900) this.closeDrawer()
                }
            })
            el.querySelector('.note-del-btn')?.addEventListener('click', async e => {
                e.stopPropagation()
                if (ann) await this.#removeAnnotation(ann)
            })
        })
    }

    #exportNotes() {
        if (!this.bookRecord || !this.#annotations.length) return
        const md = exportNotesMarkdown(this.bookRecord, this.#annotations)
        const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        const slug = (this.bookRecord.title || 'book').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
        a.href = url
        a.download = `${slug}-notes.md`
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 2000)
        this.#callbacks.onToast('Exported notes as Markdown')
    }

    // ---- Search ----
    async #runSearch(query) {
        const statusEl = document.getElementById('search-status')
        const progressEl = document.getElementById('search-progress-bar')
        const resultsEl = document.getElementById('search-results')
        const clearBtn = document.getElementById('book-search-clear')

        if (!query || !this.view || (this.view?.book?.isPDF && !this.surface)) {
            this.#clearSearch()
            return
        }

        const token = ++this.#searchToken
        if (clearBtn) clearBtn.hidden = false
        if (resultsEl) resultsEl.innerHTML = ''
        if (statusEl) statusEl.textContent = 'Searching...'
        if (progressEl) {
            progressEl.hidden = false
            progressEl.style.width = '4%'
        }

        let totalMatches = 0
        let searchSummary = null
        try {
            const theme = THEMES[this.settings.theme] || THEMES.light
            const isPdf = !!this.view?.book?.isPDF
            const results = isPdf
                ? this.surface.search(query)
                : this.view.search({
                    query,
                    draw: Overlayer.outline,
                    drawOptions: { color: theme.accent, width: 2 },
                })
            for await (const res of results) {
                if (token !== this.#searchToken) return
                if (res === 'done') break
                if (res.summary) {
                    searchSummary = res.summary
                    if (progressEl) progressEl.style.width = '100%'
                    continue
                }
                if (res.progress != null && progressEl) {
                    progressEl.style.width = `${Math.round(res.progress * 100)}%`
                } else if (res.subitems?.length) {
                    totalMatches += res.subitems.length
                    if (statusEl) {
                        statusEl.textContent = `${totalMatches} ${totalMatches === 1 ? 'match' : 'matches'} found...`
                    }
                    const group = document.createElement('div')
                    group.className = 'search-group'
                    const heading = document.createElement('div')
                    heading.className = 'search-group-title'
                    heading.textContent = res.label || 'Section'
                    group.append(heading)

                    for (const item of res.subitems) {
                        const btn = document.createElement('button')
                        btn.type = 'button'
                        btn.className = 'search-result-item'
                        const { pre = '', match = '', post = '' } = item.excerpt || {}
                        btn.innerHTML = `${escapeHtml(pre)}<mark>${escapeHtml(match)}</mark>${escapeHtml(post)}`
                        btn.addEventListener('click', () => {
                            if (item.pdfHit) {
                                this.surface?.goToPdfHit(item.pdfHit)
                            } else if (this.isContinuousMode) {
                                this.surface.goTo(item.cfi, true)
                            } else {
                                this.view?.select(item.cfi)
                            }
                            if (window.innerWidth < 900) this.closeDrawer()
                        })
                        group.append(btn)
                    }
                    resultsEl.append(group)
                }
            }
            if (token !== this.#searchToken) return
            if (progressEl) {
                // The PDF search generator emits a final progress-1 summary
                // even when hit caps stop the scan early; show the bar
                // completing before hiding it.
                progressEl.style.width = '100%'
                progressEl.hidden = false
            }
            if (statusEl) {
                const shown = Number.isFinite(searchSummary?.shown)
                    ? searchSummary.shown : totalMatches
                const truncated = !!searchSummary?.truncated
                if (!shown) {
                    statusEl.textContent = `No matches found for "${query}"`
                } else if (truncated) {
                    statusEl.textContent = `${shown}+ matches (first ${shown} shown)`
                } else {
                    statusEl.textContent = `${shown} ${shown === 1 ? 'match' : 'matches'} in book`
                }
            }
            if (progressEl) {
                const doneToken = token
                setTimeout(() => {
                    if (doneToken === this.#searchToken) progressEl.hidden = true
                }, 220)
            }
        } catch (err) {
            console.error('Search error:', err)
            if (statusEl) statusEl.textContent = 'Search is not supported for this book format.'
            if (progressEl) progressEl.hidden = true
        }
    }

    #clearSearch() {
        this.#searchToken++
        if (this.view?.book?.isPDF) this.surface?.clearSearch?.()
        else this.view?.clearSearch()
        const statusEl = document.getElementById('search-status')
        const progressEl = document.getElementById('search-progress-bar')
        const resultsEl = document.getElementById('search-results')
        const clearBtn = document.getElementById('book-search-clear')
        const inputEl = document.getElementById('book-search-input')
        if (statusEl) statusEl.textContent = ''
        if (progressEl) progressEl.hidden = true
        if (resultsEl) resultsEl.innerHTML = ''
        if (inputEl) inputEl.value = ''
        if (clearBtn) clearBtn.hidden = true
    }

    // ---- Docked Sidebar & Popovers ----
    openDrawer(tab = null) {
        this.#closeAppearancePopover()
        this.#drawerOpen = true
        // First drawer open for this book: run the deferred bare-label
        // enrichment now that the TOC is actually being looked at.
        this.#drainTocEnrich()
        const readerView = document.getElementById('reader-view')
        const toggleBtn = document.getElementById('drawer-toggle-btn')
        readerView?.classList.add('sidebar-open')
        document.getElementById('drawer')?.classList.add('open')
        document.getElementById('drawer-backdrop')?.classList.add('open')
        if (toggleBtn) {
            toggleBtn.classList.add('active')
            toggleBtn.setAttribute('aria-expanded', 'true')
        }
        if (tab) this.#setDrawerTab(tab)
        if (this.#activeTab === 'toc') {
            setTimeout(() => {
                document.querySelector('#toc-list [aria-current="page"]')
                    ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
            }, 60)
        }
        if (this.#activeTab === 'search') {
            setTimeout(() => document.getElementById('book-search-input')?.focus(), 120)
        }
        this.#reflowAfterSidebarToggle()
    }

    closeDrawer() {
        this.#drawerOpen = false
        const readerView = document.getElementById('reader-view')
        const toggleBtn = document.getElementById('drawer-toggle-btn')
        readerView?.classList.remove('sidebar-open')
        document.getElementById('drawer')?.classList.remove('open')
        document.getElementById('drawer-backdrop')?.classList.remove('open')
        if (toggleBtn) {
            toggleBtn.classList.remove('active')
            toggleBtn.setAttribute('aria-expanded', 'false')
        }
        this.#reflowAfterSidebarToggle()
    }

    #reflowAfterSidebarToggle() {
        setTimeout(() => {
            if (this.view?.renderer && !this.isContinuousMode && !this.view.isFixedLayout) {
                this.view.renderer.render?.()
            }
        }, 230)
    }

    toggleDrawer() {
        if (this.#drawerOpen) this.closeDrawer()
        else this.openDrawer()
    }

    #setDrawerTab(tab) {
        this.#activeTab = tab
        document.querySelectorAll('.drawer-tab').forEach(b => {
            b.classList.toggle('active', b.dataset.tab === tab)
            b.setAttribute('aria-selected', String(b.dataset.tab === tab))
        })
        document.querySelectorAll('.drawer-panel').forEach(p => {
            p.hidden = p.dataset.panel !== tab
        })
        if (tab === 'search') {
            setTimeout(() => document.getElementById('book-search-input')?.focus(), 60)
        }
    }

    #toggleAppearancePopover() {
        const pop = document.getElementById('appearance-popover')
        if (!pop) return
        const opening = pop.hidden
        if (opening) {
            this.#hideSelectionPopover()
            this.#hideAnnotationPopover()
            pop.hidden = false
        } else {
            pop.hidden = true
        }
        document.getElementById('appearance-btn')?.setAttribute('aria-expanded', String(opening))
    }

    #closeAppearancePopover() {
        const pop = document.getElementById('appearance-popover')
        if (pop) pop.hidden = true
        document.getElementById('appearance-btn')?.setAttribute('aria-expanded', 'false')
    }

    #setFocusMode(enabled) {
        // Scroll handlers call this on every qualifying event; when
        // the mode is unchanged there is no class write to make.
        // (#focusMode is only ever written here, and the class is
        // only ever toggled here, so the two cannot desync.)
        if (this.#focusMode === enabled) return
        this.#focusMode = enabled
        // The header height transition (220ms) changes clientHeight /
        // maxScroll; scrollTop rewrites during it are layout effects, not
        // user direction changes. Hold header direction handling off until
        // the transition settles.
        this.#headerTransitionUntil = performance.now() + 260
        this.#elReaderView?.classList.toggle('focus-mode', enabled)
    }

    #readerUiOpen() {
        return !this.#elAppearancePop?.hidden
            || !this.#elSelectionPop?.hidden
            || !this.#elAnnotationPop?.hidden
            || !this.#elLookupPop?.hidden
            || !this.#elFootnoteCard?.hidden
    }

    #cancelHeaderHide() {
        if (this.#headerHideTimer) {
            clearTimeout(this.#headerHideTimer)
            this.#headerHideTimer = null
        }
    }

    #cancelDockHide() {
        if (this.#dockHideTimer) {
            clearTimeout(this.#dockHideTimer)
            this.#dockHideTimer = null
        }
    }

    #showDock(holdMs = 2000) {
        this.#cancelDockHide()
        this.#dockHoldUntil = Math.max(this.#dockHoldUntil, Date.now() + holdMs)
        document.getElementById('reader-view')?.classList.add('dock-open')
    }

    #scheduleDockHide() {
        this.#cancelDockHide()
        const wait = Math.max(0, this.#dockHoldUntil - Date.now()) + 350
        this.#dockHideTimer = setTimeout(() => {
            this.#dockHideTimer = null
            if (this.#dockHovering) return
            if (Date.now() < this.#dockHoldUntil) {
                this.#scheduleDockHide()
                return
            }
            document.getElementById('reader-view')?.classList.remove('dock-open')
        }, wait)
    }

    #onDockHover(atBottom) {
        if (atBottom) this.#showDock()
        else if (!this.#dockHovering) this.#scheduleDockHide()
    }

    #onHeaderHover(atTop) {
        if (atTop) {
            this.#headerHovering = true
            this.#cancelHeaderHide()
            if (this.#focusMode) this.#setFocusMode(false)
        } else if (this.#headerHovering) {
            this.#headerHovering = false
            this.#scheduleHeaderHide()
        }
    }

    #scheduleHeaderHide() {
        this.#cancelHeaderHide()
        if (!this.#headerAutoHidden) return
        this.#headerHideTimer = setTimeout(() => {
            this.#headerHideTimer = null
            if (!this.#headerAutoHidden || this.#headerHovering) return
            if (this.#readerUiOpen()) return
            // Freeze the auto-hide while a pinch (or its commit) is in
            // flight; retry after the hold expires instead of dropping
            // the pending hide entirely.
            if (this.surface?.isPinchUiHeld?.()) {
                this.#scheduleHeaderHide()
                return
            }
            this.#setFocusMode(true)
        }, 650)
    }

    #toggleFullscreen() {
        if (!document.fullscreenElement) {
            document.documentElement.requestFullscreen?.().catch(() => {})
        } else {
            document.exitFullscreen?.().catch(() => {})
        }
    }

    #openBookInfoModal() {
        if (!this.bookRecord) return
        const b = this.bookRecord
        const body = document.getElementById('info-modal-body')
        if (!body) return

        const desc = stripHtmlTags(b.description)
        body.innerHTML = `
            <div class="info-grid">
                <div class="info-row"><span>Title</span><strong>${escapeHtml(b.title || 'Untitled')}</strong></div>
                ${b.author ? `<div class="info-row"><span>Author</span><strong>${escapeHtml(b.author)}</strong></div>` : ''}
                ${b.publisher ? `<div class="info-row"><span>Publisher</span><strong>${escapeHtml(b.publisher)}</strong></div>` : ''}
                ${b.language ? `<div class="info-row"><span>Language</span><strong>${escapeHtml(b.language)}</strong></div>` : ''}
                <div class="info-row"><span>Format</span><strong>${escapeHtml(b.format || 'EPUB')}</strong></div>
                <div class="info-row"><span>File Size</span><strong>${escapeHtml(formatBytes(b.fileSize))}</strong></div>
            </div>
            ${desc ? `<div class="info-desc"><h4>Description</h4><p>${escapeHtml(desc)}</p></div>` : ''}
        `
        this.#callbacks.onOpenModal('info-modal')
    }

    #onGlobalClick(e) {
        // PDF pages are in the main document (EPUB content is in iframes
        // and never reaches this handler). The PdfPageStack handles page
        // clicks itself; treating them as outside clicks here would hide
        // the selection popover the stack just opened on mouseup.
        if (this.view?.book?.isPDF && e.target.closest?.('#continuous-stage')) return
        const ap = document.getElementById('appearance-popover')
        if (ap && !ap.hidden && !ap.contains(e.target) && !e.target.closest('#appearance-btn')) {
            this.#closeAppearancePopover()
        }
        const annPop = document.getElementById('annotation-popover')
        if (annPop && !annPop.hidden && !annPop.contains(e.target)) {
            this.#hideAnnotationPopover()
        }
        const selPop = document.getElementById('selection-popover')
        if (selPop && !selPop.hidden && !selPop.contains(e.target)) {
            this.#hideSelectionPopover()
        }
        const moreMenu = document.getElementById('sel-more-menu')
        if (moreMenu && !moreMenu.hidden
            && !e.target.closest('#sel-more-menu') && !e.target.closest('#sel-more-btn')) {
            this.#closeSelectionMore()
        }
        const lookup = document.getElementById('lookup-popover')
        if (lookup && !lookup.hidden && !lookup.contains(e.target)) {
            this.#hideLookup()
        }
    }

    #onKeydown(e) {
        if (!this.view) return
        const tag = e.target?.tagName
        const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable

        if (e.key === 'Escape') {
            if (!document.getElementById('lookup-popover')?.hidden) return this.#hideLookup()
            if (!document.getElementById('sel-more-menu')?.hidden) return this.#closeSelectionMore()
            if (this.#ttsActive) return this.#stopTTS()
            if (!document.getElementById('footnote-card')?.hidden) return this.#closeFootnote()
            if (!document.getElementById('annotation-popover')?.hidden) return this.#hideAnnotationPopover()
            if (!document.getElementById('selection-popover')?.hidden) return this.#hideSelectionPopover()
            if (!document.getElementById('appearance-popover')?.hidden) return this.#closeAppearancePopover()
            if (this.#drawerOpen && window.innerWidth < 900) return this.closeDrawer()
            if (this.#focusMode) {
                this.#headerAutoHidden = false
                return this.#setFocusMode(false)
            }
            return
        }

        if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return

        if (this.isContinuousMode) {
            const cont = document.getElementById('continuous-stage')
            const down = e.key === 'ArrowDown' || e.key === 'PageDown'
                || e.key === 'j' || e.key === 'l'
            const up = e.key === 'ArrowUp' || e.key === 'PageUp'
                || e.key === 'k' || e.key === 'h'
            const page = e.key === ' '
            if (cont && (down || up || page)) {
                e.preventDefault()
                const dir = page ? (e.shiftKey ? -1 : 1) : (down ? 1 : -1)
                cont.scrollBy({
                    top: dir * Math.max(220, cont.clientHeight * 0.85),
                    behavior: 'smooth',
                })
                return
            }
        }

        switch (e.key) {
            case 'ArrowLeft':
            case 'PageUp':
            case 'h':
                if (!this.isContinuousMode) {
                    e.preventDefault()
                    this.view.goLeft()
                }
                break
            case 'ArrowRight':
            case 'PageDown':
            case 'l':
                if (!this.isContinuousMode) {
                    e.preventDefault()
                    this.view.goRight()
                }
                break
            case ' ':
                if (!this.isContinuousMode) {
                    e.preventDefault()
                    if (e.shiftKey) this.view.prev()
                    else this.view.next()
                }
                break
            case 'k':
                if (!this.isContinuousMode) {
                    e.preventDefault()
                    this.view.prev()
                }
                break
            case 'j':
                if (!this.isContinuousMode) {
                    e.preventDefault()
                    this.view.next()
                }
                break
            case 't':
                e.preventDefault()
                this.toggleDrawer()
                break
            case '/':
                e.preventDefault()
                this.openDrawer('search')
                break
            case 'a':
                e.preventDefault()
                this.#toggleAppearancePopover()
                break
            case 'b':
                e.preventDefault()
                this.#toggleBookmark()
                break
            case 'f':
                e.preventDefault()
                this.#toggleFullscreen()
                break
            case '?':
                e.preventDefault()
                this.#callbacks.onOpenModal('shortcuts-modal')
                break
        }
    }
}
