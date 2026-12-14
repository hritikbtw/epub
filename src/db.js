const DB_NAME = 'folio-ebook-reader-db'
const DB_VERSION = 3

// Covers at thumbnail size (typically 10-50KB) are duplicated onto the
// meta record so the library shelf can render them from a meta-only
// listing. Oversized covers live only in `bookFiles`, like the file.
const META_COVER_MAX_BYTES = 512000
const isSmallCover = cover =>
    cover instanceof Blob && cover.size > 0 && cover.size <= META_COVER_MAX_BYTES

let dbPromise = null

const openDB = () => {
    if (dbPromise) return dbPromise
    let promise
    promise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        let blocked = false
        req.onupgradeneeded = e => {
            const db = req.result
            // Fall back to store presence if an engine does not surface
            // oldVersion: v2+ DBs already have bookFiles, v1 DBs do not.
            // (Misreading a v2 DB as v1 would run the split below over
            // meta-only records and clobber bookFiles with nulls.)
            const hadBooksStore = db.objectStoreNames.contains('books')
            const hadBookFilesStore = db.objectStoreNames.contains('bookFiles')
            const oldVersion = e.oldVersion ?? (hadBookFilesStore ? 2 : (hadBooksStore ? 1 : 0))
            if (!db.objectStoreNames.contains('books')) {
                const store = db.createObjectStore('books', { keyPath: 'id' })
                store.createIndex('lastOpenedAt', 'lastOpenedAt', { unique: false })
                store.createIndex('addedAt', 'addedAt', { unique: false })
            }
            if (!db.objectStoreNames.contains('annotations')) {
                const store = db.createObjectStore('annotations', { keyPath: 'id' })
                store.createIndex('bookId', 'bookId', { unique: false })
            }
            if (!db.objectStoreNames.contains('bookFiles')) {
                db.createObjectStore('bookFiles', { keyPath: 'id' })
            }
            // v1 -> v2: move each book's file blob (and any oversized
            // cover) out of the `books` record into `bookFiles`
            // ({id, file, cover}, written once at import) so progress
            // patches and library listings never clone the (potentially
            // 100s of MB) file blob. A small cover stays on the meta
            // record as well, for shelf rendering from meta-only listings.
            // This must stay synchronous inside the upgrade transaction:
            // the cursor callbacks keep it alive, and no await may be
            // added here or the rewrite could be split across transactions.
            if (oldVersion >= 1 && oldVersion < 2) {
                const upgradeTx = req.transaction
                const booksStore = upgradeTx.objectStore('books')
                const filesStore = upgradeTx.objectStore('bookFiles')
                const cursorReq = booksStore.openCursor()
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result
                    if (!cursor) return
                    const { file, cover, ...meta } = cursor.value
                    filesStore.put({ id: cursor.value.id, file: file ?? null, cover: cover ?? null })
                    // Small thumbnails stay on the meta record too (for the
                    // shelf); oversized covers live only in bookFiles.
                    if (isSmallCover(cover)) meta.cover = cover
                    cursor.update(meta)
                    cursor.continue()
                }
            }
            // v2 -> v3: backfill the small-cover thumbnail onto meta
            // records that predate keeping it there (round-1 v2 DBs
            // stripped cover from meta unconditionally). bookFiles is
            // read-only here. Kept separate from the v1 block above:
            // widening that condition to <3 would re-run the split over
            // already-split records and overwrite bookFiles file/cover
            // with null. Same upgrade-tx synchrony rules as above.
            if (oldVersion === 2) {
                const upgradeTx = req.transaction
                const booksStore = upgradeTx.objectStore('books')
                const filesStore = upgradeTx.objectStore('bookFiles')
                const cursorReq = filesStore.openCursor()
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result
                    if (!cursor) return
                    const { id, cover } = cursor.value
                    if (isSmallCover(cover)) {
                        const metaReq = booksStore.get(id)
                        metaReq.onsuccess = () => {
                            const meta = metaReq.result
                            if (meta && !isSmallCover(meta.cover)) {
                                const { file: _file, ...rest } = meta
                                booksStore.put({ ...rest, cover })
                            }
                        }
                    }
                    cursor.continue()
                }
            }
        }
        req.onsuccess = () => {
            const db = req.result
            // Multi-tab: another tab upgraded/deleted the DB. Close this
            // connection so its upgrade is not blocked forever, and drop
            // the cached promise so the next call reopens at the new
            // version instead of handing out a closed handle.
            db.onversionchange = () => {
                try { db.close() } catch { /* already closed */ }
                if (dbPromise === promise) dbPromise = null
            }
            // We already rejected via onblocked; do not hand out (leak)
            // a connection nobody is waiting for when the block clears.
            if (blocked) {
                db.close()
                return
            }
            resolve(db)
        }
        req.onerror = () => {
            if (!blocked && dbPromise === promise) dbPromise = null
            reject(req.error)
        }
        // Blocked by another tab holding an older-version connection
        // open. Reject (retryable) rather than hang forever: callers
        // surface the error, and dbPromise is reset so a retry can
        // reopen once the blocker goes away.
        req.onblocked = () => {
            blocked = true
            if (dbPromise === promise) dbPromise = null
            console.warn('[folio-db] IndexedDB open blocked by another connection; rejecting so the caller can retry')
            reject(new Error('IndexedDB open blocked by another connection (retryable)'))
        }
    })
    dbPromise = promise
    return dbPromise
}

const tx = async (storeName, mode, fn) => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, mode)
        const store = transaction.objectStore(storeName)
        let result
        try {
            result = fn(store)
        } catch (err) {
            reject(err)
            return
        }
        // Resolve on transaction completion, NOT on request success:
        // a request can succeed and the transaction still abort later
        // (e.g. quota exceeded at commit), which must not look like a
        // successful write to saveAnnotation/deleteAnnotation callers.
        if (result && typeof result.onsuccess !== 'undefined') {
            const request = result
            request.onsuccess = () => { result = request.result }
            request.onerror = () => reject(request.error)
        }
        transaction.oncomplete = () => resolve(result)
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
    })
}

// Meta record as stored in `books`: never the file blob, and the cover
// only when it is a small thumbnail (see META_COVER_MAX_BYTES) so shelf
// rendering stays cheap. Oversized covers live solely in `bookFiles`.
// Strip defensively in case a record still carries a file (e.g. written
// before the v2 migration ran).
const toBookMeta = book => {
    const { file: _file, ...meta } = book
    if (!isSmallCover(meta.cover)) delete meta.cover
    return meta
}

export const getAllBooks = async () => {
    const books = await tx('books', 'readonly', store => store.getAll())
    return (books || []).map(toBookMeta)
}

// Meta-only record (no file blob; small cover only), or undefined when
// there is no such book. For existence/meta checks that must not clone
// the file blob the way getBook does.
export const getBookMeta = async id => {
    const book = await tx('books', 'readonly', store => store.get(id))
    return book ? toBookMeta(book) : book
}

// Merged meta + file/cover, for opening a book in the reader. Returns
// undefined when there is no such book (as the old single-store get did).
// The cover prefers `bookFiles` (the full-size original) and falls back
// to the small thumbnail kept on the meta record. Both records are read
// in ONE readonly transaction so a concurrent delete/update in another
// tab cannot tear the pair (meta from before, file from after).
export const getBook = async id => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(['books', 'bookFiles'], 'readonly')
        const bookReq = transaction.objectStore('books').get(id)
        const fileReq = transaction.objectStore('bookFiles').get(id)
        let book
        let fileRecord
        bookReq.onsuccess = () => { book = bookReq.result }
        fileReq.onsuccess = () => { fileRecord = fileReq.result }
        transaction.oncomplete = () => {
            if (!book) return resolve(book)
            if (!fileRecord) return resolve(book)
            const meta = toBookMeta(book)
            resolve({ ...meta, file: fileRecord.file, cover: fileRecord.cover ?? meta.cover ?? null })
        }
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
    })
}

// Splits the record internally: meta goes to `books` (plus the cover
// when it is a small thumbnail), file/cover go to `bookFiles`.
// Sentinel semantics are symmetric for blobs and meta fields:
// `undefined` means "unspecified, keep the stored value" (an absent key
// reads as undefined), while `null` is an intentional clear. So a
// partial/meta-only record merges over the stored meta record instead
// of clobbering omitted fields, and `bookFiles` is only rewritten for
// the halves actually supplied. The merge is meta-to-meta only: the
// split purity (file never lands in `books`) is preserved by running
// the stored record through toBookMeta first.
export const saveBook = async bookRecord => {
    const { file, cover, ...meta } = bookRecord
    const hasFile = file !== undefined
    const hasCover = cover !== undefined
    for (const key of Object.keys(meta)) {
        if (meta[key] === undefined) delete meta[key]
    }
    const db = await openDB()
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(['books', 'bookFiles'], 'readwrite')
        const booksStore = transaction.objectStore('books')
        const filesStore = transaction.objectStore('bookFiles')
        const metaReq = booksStore.get(bookRecord.id)
        metaReq.onsuccess = () => {
            const existingMeta = metaReq.result ? toBookMeta(metaReq.result) : {}
            const mergedMeta = { ...existingMeta, ...meta }
            if (hasCover) {
                if (isSmallCover(cover)) mergedMeta.cover = cover
                else delete mergedMeta.cover
            }
            booksStore.put(mergedMeta)
            if (hasFile || hasCover) {
                const getReq = filesStore.get(bookRecord.id)
                getReq.onsuccess = () => {
                    const existing = getReq.result
                    filesStore.put({
                        id: bookRecord.id,
                        file: hasFile ? (file ?? null) : (existing?.file ?? null),
                        cover: hasCover ? (cover ?? null) : (existing?.cover ?? null),
                    })
                }
            }
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
    })
    return bookRecord
}

// Writes only the cover halves (meta thumbnail if small + bookFiles
// cover) in one transaction, without reading/rewriting the file blob.
// Used for deferred PDF covers captured after first open.
export const updateBookCover = async (id, cover) => {
    const db = await openDB()
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(['books', 'bookFiles'], 'readwrite')
        const booksStore = transaction.objectStore('books')
        const filesStore = transaction.objectStore('bookFiles')
        const metaReq = booksStore.get(id)
        metaReq.onsuccess = () => {
            const meta = metaReq.result
            if (meta) {
                if (isSmallCover(cover)) meta.cover = cover
                else delete meta.cover
                booksStore.put(meta)
            }
            const fileReq = filesStore.get(id)
            fileReq.onsuccess = () => {
                const existing = fileReq.result || { id, file: null }
                filesStore.put({ ...existing, id, cover: cover ?? null })
            }
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
    })
}

// Patches ONLY the meta record, in a single transaction: read meta,
// merge, put meta. The file blob in `bookFiles` is never read or
// rewritten, so a progress tick costs no blob clone. `cover` in a
// patch is ignored entirely: the bookFiles cover is authoritative and
// the meta thumbnail is only written at import/migration time, so a
// stray cover patch must neither replace nor delete the thumbnail.
// (No caller patches cover today.)
export const updateBookProgress = async (id, patch) => {
    const db = await openDB()
    let updated = null
    await new Promise((resolve, reject) => {
        const transaction = db.transaction('books', 'readwrite')
        const store = transaction.objectStore('books')
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const existing = getReq.result
            if (!existing) return
            const { file: _patchFile, cover: _patchCover, ...patchMeta } = patch || {}
            updated = { ...toBookMeta(existing), ...patchMeta }
            store.put(updated)
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
    })
    return updated
}

export const deleteBook = async id => {
    const db = await openDB()
    await new Promise((resolve, reject) => {
        const transaction = db.transaction(['books', 'bookFiles', 'annotations'], 'readwrite')
        transaction.objectStore('books').delete(id)
        transaction.objectStore('bookFiles').delete(id)
        const annStore = transaction.objectStore('annotations')
        const idx = annStore.index('bookId')
        const cursorReq = idx.openCursor(IDBKeyRange.only(id))
        cursorReq.onsuccess = e => {
            const cursor = e.target.result
            if (cursor) {
                cursor.delete()
                cursor.continue()
            }
        }
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
    })
}

export const getAnnotations = async bookId => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const transaction = db.transaction('annotations', 'readonly')
        const idx = transaction.objectStore('annotations').index('bookId')
        const req = idx.getAll(IDBKeyRange.only(bookId))
        req.onsuccess = () => {
            const list = req.result || []
            list.sort((a, b) => (a.fraction ?? 0) - (b.fraction ?? 0) || a.createdAt - b.createdAt)
            resolve(list)
        }
        req.onerror = () => reject(req.error)
    })
}

export const saveAnnotation = async annotation => {
    await tx('annotations', 'readwrite', store => store.put(annotation))
    return annotation
}

export const deleteAnnotation = async id => {
    await tx('annotations', 'readwrite', store => store.delete(id))
}
