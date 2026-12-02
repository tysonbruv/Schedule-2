/* Receipt originals live outside the JSON tax ledger. Each account has its own
   IndexedDB namespace and private Supabase folder. Guest files stay local. */
'use strict';
window.createReceiptPhotoStore = function ({getScope, getCloud}) {
  const BUCKET = 'lawn-receipts';
  const ROOT = new URL('.', location.href).pathname;
  let database;
  const running = new Map();
  function openDatabase() {
    if (!database) database = new Promise((resolve, reject) => {
      const request = indexedDB.open('lawn-receipt-originals-v1', 2);
      request.onupgradeneeded = () => {
        const store = request.result.objectStoreNames.contains('photos')
          ? request.transaction.objectStore('photos') : request.result.createObjectStore('photos', {keyPath:'key'});
        if (!store.indexNames.contains('pendingScope')) store.createIndex('pendingScope','pendingScope');
        const cursor = store.openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;if (!row) return;
          if (row.value.pending && !row.value.pendingScope)
            row.update({...row.value,pendingScope:row.value.key.slice(0,row.value.key.lastIndexOf('|')+1)});
          row.continue();
        };
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error('Photo storage is unavailable. Check device storage or browser privacy settings.'));
    }).catch(error => { database = null; throw error; });
    return database;
  }
  async function records(mode, action) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('photos', mode);
      const request = action(tx.objectStore('photos'));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(new Error('The photo could not be saved on this device. Check available storage.'));
    });
  }
  const read = key => records('readonly', store => store.get(key));
  const write = value => records('readwrite', store => store.put(value));
  function connect(scope) {
    const prefix = ROOT + '|' + scope + '|';
    function check() {
      if (scope !== getScope()) throw new Error('The account changed. Reopen Tax to continue.');
    }
    function valid(id) {
      if (!/^[a-zA-Z0-9-]{10,100}$/.test(id || '')) throw new Error('Invalid receipt reference.');
      return prefix + id;
    }
    function cloud() { check(); return scope.startsWith('user.') ? getCloud() : null; }
    const path = id => scope.slice(5) + '/' + id;
    async function syncOne(id) {
      check();
      const client = cloud();
      const record = await read(valid(id));
      check();
      if (!client || !record || !record.pending) return;
      const bucket = client.storage.from(BUCKET);
      const result = record.deleted
        ? await bucket.remove([path(id)])
        : await bucket.upload(path(id), record.blob, {upsert:true, contentType:record.blob.type || 'image/jpeg'});
      check();
      if (result.error) throw new Error('Original saved on this device; photo backup is pending. Check your connection and receipt storage setup.');
      const latest = await read(valid(id));
      check();
      // A delete made during an upload must win. Keep its pending tombstone.
      if (latest && latest.revision === record.revision) await write({...latest, pending:false, pendingScope:''});
    }
    async function sync() {
      check();
      if (!cloud()) return;
      if (running.has(prefix)) return running.get(prefix);
      const job = (async () => {
        // Drain new saves/deletes made while a previous upload was in flight.
        while (true) {
          check();
          const all = await records('readonly', store => store.index('pendingScope').getAll(prefix));
          const pending = all.filter(record => record.pending);
          if (!pending.length) return;
          for (const record of pending) await syncOne(record.id);
        }
      })().finally(() => running.delete(prefix));
      running.set(prefix, job);
      return job;
    }
    return {
      async put(id, blob) {
        check();
        if (!['[object Blob]','[object File]'].includes(Object.prototype.toString.call(blob)) || !/^image\/(jpeg|png|webp|heic|heif)$/.test(blob.type) || !blob.size || blob.size > 12 * 1024 * 1024)
          throw new Error('Choose a JPEG, PNG, WebP or HEIC photo below 12 MB.');
        const key = valid(id);
        await write({key,id,blob,pending:scope.startsWith('user.'),pendingScope:scope.startsWith('user.')?prefix:'',deleted:false,revision:crypto.randomUUID()});
        check();
        // Saving a deduction is local-first. Network retries never hold up Save.
        sync().catch(() => {});
      },
      async get(id) {
        check();
        const key = valid(id);
        const local = await read(key);
        check();
        if (local?.deleted) throw new Error('This original photo has been deleted.');
        if (local?.blob) return local.blob;
        const client = cloud();
        if (!client) throw new Error('This photo is not available on this device.');
        const result = await client.storage.from(BUCKET).download(path(id));
        check();
        if (result.error || !result.data) throw new Error('Could not load the original. Connect to the internet and check photo backup.');
        const latest = await read(key);
        check();
        if (latest?.deleted) throw new Error('This original photo has been deleted.');
        await write({key,id,blob:result.data,pending:false,deleted:false,revision:crypto.randomUUID()});
        return result.data;
      },
      async remove(id) {
        check();
        await write({key:valid(id),id,deleted:true,pending:scope.startsWith('user.'),pendingScope:scope.startsWith('user.')?prefix:'',revision:crypto.randomUUID()});
        check();
        sync().catch(() => {});
      },
      async status(id) {
        check();
        const record = await read(valid(id));
        check();
        if (record?.deleted) return 'Photo deleted';
        if (!scope.startsWith('user.')) return 'Original saved on this device';
        return record?.pending ? 'Photo backup pending · keep this device copy' : record ? 'Original backed up privately' : 'Photo backup not verified on this device';
      },
      sync,
      isCurrent: () => scope === getScope()
    };
  }
  addEventListener('online', () => connect(getScope()).sync().catch(() => {}));
  return {connect};
};
