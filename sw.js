/* Folio service worker: offline app shell + runtime cache.
   Bump CACHE_VERSION whenever the precached shell changes; obsolete
   caches are deleted on activate. Same-origin GETs are cache-first
   (the app is fully static), navigations are network-first with an
   offline fallback to the cached shell. Cross-origin requests (AI
   endpoints, lookup APIs) and Range requests are never intercepted. */

const CACHE_VERSION = 'folio-static-v17'

const CORE = [
    './',
    './index.html',
    './styles.css',
    './src/reader.css',
    './src/ai/ai.css',
    './favicon.svg',
    './manifest.webmanifest',
    './vendor/fonts/fonts.css',
    './src/app.js',
    './src/library.js',
    './src/reader.js',
    './src/db.js',
    './src/utils.js',
    './src/themes.js',
    './vendor/foliate-js/view.js',
    './vendor/foliate-js/epubcfi.js',
    './vendor/foliate-js/progress.js',
    './vendor/foliate-js/overlayer.js',
    './vendor/foliate-js/text-walker.js',
    './vendor/foliate-js/footnotes.js',
    // Lazy surfaces/engines: precached so a first offline open works
    // without prior online use. PDFium replaces PDF.js: the 4.65MB
    // pdfium.wasm IS precached (~4.4MiB at install, accepted for the
    // offline-first goal so a first offline PDF open needs no prior
    // online use); the old pdf.js worker/css are gone from CORE and
    // drop out of runtime caches via the version bump above.
    './src/continuous-scroll.js',
    './src/pdf-stack.js',
    './vendor/foliate-js/epub.js',
    './vendor/foliate-js/paginator.js',
    './vendor/foliate-js/fixed-layout.js',
    './vendor/foliate-js/search.js',
    './vendor/foliate-js/tts.js',
    './vendor/foliate-js/pdf.js',
    './vendor/pdfium/pdfium.wasm',
    './vendor/pdfium/index.browser.js',
    './src/pdfium-worker.js',
    './src/pdfium-client.js',
    // PDFium standard-font priming (worker ensureInit fetches this
    // TTF and text-loads a generated 1-page PDF embedding it, so
    // non-embedded standard-font pages render/text on a cold start).
    // Precached so the priming also works on a first offline open.
    './vendor/foliate-js/vendor/pdfjs/standard_fonts/LiberationSans-Regular.ttf',
    './src/ai/panel.js',
    './src/ai/agent.js',
    './src/ai/markdown.js',
    './src/ai/stream-markdown.js',
    './src/ai/sessions.js',
    './src/ai/tools.js',
    './src/ai/prompt.js',
    './src/ai/diagrams.js',
    './src/ai/epub-context.js',
    './vendor/temml/Temml-Local.css',
]

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_VERSION)
        // allSettled: one missing asset must not sink the whole install.
        await Promise.allSettled(CORE.map(url => cache.add(url)))
        await self.skipWaiting()
    })())
})

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys()
        await Promise.all(names
            .filter(name => name !== CACHE_VERSION)
            .map(name => caches.delete(name)))
        await self.clients.claim()
    })())
})

self.addEventListener('fetch', event => {
    const { request } = event
    if (request.method !== 'GET') return
    const url = new URL(request.url)
    if (url.origin !== self.location.origin) return
    if (request.headers.has('range')) return

    if (request.mode === 'navigate') {
        event.respondWith((async () => {
            try {
                const fresh = await fetch(request)
                const cache = await caches.open(CACHE_VERSION)
                cache.put('./index.html', fresh.clone())
                return fresh
            } catch {
                const cache = await caches.open(CACHE_VERSION)
                return (await cache.match('./index.html'))
                    || (await cache.match('./'))
                    || Response.error()
            }
        })())
        return
    }

    // Network-first with cache fallback: online clients always get the
    // current deploy (no stale module window after an update), offline
    // clients are served from the precached/runtime cache.
    event.respondWith((async () => {
        const cache = await caches.open(CACHE_VERSION)
        try {
            const response = await fetch(request)
            if (response.ok && response.type === 'basic') {
                cache.put(request, response.clone())
            }
            return response
        } catch {
            const cached = await cache.match(request)
            if (cached) return cached
            return Response.error()
        }
    })())
})
