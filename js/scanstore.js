/*
 * Scan images and their bubble measurements, kept in this browser's IndexedDB so a
 * sheet can be reviewed and re-read after the tab is closed. One record per result id.
 * Every call fails soft: without IndexedDB (private windows, file:// in some browsers)
 * images simply last for the session, as before.
 */
(function (g) {
  'use strict';
  const DB = 'lambdagrader-scans';
  const STORE = 'scans';
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res) => {
      try {
        const req = g.indexedDB.open(DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => res(req.result);
        req.onerror = () => res(null);
        req.onblocked = () => res(null);
      } catch {
        res(null);
      }
    });
    return dbp;
  }

  async function run(mode, fn) {
    const db = await open();
    if (!db) return undefined;
    return new Promise((res) => {
      try {
        const tx = db.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => res(req ? req.result : true);
        tx.onerror = tx.onabort = () => res(undefined);
      } catch {
        res(undefined);
      }
    });
  }

  /** rec: {blob, w, h, scale, read, examId} */
  const put = (id, rec) => run('readwrite', (s) => { s.put(rec, id); });
  const get = (id) => run('readonly', (s) => s.get(id));
  const remove = (ids) => run('readwrite', (s) => { for (const id of [].concat(ids)) s.delete(id); });
  const keys = () => run('readonly', (s) => s.getAllKeys()).then((k) => k || []);
  const clear = () => run('readwrite', (s) => { s.clear(); });

  /** Approximate bytes used by stored images. */
  async function bytes() {
    let n = 0;
    await run('readonly', (s) => {
      const req = s.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return;
        n += (c.value && c.value.blob && c.value.blob.size) || 0;
        c.continue();
      };
      return null;
    });
    return n;
  }

  g.ScanStore = { put, get, remove, keys, clear, bytes };
})(window);
