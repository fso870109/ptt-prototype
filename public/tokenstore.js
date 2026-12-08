'use strict';
// 登入 token 的保存方式（網頁版）：
// 瀏覽器產生一把「不可匯出」的 AES 金鑰放在 IndexedDB，token 加密後才存進 localStorage。
// 這樣就算有人把瀏覽器的資料檔複製走，也拿不到可以直接使用的 token（金鑰本身無法被讀出）。
// 舊版存的明文 token 會在第一次開啟時自動轉成加密格式並刪掉明文。
// 瀏覽器不支援（很舊的瀏覽器、部分無痕模式）時，退回原本的保存方式，功能不受影響。
(function () {
  const ENC = 'ptt_token_enc', PLAIN = 'ptt_token';
  let mem = '';
  let keyP = null;
  const hasCrypto = !!(window.crypto && crypto.subtle && window.indexedDB);
  function idb() {
    return new Promise((ok, bad) => {
      const r = indexedDB.open('geelo-keys', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('k');
      r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
    });
  }
  function idbGet(db, k) { return new Promise((ok, bad) => { const q = db.transaction('k').objectStore('k').get(k); q.onsuccess = () => ok(q.result); q.onerror = () => bad(q.error); }); }
  function idbPut(db, k, v) { return new Promise((ok, bad) => { const t = db.transaction('k', 'readwrite'); t.objectStore('k').put(v, k); t.oncomplete = () => ok(); t.onerror = () => bad(t.error); }); }
  function getKey() {
    if (!keyP) keyP = (async () => {
      const db = await idb();
      let k = await idbGet(db, 'tok');
      if (!k) { k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']); await idbPut(db, 'tok', k); }
      return k;
    })();
    return keyP;
  }
  const b64 = (u8) => btoa(String.fromCharCode(...u8));
  const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  async function enc(v) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await getKey(), new TextEncoder().encode(v)));
    return 'v1.' + b64(iv) + '.' + b64(ct);
  }
  async function dec(s) {
    const [v, iv, ct] = String(s).split('.');
    if (v !== 'v1') throw new Error('format');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await getKey(), unb64(ct)));
  }
  let encOk = hasCrypto;
  async function persist(v) {
    try {
      if (!v) { localStorage.removeItem(ENC); localStorage.removeItem(PLAIN); return; }
      if (encOk) { localStorage.setItem(ENC, await enc(v)); localStorage.removeItem(PLAIN); return; }
    } catch { encOk = false; }
    try { localStorage.setItem(PLAIN, v); localStorage.removeItem(ENC); } catch {}
  }
  const ready = (async () => {
    try {
      const e = localStorage.getItem(ENC), p = localStorage.getItem(PLAIN);
      if (e && encOk) { try { mem = await dec(e); } catch { mem = p || ''; } }
      else mem = p || '';
      if (p && encOk) await persist(mem || p); // 舊版明文 → 轉成加密
    } catch { mem = localStorage.getItem(PLAIN) || ''; }
    return mem;
  })();
  let chain = Promise.resolve();
  window.GeeloToken = {
    ready,
    get() { return mem; },
    set(v) { mem = v || ''; const val = mem; chain = chain.then(() => persist(val)); return chain; },
    clear() { return this.set(''); },
  };
  // 頁面主程式等 token 讀好再載入：<script src="/tokenstore.js" data-then="/app.js"></script>
  const me = document.currentScript;
  const then = me && me.dataset.then;
  if (then) ready.finally(() => {
    for (const src of then.split(',')) { const s = document.createElement('script'); s.src = src.trim(); s.async = false; document.body.appendChild(s); }
  });
})();
