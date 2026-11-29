/*
 * Geelo 語音壓縮（Opus）共用小工具：伺服器（Node）與網頁共用同一份。
 * - 16 kHz 單聲道、每格 20 ms（320 個取樣）、約 16 kbps（原始 PCM 是 256 kbps）。
 * - 一則 WebSocket 二進位訊息裡可以放好幾格：[u16 長度（大端）][Opus 封包] 重複。
 * - 底層用 opusscript 內附的 libopus（WebAssembly）。它的 C 端把每個「位元組」放在一個 u16 格子裡，
 *   PCM 進出都照那個格式搬；Opus 封包則是一般位元組。這裡自己配置記憶體
 *   （不用 opusscript 的 index.js，它用 HEAPU16 索引當位址，會寫到沒配置的記憶體）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GeeloOpus = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const SR = 16000, FRAME = 320, MAX_PKT = 1275, MAX_DEC = 5760; // 5760 = 120 ms @ 48k，足夠
  const APP_VOIP = 2048;

  /** 一個 Opus 封包在 16 kHz 下有幾個取樣；格式不對回傳 0（RFC 6716 §3.1） */
  function packetSamples(p) {
    if (!p || p.length < 1 || p.length > MAX_PKT) return 0;
    const toc = p[0], cfg = toc >> 3, code = toc & 3;
    let ms10; // 單格長度，以 0.1 ms 計
    if (cfg < 12) ms10 = [100, 200, 400, 600][cfg & 3];
    else if (cfg < 16) ms10 = [100, 200][cfg & 1];
    else ms10 = [25, 50, 100, 200][cfg & 3];
    let n;
    if (code === 0) n = 1;
    else if (code === 1 || code === 2) n = 2;
    else { if (p.length < 2) return 0; n = p[1] & 0x3f; if (!n) return 0; }
    if (n * ms10 > 1200) return 0; // 一包最多 120 ms
    return n * ms10 * SR / 10000;
  }
  /** 拆開 [u16 長度][封包]…；格式不對回傳 null */
  function parseFramed(u8) {
    const out = []; let o = 0;
    while (o < u8.length) {
      if (o + 2 > u8.length) return null;
      const len = (u8[o] << 8) | u8[o + 1]; o += 2;
      if (!len || len > MAX_PKT || o + len > u8.length) return null;
      out.push(u8.subarray(o, o + len)); o += len;
      if (out.length > 64) return null;
    }
    return out.length ? out : null;
  }
  function frame(pkts) {
    let n = 0; for (const p of pkts) n += 2 + p.length;
    const u8 = new Uint8Array(n); let o = 0;
    for (const p of pkts) { u8[o] = p.length >> 8; u8[o + 1] = p.length & 255; u8.set(p, o + 2); o += 2 + p.length; }
    return u8;
  }

  /** M：opusscript_native_wasm.js 建立好的 Module（要等 M.ready） */
  function bind(M) {
    // PCM：每個位元組放一個 u16 格子（opusscript C 端的格式）
    function putPcm(ptr, bytes) { M.HEAPU16.set(bytes, ptr >> 1); }
    function getPcm(ptr, n) { return Uint8Array.from(M.HEAPU16.subarray(ptr >> 1, (ptr >> 1) + n)); }
    function createEncoder(opts) {
      opts = opts || {};
      const h = new M.OpusScriptHandler(SR, 1, APP_VOIP);
      h._encoder_ctl(4002, opts.bitrate || 16000);       // OPUS_SET_BITRATE
      h._encoder_ctl(4010, opts.complexity == null ? 5 : opts.complexity); // OPUS_SET_COMPLEXITY（省 CPU）
      h._encoder_ctl(4024, 3001);                         // OPUS_SET_SIGNAL = VOICE
      const inP = M._malloc(FRAME * 2 * 2), outP = M._malloc(MAX_PKT + 8);
      let res = new Int16Array(0), alive = true;
      function encodeFrame(f /* Int16Array(320) */) {
        putPcm(inP, new Uint8Array(f.buffer, f.byteOffset, FRAME * 2));
        const len = h._encode(inP, FRAME * 2, outP, FRAME);
        if (len < 0) throw new Error('opus encode ' + len);
        return M.HEAPU8.slice(outP, outP + len);
      }
      return {
        encodeFrame,
        /** 送進任意長度的 PCM，回傳湊滿 20 ms 的封包；不足的留到下次 */
        push(pcm) {
          if (!alive) return [];
          let all = pcm;
          if (res.length) { all = new Int16Array(res.length + pcm.length); all.set(res); all.set(pcm, res.length); }
          const pkts = []; let o = 0;
          for (; o + FRAME <= all.length; o += FRAME) pkts.push(encodeFrame(all.slice(o, o + FRAME)));
          res = all.slice(o);
          return pkts;
        },
        /** 講完時把剩下不到 20 ms 的補零送出 */
        flush() {
          if (!alive || !res.length) return [];
          const f = new Int16Array(FRAME); f.set(res); res = new Int16Array(0);
          return [encodeFrame(f)];
        },
        destroy() { if (!alive) return; alive = false; try { M.OpusScriptHandler.destroy_handler(h); } catch (e) {} M._free(inP); M._free(outP); }
      };
    }
    function createDecoder() {
      const h = new M.OpusScriptHandler(SR, 1, APP_VOIP);
      const inP = M._malloc(MAX_PKT + 8), outP = M._malloc(MAX_DEC * 2 * 2);
      let alive = true;
      return {
        decode(pkt) {
          if (!alive) return new Int16Array(0);
          M.HEAPU8.set(pkt, inP);
          const n = h._decode(inP, pkt.length, outP);
          if (n < 0) throw new Error('opus decode ' + n);
          const b = getPcm(outP, n * 2);
          return new Int16Array(b.buffer, 0, n);
        },
        destroy() { if (!alive) return; alive = false; try { M.OpusScriptHandler.destroy_handler(h); } catch (e) {} M._free(inP); M._free(outP); }
      };
    }
    return { createEncoder, createDecoder };
  }
  async function init(M) { if (M && M.ready) await M.ready; return bind(M); }
  return { SR, FRAME, MAX_PKT, packetSamples, parseFramed, frame, init, bind };
});
