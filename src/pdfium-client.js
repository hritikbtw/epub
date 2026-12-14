// PdfiumBook: fixed client API over the PDFium WASM worker
// (src/pdfium-worker.js). One singleton worker, one document at a
// time; every worker call is serialized through a single module-level
// FIFO queue (the wasm instance is single-threaded state -- renders,
// text, links etc. must never interleave on the open document).
//
// Render protocol:
// - base/crop: renderPage(i, canvas, {outW, outH, offsetX, offsetY,
//   fullW, fullH}) -- worker rasterizes fit to (fullW x fullH)
//   (defaults outW x outH) and crops [offsetX..+outW) x
//   [offsetY..+outH) into the returned bitmap. Bit-exact vs base.
// - region (opt-in sharp clips): {region:{x, y, w, h}} in OUTPUT
//   px of the full-page render at (fullW x fullH) scale; region.x/y
//   replace offsetX/offsetY, outW/outH are the returned bitmap
//   size (caller should set them to region.w/h). For effective
//   page rotation 0 the worker renders only the clip via
//   RenderPageBitmapWithMatrix (translate -x,-y; clip = bitmap);
//   for rotated pages, or if that matrix render comes back blank,
//   it transparently falls back to the crop protocol above.
//   Caps: region mode outW*outH (bitmap), crop mode fullW*fullH;
//   over-cap throws RangeError code 'render-too-large' client-side
//   (worker enforces the same caps before allocating).
//
// Invariants preserved from the PDF.js stack this replaces:
// - getPageDims returns DISPLAY dims at scale 1 (swapped for 90/270
//   rotation), matching pdf.js getViewport({scale:1}) semantics.
// - Text chars are in PDF user space: origin bottom-left, y up,
//   unrotated page coordinates; u = unicode codepoint (0 = unknown).
// - TOC hrefs are JSON.stringify({page, top, left}) with top/left
//   in points in unrotated-page basis (see pdfium-worker.js), or null.
//   (Client renderPage rotation fields are DEGREES; worker-internal
//   rotation stays quarter-turns 0-3.)

const RENDER_MAX_PIXELS = 24_000_000 // worker enforces the same cap
const RENDER_MAX_EDGE = 16_384 // worker enforces the same edge cap

let sharedWorker = null
let nextId = 1
let activeBook = null
const pending = new Map()

// One FIFO queue for ALL calls on the shared worker, across books.
let queueTail = Promise.resolve()
function enqueue(task) {
  const run = queueTail.then(task, task)
  queueTail = run.then(() => {}, () => {})
  return run
}

// Post one RPC now (caller has already taken the FIFO queue slot).
// Resolves with the full worker reply message; callers unwrap .result
// (render also takes the transferred .bitmap).
function postNow(type, payload = {}, transfer = []) {
  const worker = ensureWorker()
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    try {
      worker.postMessage({ id, type, ...payload }, transfer)
    } catch (err) {
      pending.delete(id)
      reject(err)
    }
  })
}

// Serialized stateless RPC (no PdfiumBook liveness checks).
function rpcRaw(type, payload = {}, transfer = []) {
  return enqueue(() => postNow(type, payload, transfer))
}

let warmPromise = null
// Spawn the singleton worker and initialize the WASM module (incl.
// font priming) without opening a document. Idempotent: concurrent
// and repeat calls share the same promise; a failed warm-up clears
// the cache so a later call can retry. app.js calls this guarded.
export function warmPdfiumWorker() {
  if (!warmPromise) {
    warmPromise = rpcRaw('warm').then(
      () => undefined,
      err => { warmPromise = null; throw err },
    )
  }
  return warmPromise
}

function ensureWorker() {
  if (sharedWorker) return sharedWorker
  const worker = new Worker(new URL('./pdfium-worker.js', import.meta.url), { type: 'module' })
  worker.onmessage = e => {
    const msg = e.data || {}
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.type === 'error') {
      entry.reject(makeWorkerError(msg.error || {}))
    } else {
      entry.resolve(msg)
    }
  }
  worker.onerror = e => {
    const err = new Error(e?.message || 'pdfium worker error')
    for (const [, entry] of pending) entry.reject(err)
    pending.clear()
  }
  sharedWorker = worker
  return worker
}

function makeWorkerError(info) {
  if (info.password || info.code === 'password') {
    const err = new Error('Password-protected PDF')
    err.code = 'password'
    return err
  }
  const err = new Error(info.message || 'pdfium worker error')
  if (info.code) err.code = info.code
  return err
}

export class PdfiumBook {
  #dead = false
  #pageCount = 0
  #metadata = {}
  #toc = []
  #dimsCache = new Map()

  static async open(fileOrBlob) {
    if (!fileOrBlob || typeof fileOrBlob.arrayBuffer !== 'function') {
      throw new TypeError('PdfiumBook.open expects a Blob/File')
    }
    const bytes = await fileOrBlob.arrayBuffer()
    const book = new PdfiumBook()
    activeBook = book
    try {
      // TRANSFER (not clone): the worker copies the bytes into its
      // own wasm malloc and keeps that buffer alive for the whole
      // document lifetime (FPDF_LoadMemDocument does not copy --
      // see pdfium-worker.js docFilePtr note). Cloning would hold
      // two full copies of large books; transferring moves ours.
      const msg = await book.#rpc('open', { data: bytes }, [bytes])
      const result = msg.result || {}
      book.#pageCount = result.pageCount
      book.#metadata = result.metadata || {}
      book.#toc = result.toc || []
      return book
    } catch (err) {
      book.#dead = true
      if (activeBook === book) activeBook = null
      throw err
    }
  }

  get pageCount() { return this.#pageCount }
  get metadata() { return this.#metadata }
  get toc() { return this.#toc }

  #assertLive() {
    if (this.#dead) throw new Error('PdfiumBook is closed')
    // The shared worker holds exactly one document: once another
    // book has opened, this instance's document is gone.
    if (activeBook && activeBook !== this) {
      throw new Error('PdfiumBook superseded by another open book')
    }
  }

  // Serialized RPC via postNow; liveness re-checked at run time
  // (a destroy() queued ahead of us wins).
  #rpc(type, payload = {}, transfer = []) {
    return enqueue(() => {
      if (type !== 'close') this.#assertLive()
      return postNow(type, payload, transfer)
    })
  }

  async getPageDims(i) {
    this.#assertLive()
    const cached = this.#dimsCache.get(i)
    if (cached) return cached
    const promise = this.#rpc('dims', { index: i }).then(msg => {
      const dims = {
        width: msg.result.width,
        height: msg.result.height,
        // Worker reports quarter-turns (0-3); the fixed client API
        // (like pdf.js getViewport) uses DEGREES (0/90/180/270).
        rotation: (msg.result.rotation || 0) * 90,
        userUnit: 1,
      }
      this.#dimsCache.set(i, dims)
      return dims
    })
    this.#dimsCache.set(i, promise)
    promise.catch(() => {
      if (this.#dimsCache.get(i) === promise) this.#dimsCache.delete(i)
    })
    return promise
  }

  // fullW/fullH: full-page pixel size at the target scale (sharp
  // clips). The worker rasterizes fit to (fullW,fullH) and crops
  // [offsetX..+outW) x [offsetY..+outH) into the returned bitmap.
  // Defaults to outW/outH (plain full-page render, offset ignored
  // unless given). Area over the cap is rejected client-side with
  // a typed RangeError (.code === 'render-too-large') before any
  // worker allocation -- the worker enforces the same cap.
  async renderPage(i, canvas, { outW, outH, offsetX = 0, offsetY = 0, fullW, fullH, region } = {}) {
    this.#assertLive()
    const w = Math.round(outW ?? canvas?.width ?? 0)
    const h = Math.round(outH ?? canvas?.height ?? 0)
    if (!(w > 0 && h > 0)) throw new RangeError('renderPage requires positive outW/outH')
    const fw = Math.round(fullW ?? w)
    const fh = Math.round(fullH ?? h)
    if (!(fw > 0 && fh > 0)) throw new RangeError('renderPage requires positive fullW/fullH')
    const useRegion = !!region && typeof region === 'object'
    const tooLarge = (a, b) => {
      const err = new RangeError(`render area ${a}x${b} exceeds ${RENDER_MAX_PIXELS} pixels`)
      err.code = 'render-too-large'
      return err
    }
    const edgeTooLarge = (a, b) => {
      const err = new RangeError(`render edge ${a}x${b} exceeds ${RENDER_MAX_EDGE} pixels`)
      err.code = 'render-too-large'
      err.edge = true
      return err
    }
    // Region mode allocates only the clip-sized bitmap on the fast
    // path; its crop fallback re-checks fullW*fullH in the worker.
    if (w > RENDER_MAX_EDGE || h > RENDER_MAX_EDGE) throw edgeTooLarge(w, h)
    if (!useRegion && (fw > RENDER_MAX_EDGE || fh > RENDER_MAX_EDGE)) {
      throw edgeTooLarge(fw, fh)
    }
    if (useRegion ? w * h > RENDER_MAX_PIXELS : fw * fh > RENDER_MAX_PIXELS) {
      throw tooLarge(useRegion ? w : fw, useRegion ? h : fh)
    }
    const msg = await this.#rpc('render', {
      index: i, outW: w, outH: h,
      offsetX: Math.round(offsetX) || 0,
      offsetY: Math.round(offsetY) || 0,
      fullW: fw, fullH: fh,
      region: useRegion ? {
        x: Math.round(region.x || 0) | 0,
        y: Math.round(region.y || 0) | 0,
        w: Math.round(region.w || w) | 0,
        h: Math.round(region.h || h) | 0,
      } : null,
    })
    const bitmap = msg.bitmap
    if (!bitmap) throw new Error('pdfium render returned no bitmap')
    try {
      canvas.getContext('2d').drawImage(bitmap, 0, 0)
    } finally {
      try { bitmap.close() } catch { /* already closed */ }
    }
    return { width: msg.result?.width ?? bitmap.width ?? w, height: msg.result?.height ?? bitmap.height ?? h }
  }

  async getText(i) {
    this.#assertLive()
    const msg = await this.#rpc('text', { index: i })
    const { u = [], box = [], fs = [], pageW, pageH, rotation } = msg.result || {}
    const chars = new Array(u.length)
    for (let k = 0; k < u.length; k++) {
      chars[k] = {
        u: u[k] | 0,
        x0: box[k * 4],
        y0: box[k * 4 + 1],
        x1: box[k * 4 + 2],
        y1: box[k * 4 + 3],
        fs: fs[k],
      }
    }
    // Worker rotation is quarter-turns (0-3); expose degrees here
    // too so it compares equal to getPageDims().rotation.
    return { chars, pageW, pageH, rotation: (rotation || 0) * 90 }
  }

  async getLinks(i) {
    this.#assertLive()
    const msg = await this.#rpc('links', { index: i })
    return msg.result || []
  }

  async getAnnotations(i) {
    this.#assertLive()
    const msg = await this.#rpc('annotations', { index: i })
    return msg.result || []
  }

  // Marks this book dead synchronously (later calls throw) and
  // closes the worker document if this book is the active one. The
  // singleton worker itself is kept for the next book. Idempotent.
  // A superseded book must NOT send close -- it would close the
  // document that replaced it.
  destroy() {
    if (this.#dead) return Promise.resolve()
    const wasActive = activeBook === this
    this.#dead = true
    if (wasActive) activeBook = null
    this.#dimsCache.clear()
    if (!wasActive) return Promise.resolve()
    return postNowEnqueuedClose()
  }
}

function postNowEnqueuedClose() {
  return enqueue(() => postNow('close')).catch(() => {})
}
