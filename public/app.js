'use strict';
// ====== Geelo 吉洛（前端）======
// 語音格式：16kHz / 16-bit / 單聲道 PCM，每 ~100ms 一包，透過 WebSocket 二進位訊框傳送。
// 語音只即時播放，不錄存：伺服器與瀏覽器都不保留任何音訊。
const $ = (s) => document.querySelector(s);
const SR = 16000;
const store = {
  get token() { return GeeloToken.get(); }, set token(v) { GeeloToken.set(v); }, // 加密保存，見 tokenstore.js
  get channel() { return localStorage.getItem('ptt_channel') || ''; }, set channel(v) { localStorage.setItem('ptt_channel', v || ''); },
  get shareLoc() { return localStorage.getItem('ptt_share_loc') === '1'; }, set shareLoc(v) { localStorage.setItem('ptt_share_loc', v ? '1' : '0'); },
  get org() { return localStorage.getItem('ptt_org') || ''; }, set org(v) { v ? localStorage.setItem('ptt_org', v) : localStorage.removeItem('ptt_org'); },
  // 講話方式：hold＝按住講話、lock＝鎖定講話（點一下開始、再點一下停止）、vox＝聲控
  get saveData() { return localStorage.getItem('ptt_codec') !== 'pcm'; }, set saveData(v) { localStorage.setItem('ptt_codec', v ? 'opus' : 'pcm'); },
  get cueTones() { return localStorage.getItem('ptt_cue_tones') !== '0'; }, set cueTones(v) { localStorage.setItem('ptt_cue_tones', v ? '1' : '0'); },
  get talkMode() { const v = localStorage.getItem('ptt_talk_mode'); return ['hold', 'lock', 'vox'].includes(v) ? v : 'hold'; }, set talkMode(v) { localStorage.setItem('ptt_talk_mode', v); },
  get voxSens() { const v = parseInt(localStorage.getItem('ptt_vox_sens'), 10); return isNaN(v) ? 50 : Math.max(0, Math.min(100, v)); }, set voxSens(v) { localStorage.setItem('ptt_vox_sens', String(v)); },
};
const TALK_MODE_LABEL = { hold: '按住講話', lock: '鎖定講話', vox: '聲控' };
const TAP_MS = 400;         // 鎖定模式：按下不到這個時間就放開＝鎖定；按久＝一般按住講話
const VOX_ATTACK_MS = 80;   // 音量超過門檻持續這麼久才開始發話（避免短暫雜音）
const VOX_HANG_MS = 900;    // 安靜這麼久才放掉發言權（句子間的停頓不會被切斷）
const VOX_PREROLL = 3;      // 開始發話前先保留約 0.3 秒聲音，避免第一個字被吃掉
// 靈敏度 0～100 → 門檻 -20 dB（只收大聲）～ -60 dB（很小聲也收）
function voxThresholdDb() { return -20 - store.voxSens * 0.4; }
function dbToPct(db) { return Math.max(0, Math.min(100, (db + 60) / 60 * 100)); }
const ROLE_LABEL = { supervisor: '主管', member: '一般', listener: '只聽' };

function redactClient(s) {
  return String(s ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/"(token|password|oldPassword|newPassword|authorization|cookie)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/\b(token|password|authorization)=([^\s&]+)/gi, '$1=***');
}
const EventLog = {
  lines: [],
  add(kind, detail) {
    const msg = redactClient('[' + kind + '] ' + (detail || ''));
    this.lines.push(new Date().toISOString() + ' ' + msg);
    if (this.lines.length > 200) this.lines.shift();
    const box = document.getElementById('eventLogPreview');
    if (box) box.textContent = this.lines.slice(-24).join('\n');
  },
  dump() { return this.lines.slice(); }
};
function deviceMeta() {
  const ua = navigator.userAgent || '';
  let os = '';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Linux/i.test(ua)) os = 'Linux';
  return { platform: 'web', device: navigator.platform || '', os, appVersion: 'web', browser: ua.slice(0, 120), userAgent: ua.slice(0, 240) };
}

const S = {
  ws: null, connected: false, retry: 0, me: null, myId: '',
  channels: [], channel: '', members: [], online: [], dms: [],
  target: null,           // {type:'channel', id, name} | {type:'dm', peerId, peerName, conv}
  log: [], liveStreams: new Map(), lastTalk: {},
  activeTalks: new Map(),  // conv -> {from, fromName, streamId}
  pressing: false, granted: false, streamId: 0, pending: [], pendingConv: '',
  talkKind: 'hold',        // 這次發話是 hold / lock / vox
  locked: false,           // 鎖定講話中（不用按著）
  talkStartedAt: 0, maxMs: 60000, talkTimer: null,
  vox: { armed: false, conv: '', aboveSince: 0, lastLoud: 0, cooldownUntil: 0, needSilence: false, preroll: [] },
  alerts: new Map(), ackedAlerts: new Set(), locs: new Map(),
  chat: [], chatConv: '', chatQueue: [],
};
function speechEngine() { return window.SpeechRecognition || window.webkitSpeechRecognition || null; }
function updateSttHint() {
  const el = $('#sttHint'); if (!el) return;
  const extra = (S.org && S.org.settings && S.org.settings.saveCaptions)
    ? '此公司有開啟「把最終字幕存成文字紀錄」。'
    : '預設只即時顯示字幕、不存檔；公司管理員可在後台開啟存檔。';
  if (!speechEngine()) el.textContent = '這個瀏覽器不支援即時語音轉文字（建議使用 Chrome 或 Edge；部分 iOS Safari 與 Firefox 無法使用）。對講功能不受影響，只是沒有即時字幕。' + extra;
  else el.textContent = '講話時會嘗試產生即時字幕（繁體中文）。本伺服器不保存語音。部分瀏覽器（例如 Chrome）可能會把聲音送到廠商的辨識服務。' + extra;
}
function showCaptionLive(m) {
  const el = $('#captionLive'); if (!el) return;
  if (!m || !m.text) { el.classList.add('hidden'); el.textContent = ''; return; }
  const mine = m.from === S.myId;
  el.classList.remove('hidden');
  el.textContent = (m.interim ? '字幕（辨識中）：' : '字幕：') + (mine ? '' : ((m.fromName || '') + '：')) + m.text;
  clearTimeout(showCaptionLive.t);
  if (!m.interim) showCaptionLive.t = setTimeout(() => { el.classList.add('hidden'); }, 6000);
}
function stopCaptions() {
  S.wantCaptions = false;
  const rec = S.captionRec;
  if (!rec) return;
  rec.onend = () => { if (S.captionRec === rec) S.captionRec = null; };
  try { rec.stop(); } catch { S.captionRec = null; }
}
function startCaptions(conv) {
  stopCaptions();
  const Ctor = speechEngine();
  if (!Ctor || !conv) return;
  S.wantCaptions = true;
  S.captionConv = conv;
  const rec = new Ctor();
  rec.lang = 'zh-TW';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (ev) => {
    let interim = '', finalTxt = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const piece = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) finalTxt += piece;
      else interim += piece;
    }
    if (interim) {
      showCaptionLive({ text: interim, interim: true, from: S.myId });
      if (Date.now() - (S.lastCaptionSent || 0) > 250) {
        S.lastCaptionSent = Date.now();
        wsSend({ t: 'caption', conv, text: interim, interim: true });
      }
    }
    if (finalTxt.trim()) {
      const text = finalTxt.trim();
      showCaptionLive({ text, interim: false, from: S.myId });
      wsSend({ t: 'caption', conv, text, interim: false });
    }
  };
  rec.onerror = (e) => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      const el = $('#sttHint');
      if (el) el.textContent = '瀏覽器沒有允許語音辨識，因此沒有即時字幕。對講功能不受影響。';
    }
  };
  rec.onend = () => {
    if (S.wantCaptions && S.captionRec === rec) {
      try { rec.start(); } catch {}
    } else if (S.captionRec === rec) S.captionRec = null;
  };
  S.captionRec = rec;
  try { rec.start(); } catch { S.captionRec = null; S.wantCaptions = false; }
}

// ---------- 音訊：AudioContext 解鎖（iOS Safari 必須在使用者手勢中 resume）----------
let actx = null;
function audioCtx() {
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    actx = new AC();
  }
  return actx;
}
// 對講機提示音：拿到發言權「嗶嗶」（可以開始講）、對方講完「嘟」（換你講）。眼睛不用看螢幕也知道狀態。
function cue(kind, delay = 0) {
  if (!store.cueTones) return;
  try {
    const c = audioCtx(); if (c.state !== 'running') c.resume().catch(() => {});
    const seq = kind === 'permit' ? [[1200, 0, 0.06], [1600, 0.08, 0.06]] : kind === 'busy' ? [[400, 0, 0.12], [400, 0.18, 0.12]] : [[700, 0, 0.09]];
    const t0 = c.currentTime + 0.01 + Math.max(0, Math.min(1, delay));
    for (const [f, at, d] of seq) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + at); g.gain.exponentialRampToValueAtTime(0.18, t0 + at + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + d);
      o.connect(g); g.connect(c.destination); o.start(t0 + at); o.stop(t0 + at + d + 0.02);
    }
  } catch {}
}
function unlockAudio() {
  const c = audioCtx();
  if (c.state !== 'running') c.resume().catch(() => {});
  // 播放一段極短靜音，iOS 才會真的解鎖輸出
  const b = c.createBuffer(1, 1, c.sampleRate); const s = c.createBufferSource(); s.buffer = b; s.connect(c.destination); s.start(0);
  // iOS 17+：讓 Web Audio 不受靜音鍵影響（不支援的瀏覽器會忽略）
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
}
['touchstart', 'pointerdown', 'keydown'].forEach(ev => document.addEventListener(ev, () => { if (actx && actx.state !== 'running') actx.resume().catch(() => {}); }, { passive: true }));

// ---------- 播放即時串流 ----------
function playPcm(streamId, int16) {
  const c = audioCtx();
  let st = S.liveStreams.get(streamId);
  if (!st) { st = { nextTime: 0 }; S.liveStreams.set(streamId, st); }
  st.gotAudio = true;
  const f = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f[i] = int16[i] / 32768;
  const buf = c.createBuffer(1, f.length, SR);
  buf.copyToChannel ? buf.copyToChannel(f, 0) : buf.getChannelData(0).set(f);
  const src = c.createBufferSource(); src.buffer = buf; src.connect(c.destination);
  const now = c.currentTime;
  if (st.nextTime < now + 0.04) {
    st.underruns = (st.underruns || 0) + 1;
    st.targetJitter = Math.min(0.40, 0.18 + st.underruns * 0.03);
    st.nextTime = now + st.targetJitter; // 起播或發生欠載時加大抖動緩衝，吸收少量遲到／丟包
  } else if (st.underruns > 0 && st.nextTime > now + 0.22) {
    st.underruns -= 1;
    st.targetJitter = Math.min(0.40, 0.18 + st.underruns * 0.03);
  }
  if (st.nextTime > now + 0.85) st.nextTime = now + (st.targetJitter || 0.18);
  src.start(st.nextTime);
  st.nextTime += buf.duration;
}

// ---------- 語音壓縮（Opus，約 16 kbps；原始 PCM 是 256 kbps） ----------
// 載入失敗（舊瀏覽器、不支援 WebAssembly）或關掉「省流量」時，自動用原本的 PCM，跟舊版完全相容。
const Codec = { api: null, loading: null, rx: false, tx: false, enc: null, decs: new Map() };
function loadScript(src) { return new Promise((ok, bad) => { const el = document.createElement('script'); el.src = src; el.onload = ok; el.onerror = () => bad(new Error('load ' + src)); document.head.appendChild(el); }); }
function loadCodec() {
  if (Codec.loading) return Codec.loading;
  if (!store.saveData || typeof WebAssembly !== 'object') return (Codec.loading = Promise.resolve(null));
  Codec.loading = (async () => {
    try {
      await loadScript('/vendor/opus/opusscript_native_wasm.js');
      await loadScript('/opus-codec.js');
      const factory = window.Module; if (typeof factory !== 'function') throw new Error('no module');
      // 這個 WASM 版本預設用「同步」下載，瀏覽器主執行緒不允許：先非同步下載並編譯，再在初始化時直接建立實例
      const url = '/vendor/opus/opusscript_native_wasm.wasm';
      const mod = await (WebAssembly.compileStreaming ? WebAssembly.compileStreaming(fetch(url)).catch(() => null) : null)
        || await WebAssembly.compile(await (await fetch(url)).arrayBuffer());
      const instantiateWasm = (imports, done) => done(new WebAssembly.Instance(mod, imports), mod);
      Codec.api = await window.GeeloOpus.init(factory({ instantiateWasm, locateFile: f => '/vendor/opus/' + f }));
      EventLog.add('codec', 'opus ready');
      return Codec.api;
    } catch (e) { EventLog.add('codec', 'opus unavailable: ' + e.message); return null; }
  })();
  return Codec.loading;
}
function codecHello() { return Codec.api && store.saveData ? { codecs: ['opus', 'pcm'], tx: 'opus' } : { codecs: ['pcm'], tx: 'pcm' }; }
function codecStatusText() {
  if (!store.saveData) return '目前：未壓縮（約 256 kbps）';
  if (Codec.rx || Codec.tx) return '目前：已壓縮（約 17 kbps，省約 93% 流量）';
  if (!Codec.api) return '目前：此瀏覽器不支援壓縮，使用未壓縮';
  return '目前：連線後啟用';
}
function updateCodecStatus() { const el = $('#codecStatus'); if (el) el.textContent = codecStatusText(); }
function codecDecode(sid, payload) {
  const pkts = window.GeeloOpus.parseFramed(new Uint8Array(payload));
  if (!pkts) return null;
  let d = Codec.decs.get(sid); if (!d) { d = Codec.api.createDecoder(); Codec.decs.set(sid, d); }
  const parts = []; let n = 0;
  for (const p of pkts) { try { const a = d.decode(p); parts.push(a); n += a.length; } catch {} }
  const out = new Int16Array(n); let o = 0; for (const a of parts) { out.set(a, o); o += a.length; }
  return out;
}
function codecEndStream(sid) { const d = Codec.decs.get(sid); if (d) { d.destroy(); Codec.decs.delete(sid); } }
function codecResetDecoders() { for (const d of Codec.decs.values()) d.destroy(); Codec.decs.clear(); }
/** 把一包 PCM 變成要送出去的資料（壓縮時可能先留著不滿 20ms 的尾巴） */
function encodeOut(pkt) {
  if (!S.txOpus) return pkt.buffer;
  if (!Codec.enc) Codec.enc = Codec.api.createEncoder();
  const p = Codec.enc.push(pkt);
  return p.length ? window.GeeloOpus.frame(p).buffer : null;
}
function encodeFlush() {
  if (!Codec.enc) return null;
  const p = Codec.enc.flush(); Codec.enc.destroy(); Codec.enc = null;
  return p.length ? window.GeeloOpus.frame(p).buffer : null;
}
function wsSendAudio(pkt) { const b = encodeOut(pkt); if (b && S.ws && S.ws.readyState === 1) S.ws.send(b); }
// 語音壓縮程式（約 160KB）不在開網頁時就下載：登入連線時才載入；已登入的人等頁面載完、手機空閒時先預載
function prefetchCodec() {
  const pre = () => { if (store.token) loadCodec(); };
  if ('requestIdleCallback' in window) requestIdleCallback(pre, { timeout: 3000 }); else setTimeout(pre, 1500);
}
if (document.readyState === 'complete') prefetchCodec(); else window.addEventListener('load', prefetchCodec);

// ---------- 錄音 ----------
let mic = null, micNode = null, micSrc = null, micStopTimer = null, ds = null;
async function ensureMic() {
  clearTimeout(micStopTimer);
  if (mic && mic.getAudioTracks().some(t => t.readyState === 'live')) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('此瀏覽器不支援麥克風（需 HTTPS）');
  if (!S.micExplained) {
    const ok = window.confirm('Geelo 需要使用麥克風，才能在你按住講話時把聲音即時傳給頻道成員。語音只即時傳送，不會被錄音保存。');
    if (!ok) throw new Error('未允許使用麥克風');
    S.micExplained = true;
  }
  mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const c = audioCtx();
  micSrc = c.createMediaStreamSource(mic);
  micNode = c.createScriptProcessor(2048, 1, 1);
  const mute = c.createGain(); mute.gain.value = 0;
  micSrc.connect(micNode); micNode.connect(mute); mute.connect(c.destination);
  ds = makeDownsampler(c.sampleRate, SR);
  let acc = [], accLen = 0;
  micNode.onaudioprocess = (e) => {
    const vox = S.vox.armed, testing = !!S.voxTesting;
    if (!S.pressing && !vox && !testing) { if (acc.length) { acc = []; accLen = 0; } return; }
    const input = e.inputBuffer.getChannelData(0);
    let peak = 0, sum = 0; for (let i = 0; i < input.length; i += 4) { const v = input[i]; peak = Math.max(peak, Math.abs(v)); sum += v * v; }
    const db = 20 * Math.log10(Math.sqrt(sum / Math.ceil(input.length / 4)) + 1e-9);
    if (vox || testing) showVoxLevel(db); else $('#meterBar').style.width = Math.min(100, peak * 140) + '%';
    if (vox) voxTick(db, performance.now());
    if (!S.pressing && !vox) return;
    const out = ds(input); acc.push(out); accLen += out.length;
    if (accLen >= SR / 10) { // ~100ms
      const pkt = new Int16Array(accLen); let o = 0; for (const a of acc) { pkt.set(a, o); o += a.length; }
      acc = []; accLen = 0;
      if (S.pressing) sendAudio(pkt);
      else { S.vox.preroll.push(pkt); if (S.vox.preroll.length > VOX_PREROLL) S.vox.preroll.shift(); }
    }
  };
}
function releaseMicLater() {
  clearTimeout(micStopTimer);
  if (S.vox.armed || S.voxTesting) return; // 聲控待命中要一直聽麥克風
  // 放開後保留 20 秒麥克風，連續對講不會每次重新要權限；之後關閉以釋放 iOS 的錄音狀態
  micStopTimer = setTimeout(() => { try { mic && mic.getTracks().forEach(t => t.stop()); micSrc && micSrc.disconnect(); micNode && micNode.disconnect(); } catch {} mic = null; micNode = null; }, 20000);
}
function makeDownsampler(inRate, outRate) {
  const ratio = inRate / outRate; let pos = 0; let last = 0;
  return (input) => {
    const n = Math.floor((input.length - pos) / ratio) + 1;
    const out = new Int16Array(Math.max(0, n)); let k = 0;
    for (; pos < input.length && k < out.length; pos += ratio) {
      const i = Math.floor(pos), fr = pos - i;
      const a = input[i], b = i + 1 < input.length ? input[i + 1] : a;
      let v = a + (b - a) * fr; v = Math.max(-1, Math.min(1, v));
      out[k++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
    pos -= input.length; last = input[input.length - 1];
    return out.subarray(0, k);
  };
}
function sendAudio(pkt) {
  if (S.granted && S.ws && S.ws.readyState === 1) wsSendAudio(pkt);
  else if (S.pressing && !S.granted) { S.pending.push(pkt); if (S.pending.length > 30) S.pending.shift(); }
}

// ---------- PTT 按鈕 ----------
const btn = $('#ptt');
function myRoleHere() { if (!S.target || S.target.type === 'dm') return 'member'; const c = S.channels.find(x => x.id === S.target.id); return c ? c.myRole : null; }
function myAlert() { for (const a of S.alerts.values()) if (a.userId === S.myId) return a; return null; }
// 共用：要求發言權（按住、鎖定、聲控都走同一套 ptt_start / ptt_stop，所以優先插話、通話紀錄、字幕都照常運作）
async function startTalk(kind) {
  if (S.pressing || btn.disabled) return false;
  if (!S.connected) { toast('尚未連線'); return false; }
  const t = S.target; if (!t) return false;
  if (myRoleHere() === 'listener' && !myAlert()) { if (kind !== 'vox') toast('你在這個頻道是「只聽」角色，不能發話'); return false; }
  const conv = t.type === 'dm' ? t.conv : t.id;
  S.pressing = true; S.granted = false; S.pending = []; S.pendingConv = conv; S.talkKind = kind;
  if (kind === 'vox') { S.pending = S.vox.preroll.splice(0); }
  btn.classList.add('pressing'); $('#pttText').textContent = '連線中…';
  if (navigator.vibrate && kind !== 'vox') navigator.vibrate(20);
  wsSend(t.type === 'dm' ? { t: 'ptt_start', to: t.peerId, mode: kind } : { t: 'ptt_start', conv, mode: kind });
  if (kind !== 'vox') { try { await ensureMic(); } catch (err) { toast('無法使用麥克風：' + (err.message || err.name)); stopTalk('mic'); return false; } }
  return true;
}
function stopTalk(why) {
  const wasLocked = S.locked; S.locked = false;
  clearInterval(S.talkTimer); S.talkTimer = null;
  btn.classList.remove('locked');
  if (!S.pressing) { if (wasLocked) updateTalkStatus(); return; }
  S.pressing = false;
  if (S.granted) { const tail = encodeFlush(); if (tail && S.ws && S.ws.readyState === 1) S.ws.send(tail); }
  wsSend({ t: 'ptt_stop' });
  S.granted = false; S.pending = [];
  stopCaptions();
  btn.classList.remove('pressing', 'talking', 'vox-talking'); if (!S.vox.armed) $('#meterBar').style.width = '0';
  EventLog.add('talk', 'stop ' + S.talkKind + ' ' + (why || ''));
  releaseMicLater(); updateTalkStatus();
}
function talkLabel() {
  const left = S.talkStartedAt ? Math.max(0, Math.ceil((S.maxMs - (Date.now() - S.talkStartedAt)) / 1000)) : 0;
  const warn = S.talkStartedAt && left <= 10 ? `（剩 ${left} 秒）` : '';
  if (S.talkKind === 'vox') return '🗣️ 聲控發話中' + warn;
  if (S.locked) return '🔒 鎖定講話中' + warn + '\n再按一下結束';
  return '說話中… 放開結束' + warn;
}
function refreshTalkingLabel() { if (S.granted) $('#pttText').textContent = talkLabel(); }
// 按鈕：按住講話＝按住說；鎖定講話＝點一下鎖定、再點一下結束（按久仍是按住講話）；聲控＝點一下開/關聲控（按久＝臨時按住講話）
const P = { down: false, downAt: 0, ignoreUp: false, holdTimer: null };
async function pttDown(e) {
  if (e) e.preventDefault();
  if (P.down || btn.disabled) return;
  P.down = true; P.downAt = Date.now(); P.ignoreUp = false;
  unlockAudio();
  const mode = store.talkMode;
  if (S.locked || (S.pressing && S.talkKind === 'lock' && !S.granted && S.lockPending)) { stopTalk('unlock'); P.ignoreUp = true; return; }
  if (mode === 'vox') {
    if (S.pressing && S.talkKind === 'vox') { stopTalk('manual'); S.vox.needSilence = true; }
    clearTimeout(P.holdTimer);
    P.holdTimer = setTimeout(() => { if (P.down) { P.manual = true; startTalk('hold'); } }, TAP_MS);
    return;
  }
  await startTalk(mode === 'lock' ? 'lock' : 'hold');
}
function pttUp(e) {
  if (e) e.preventDefault();
  if (!P.down) return;
  P.down = false;
  clearTimeout(P.holdTimer);
  if (P.ignoreUp) { P.ignoreUp = false; return; }
  const mode = store.talkMode, quick = Date.now() - P.downAt < TAP_MS;
  if (mode === 'vox') {
    if (P.manual) { P.manual = false; stopTalk('hold'); return; }
    if (quick) toggleVox();
    return;
  }
  if (mode === 'lock' && quick && S.pressing) {
    S.locked = true; S.lockPending = !S.granted; btn.classList.add('locked');
    if (navigator.vibrate) navigator.vibrate([20, 40, 20]);
    if (S.granted) refreshTalkingLabel(); else $('#pttText').textContent = '🔒 鎖定中，等待發言權…';
    EventLog.add('talk', 'locked');
    return;
  }
  stopTalk('release');
}
btn.addEventListener('pointerdown', (e) => { btn.setPointerCapture && btn.setPointerCapture(e.pointerId); pttDown(e); });
btn.addEventListener('pointerup', pttUp);
btn.addEventListener('pointercancel', pttUp);
btn.addEventListener('lostpointercapture', pttUp);
btn.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('keydown', (e) => { if (e.code === 'Space' && !e.repeat && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && !$('#main').classList.contains('hidden')) pttDown(e); });
document.addEventListener('keyup', (e) => { if (e.code === 'Space' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) pttUp(e); });
// 視窗失焦：按住講話一定要停（放開事件可能收不到）；鎖定與聲控不受影響
window.addEventListener('blur', () => { if (P.down) { P.down = false; clearTimeout(P.holdTimer); P.manual = false; } if (S.pressing && !S.locked && S.talkKind !== 'vox') stopTalk('blur'); });
// 網頁切到背景：瀏覽器可能暫停麥克風，安全起見結束鎖定講話並關閉聲控
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  if (S.pressing) stopTalk('background');
  if (S.vox.armed) { disarmVox(); S.voxBgOff = true; }
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.voxBgOff) { S.voxBgOff = false; toast('網頁曾切到背景，聲控已自動關閉，需要時請再開啟'); } });

// ---------- 聲控（VOX）----------
function canVoxTalk() {
  if (!S.connected || !S.target || btn.disabled) return false;
  if (myRoleHere() === 'listener' && !myAlert()) return false;
  const busy = S.activeTalks.get(currentConv());
  return !(busy && busy.from !== S.myId); // 別人在說話時不觸發（也避免把喇叭聲當成自己說話）
}
function voxTick(db, t) {
  const v = S.vox;
  const loud = db > voxThresholdDb();
  if (loud) v.lastLoud = t;
  if (v.needSilence) { if (!loud && t - v.lastLoud > 1000) v.needSilence = false; v.aboveSince = 0; return; }
  if (S.pressing) {
    if (S.talkKind === 'vox' && t - v.lastLoud > VOX_HANG_MS) stopTalk('vox_hang');
    return;
  }
  if (!loud) { v.aboveSince = 0; return; }
  if (!v.aboveSince) v.aboveSince = t;
  if (t - v.aboveSince >= VOX_ATTACK_MS && Date.now() >= v.cooldownUntil && canVoxTalk()) { v.aboveSince = 0; startTalk('vox'); }
}
async function armVox() {
  if (S.vox.armed) return;
  if (!S.target) return toast('請先加入頻道');
  if (myRoleHere() === 'listener' && !myAlert()) return toast('你在這個頻道是「只聽」角色，不能使用聲控');
  unlockAudio();
  try { await ensureMic(); } catch (err) { return toast('無法使用麥克風：' + (err.message || err.name)); }
  Object.assign(S.vox, { armed: true, conv: currentConv(), aboveSince: 0, lastLoud: 0, cooldownUntil: 0, needSilence: false, preroll: [] });
  clearTimeout(micStopTimer);
  EventLog.add('talk', 'vox armed');
  renderVoxState(); updateTalkStatus();
  toast('聲控已開啟：有說話聲就會自動發送');
}
function disarmVox(msg) {
  if (!S.vox.armed) return;
  S.vox.armed = false; S.vox.preroll = [];
  if (S.pressing && S.talkKind === 'vox') stopTalk('vox_off');
  EventLog.add('talk', 'vox off');
  $('#meterBar').style.width = '0';
  releaseMicLater(); renderVoxState(); updateTalkStatus();
  if (msg) toast(msg);
}
function toggleVox() { if (S.vox.armed) disarmVox('聲控已關閉'); else armVox(); }
function showVoxLevel(db) {
  const pct = dbToPct(db) + '%', over = db > voxThresholdDb();
  const mb = $('#meterBar'); mb.style.width = pct; mb.classList.toggle('over', over);
  const sl = $('#voxLevel'); if (sl) { sl.style.width = pct; sl.classList.toggle('over', over); }
}
function renderVoxState() {
  const thr = dbToPct(voxThresholdDb()) + '%';
  const mt = $('#meterThr'); if (mt) { mt.style.left = thr; mt.classList.toggle('hidden', store.talkMode !== 'vox'); }
  const st = $('#voxThr'); if (st) st.style.left = thr;
  btn.classList.toggle('vox-armed', S.vox.armed);
  const chip = $('#modeChip'); if (chip) chip.textContent = `講話方式：${TALK_MODE_LABEL[store.talkMode]}${store.talkMode === 'vox' ? (S.vox.armed ? '（開啟中）' : '（關閉）') : ''} ⚙`;
}
function setTalkMode(mode) {
  if (!TALK_MODE_LABEL[mode]) return;
  if (S.pressing) stopTalk('mode_change');
  if (mode !== 'vox') disarmVox();
  store.talkMode = mode;
  document.querySelectorAll('#talkModeGrid [data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  $('#voxBox').classList.toggle('hidden', mode !== 'vox');
  renderVoxState(); updateTalkStatus();
}
function flashBusy(name) {
  btn.classList.add('busy'); $('#pttText').textContent = `${name || '有人'} 正在說話`;
  if (navigator.vibrate) navigator.vibrate([30, 40, 30]);
  setTimeout(() => { btn.classList.remove('busy'); if (!S.pressing) updateTalkStatus(); }, 1500);
}

// ---------- 緊急警報按鈕（長按 2 秒，防誤觸）----------
const sos = $('#sos'); let sosTimer = null;
function sosDown(e) {
  e.preventDefault(); if (!S.connected) return toast('尚未連線');
  unlockAudio(); sos.setPointerCapture && e.pointerId !== undefined && sos.setPointerCapture(e.pointerId);
  sos.classList.add('holding'); sos.querySelector('.sos-text').textContent = '繼續按住… 放開取消';
  sosTimer = setTimeout(() => { sosTimer = null; sos.classList.remove('holding'); sos.querySelector('.sos-text').textContent = '🚨 警報已發出'; fireAlert(); setTimeout(resetSos, 2500); }, 2000);
}
function sosUp() { if (sosTimer) { clearTimeout(sosTimer); sosTimer = null; resetSos(); toast('已取消（需長按 2 秒）'); } }
function resetSos() { sos.classList.remove('holding'); sos.querySelector('.sos-text').textContent = myAlert() ? '🚨 警報進行中（點此查看）' : '🚨 長按 2 秒發出緊急警報'; }
sos.addEventListener('pointerdown', sosDown);
sos.addEventListener('pointerup', sosUp); sos.addEventListener('pointercancel', sosUp); sos.addEventListener('lostpointercapture', sosUp);
sos.addEventListener('contextmenu', (e) => e.preventDefault());
$('#callDispatch').addEventListener('click', () => {
  if (!S.connected) return toast('尚未連線');
  wsSend({ t: 'dispatch_call' });
});
function fireAlert() {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  const sendIt = (pos) => wsSend({ t: 'alert_start', ...(pos ? { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy } : {}) });
  if (navigator.geolocation) {
    let done = false; const t = setTimeout(() => { if (!done) { done = true; sendIt(null); } }, 4000);
    navigator.geolocation.getCurrentPosition((p) => { if (!done) { done = true; clearTimeout(t); sendIt(p); } }, () => { if (!done) { done = true; clearTimeout(t); sendIt(null); } }, { enableHighAccuracy: true, timeout: 4000, maximumAge: 30000 });
  } else sendIt(null);
}

// ---------- 警報顯示 ----------
let siren = null;
function startSiren() {
  if (siren) return;
  try {
    const c = audioCtx(); const o = c.createOscillator(); const g = c.createGain();
    o.type = 'square'; g.gain.value = 0.15; o.connect(g); g.connect(c.destination); o.start();
    let hi = false; const iv = setInterval(() => { hi = !hi; o.frequency.setValueAtTime(hi ? 960 : 640, c.currentTime); }, 450);
    siren = { stop() { clearInterval(iv); try { o.stop(); } catch {} } };
  } catch {}
  if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
}
function stopSiren() { if (siren) { siren.stop(); siren = null; } }
function mapUrl(a) { return a.lat != null ? `https://www.openstreetmap.org/?mlat=${a.lat}&mlon=${a.lng}#map=17/${a.lat}/${a.lng}` : ''; }
function renderAlerts() {
  const list = [...S.alerts.values()];
  const banner = $('#alertBanner');
  if (!list.length) { banner.classList.add('hidden'); $('#alertOverlay').classList.add('hidden'); stopSiren(); resetSos(); return; }
  banner.classList.remove('hidden');
  banner.textContent = '🚨 ' + list.map(a => `${a.userId === S.myId ? '你' : a.name} 發出緊急警報${a.channelName ? '（' + a.channelName + '）' : ''}`).join('；') + ' — 點此查看';
  const un = list.find(a => !S.ackedAlerts.has(a.id)) || null;
  if (un) showAlert(un); else { $('#alertOverlay').classList.add('hidden'); stopSiren(); }
  resetSos();
}
function showAlert(a) {
  const mine = a.userId === S.myId;
  $('#alertWho').textContent = mine ? '你已發出緊急警報' : `${a.name} 發出緊急警報`;
  $('#alertWhere').textContent = (a.channelName ? `頻道：${a.channelName}　` : '') + (a.lat != null ? `位置：${a.lat.toFixed(5)}, ${a.lng.toFixed(5)}${a.acc ? `（±${Math.round(a.acc)}m）` : ''}` : '位置：不明（未取得定位）');
  $('#alertWhen').textContent = '時間：' + fmtTime(a.ts) + (mine ? ' · 警報期間你擁有最高發話權' : '');
  const link = $('#alertMapLink'); const u = mapUrl(a);
  link.classList.toggle('hidden', !u); if (u) link.href = u;
  const canResolve = (S.me && S.me.role === 'admin') || mine;
  $('#alertResolve').classList.toggle('hidden', !canResolve);
  $('#alertResolve').textContent = mine && !(S.me && S.me.role === 'admin') ? '取消我的警報' : '解除警報';
  $('#alertResolve').dataset.id = a.id; $('#alertAck').dataset.id = a.id;
  $('#alertOverlay').classList.remove('hidden');
  if (!mine) startSiren();
}
$('#alertAck').addEventListener('click', () => { S.ackedAlerts.add($('#alertAck').dataset.id); stopSiren(); renderAlerts(); });
$('#alertResolve').addEventListener('click', () => { if (confirm('確定要解除這個警報？')) wsSend({ t: 'alert_resolve', id: $('#alertResolve').dataset.id }); });
$('#alertBanner').addEventListener('click', () => { const a = [...S.alerts.values()][0]; if (a) { S.ackedAlerts.delete(a.id); showAlert(a); } });

// ---------- 位置與電量 ----------
let geoWatch = null, lastSent = 0, lastPos = null, battery = null, locTimer = null;
async function initBattery() {
  if (battery !== null) return;
  try { battery = navigator.getBattery ? await navigator.getBattery() : false; } catch { battery = false; }
}
function sendLoc(force) {
  if (!lastPos || !S.connected) return;
  if (!force && Date.now() - lastSent < 15000) return;
  lastSent = Date.now();
  const b = battery ? { battery: battery.level, charging: battery.charging } : {};
  wsSend({ t: 'loc', lat: lastPos.coords.latitude, lng: lastPos.coords.longitude, acc: lastPos.coords.accuracy, ...b });
  $('#locStatus').textContent = `已回報 ${fmtTime(Date.now())}${battery ? ` · 電量 ${Math.round(battery.level * 100)}%` : ' · 電量不明'}`;
}
async function startLoc() {
  if (!navigator.geolocation) { toast('此瀏覽器不支援定位'); $('#shareLoc').checked = false; return; }
  await initBattery();
  geoWatch = navigator.geolocation.watchPosition((p) => { const first = !lastPos; lastPos = p; sendLoc(first); },
    (err) => { $('#locStatus').textContent = '無法取得定位：' + (err.code === 1 ? '未授權' : err.message); if (err.code === 1) { $('#shareLoc').checked = false; store.shareLoc = false; stopLoc(); } },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 });
  clearInterval(locTimer); locTimer = setInterval(() => sendLoc(true), 30000); // 每 30 秒回報一次
  $('#locStatus').textContent = '定位中…';
}
function stopLoc() { if (geoWatch !== null) navigator.geolocation.clearWatch(geoWatch); geoWatch = null; clearInterval(locTimer); lastPos = null; $('#locStatus').textContent = '未分享'; }
$('#shareLoc').addEventListener('change', (e) => {
  if (e.target.checked) {
    const ok = window.confirm('開啟後，會把你目前的位置與電量分享給同頻道成員及公司管理員／調度員。系統只保留最新一筆位置，不建立移動軌跡。你可以隨時關閉。');
    if (!ok) { e.target.checked = false; return; }
    store.shareLoc = true; startLoc();
  } else {
    store.shareLoc = false; stopLoc(); wsSend({ t: 'loc_off' });
  }
});

// ---------- 地圖（Leaflet + OpenStreetMap 圖磚）----------
let map = null; const markers = new Map();
function ensureMap() {
  if (map || !window.L) return;
  map = L.map('map', { zoomControl: true }).setView([23.7, 121], 7);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, referrerPolicy: 'strict-origin', attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者' }).addTo(map);
}
function ago(ts) { const s = Math.round((Date.now() - ts) / 1000); return s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.round(s / 60)} 分鐘前` : fmtTime(ts); }
function locLine(l) { return `${esc(l.name)}${l.id === S.myId ? '（你）' : ''} · 電量 ${l.battery == null ? '不明' : l.battery + '%' + (l.charging ? '⚡' : '')} · ${l.online ? '在線' : '離線'} · ${ago(l.ts)}`; }
function renderLocs() {
  const list = [...S.locs.values()].sort((a, b) => b.ts - a.ts);
  $('#locList').innerHTML = list.map(l => `<li data-loc="${esc(l.id)}"><span>📍 ${locLine(l)}</span><span class="meta">${l.channelName ? '#' + esc(l.channelName) : ''}</span></li>`).join('') || `<li class="muted">${S.me && S.me.role === 'admin' ? '還沒有人分享位置' : '同頻道還沒有人分享位置'}</li>`;
  if (!map) return;
  for (const [id, mk] of markers) if (!S.locs.has(id)) { map.removeLayer(mk); markers.delete(id); }
  for (const l of list) {
    let mk = markers.get(l.id);
    const html = locLine(l) + (l.acc ? `<br>誤差 ±${l.acc}m` : '');
    if (!mk) { mk = L.marker([l.lat, l.lng]).addTo(map); markers.set(l.id, mk); }
    mk.setLatLng([l.lat, l.lng]); mk.bindPopup(html); mk.bindTooltip(esc(l.name), { permanent: true, direction: 'top', offset: [0, -30] });
  }
}
function fitMap() { if (!map) return; const pts = [...S.locs.values()].map(l => [l.lat, l.lng]); if (pts.length === 1) map.setView(pts[0], 15); else if (pts.length > 1) map.fitBounds(pts, { padding: [30, 30], maxZoom: 16 }); }
$('#locList').addEventListener('click', (e) => { const li = e.target.closest('li[data-loc]'); const l = li && S.locs.get(li.dataset.loc); if (l && map) { map.setView([l.lat, l.lng], 16); markers.get(l.id)?.openPopup(); } });
setInterval(() => { if (!$('#tab-map').classList.contains('hidden')) renderLocs(); }, 15000);

// ---------- WebSocket ----------
function wsSend(o) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); }
function updateConnQuality() {
  if (!S.connected) return;
  const rtt = S.rtt;
  let q = '訊號未知', cls = 'on';
  if (typeof rtt === 'number') {
    if (rtt < 80) { q = `訊號良好（${rtt} ms）`; cls = 'on'; }
    else if (rtt < 200) { q = `訊號尚可（${rtt} ms）`; cls = 'ok'; }
    else { q = `訊號較弱（${rtt} ms）`; cls = 'wait'; }
  }
  $('#connDot').className = 'dot ' + cls;
  $('#connText').textContent = '已連線 · ' + q;
  const sc = $('#settingsConn');
  if (sc) sc.textContent = $('#connText').textContent + (S.chatQueue.length ? ` · 待重送 ${S.chatQueue.length} 則文字` : '');
}
function setConn(state, text) {
  $('#connDot').className = 'dot ' + state;
  $('#connText').textContent = text;
  S.connected = state === 'on';
  updatePttEnabled();
  const sc = $('#settingsConn');
  if (sc) sc.textContent = text;
}
function retryDelay() {
  const base = Math.min(10000, 1000 * Math.pow(1.6, S.retry));
  S.retry += 1;
  return Math.round(base * (0.7 + Math.random() * 0.6));
}
function releaseTalkOnDisconnect() {
  const granted = S.granted;
  const was = S.pressing || S.granted;
  if (!was) return;
  S.pressing = false; S.granted = false; S.pending = []; S.locked = false;
  clearInterval(S.talkTimer); S.talkTimer = null;
  stopCaptions();
  btn.classList.remove('pressing', 'talking', 'locked', 'vox-talking');
  $('#meterBar').style.width = '0';
  if (granted) toast('連線中斷，已安全結束發話（發言權已釋放）');
  else toast('連線中斷，發話尚未送出');
  EventLog.add('talk', 'released on disconnect granted=' + granted);
}
function connect() {
  clearTimeout(connect.timer);
  if (!store.token) return showLogin();
  loadCodec(); // 和連線同時開始下載壓縮程式
  if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.binaryType = 'arraybuffer'; S.ws = ws;
  setConn('wait', S.retry ? `重新連線中…（第 ${S.retry} 次）` : '連線中…');
  EventLog.add('ws', S.retry ? 'reconnect attempt ' + S.retry : 'connecting');
  ws.onopen = async () => {
    // 等壓縮模組最多 1.5 秒（通常早就載好了）；來不及就先用 PCM，下次重連再用壓縮
    await Promise.race([loadCodec(), new Promise(r => setTimeout(r, 1500))]);
    if (S.ws !== ws || ws.readyState !== 1) return;
    EventLog.add('ws', 'open, hello+resume');
    ws.send(JSON.stringify({ t: 'hello', token: store.token, resume: { channel: store.channel || undefined }, audio: codecHello() }));
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') {
      const sid = new DataView(ev.data).getUint32(0);
      if (Codec.rx) { const pcm = codecDecode(sid, ev.data.slice(4)); if (pcm && pcm.length) playPcm(sid, pcm); }
      else playPcm(sid, new Int16Array(ev.data.slice(4)));
      return;
    }
    handle(JSON.parse(ev.data));
  };
  ws.onclose = (ev) => {
    if (S.ws !== ws) return;
    releaseTalkOnDisconnect();
    S.activeTalks.clear(); updateTalkStatus();
    EventLog.add('ws', 'close code=' + ev.code);
    if (ev.code === 4001 || ev.code === 4003 || S.authFailed) { S.authFailed = false; setConn('off', '請重新登入'); return; }
    // 同一帳號同時太多連線，伺服器關掉了這條：不要馬上重連（不然會和其他裝置互踢），一分鐘後再試
    if (ev.code === 4009 || S.tooMany) { S.tooMany = false; setConn('off', '這個帳號在太多地方同時登入，這個畫面先暫停，1 分鐘後再連'); connect.timer = setTimeout(connect, 60000); return; }
    const d = retryDelay();
    setConn('off', `已斷線，${Math.round(d / 1000)} 秒後重連`);
    connect.timer = setTimeout(connect, d);
  };
  ws.onerror = () => { EventLog.add('ws', 'error'); };
}
function forceReconnect(reason) {
  if (!store.token) return;
  EventLog.add('net', reason || 'force reconnect');
  S.retry = 0;
  if (S.granted) { try { wsSend({ t: 'ptt_stop' }); } catch {} }
  releaseTalkOnDisconnect();
  const old = S.ws;
  S.ws = null;
  if (old) { try { old.close(4000, 'reconnect'); } catch {} }
  connect();
}
setInterval(() => {
  if (!S.ws || S.ws.readyState !== 1) return;
  const ts = Date.now(); wsSend({ t: 'ping', ts });
  setTimeout(() => { if (S.lastPong < ts && S.ws && S.ws.readyState === 1) { EventLog.add('ws', 'ping timeout'); try { S.ws.close(); } catch {} } }, 8000);
}, 15000);
S.lastPong = Date.now();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && store.token && (!S.ws || S.ws.readyState > 1)) { EventLog.add('net', 'visible'); S.retry = 0; connect(); } });
window.addEventListener('online', () => { EventLog.add('net', 'online'); if (store.token) { S.retry = 0; if (!S.ws || S.ws.readyState > 1) connect(); } });
window.addEventListener('offline', () => { EventLog.add('net', 'offline'); setConn('off', '裝置離線'); });
if (navigator.connection && navigator.connection.addEventListener) {
  let lastNet = navigator.connection.type || '';
  navigator.connection.addEventListener('change', () => {
    const t = navigator.connection.type || navigator.connection.effectiveType || '';
    EventLog.add('net', 'connection ' + t + ' downlink=' + (navigator.connection.downlink || ''));
    if (navigator.connection.type && navigator.connection.type !== lastNet) {
      lastNet = navigator.connection.type;
      forceReconnect('network type ' + lastNet);
    }
  });
}

function handle(m) {
  switch (m.t) {
    case 'auth_failed':
      S.authFailed = true; store.token = ''; showLogin(m.reason === 'revoked' ? '你的帳號已被停用或密碼已重設，請重新登入' : '登入已過期，請重新登入'); break;
    case 'welcome':
      Codec.rx = !!(m.audio && m.audio.rx === 'opus' && Codec.api); Codec.tx = !!(m.audio && m.audio.tx === 'opus' && Codec.api); codecResetDecoders(); updateCodecStatus();
      EventLog.add('codec', 'rx=' + (Codec.rx ? 'opus' : 'pcm') + ' tx=' + (Codec.tx ? 'opus' : 'pcm'));
      S.me = m.user; S.myId = m.user.id; S.channels = m.channels; S.dms = m.dms || []; S.online = m.online || []; S.org = m.org || null;
      updateSttHint();
      const roleLabel = { admin: '平台管理員', org_admin: '公司管理員', dispatcher: '調度員' }[m.user.role];
      $('#meName').textContent = m.user.displayName + (roleLabel ? '（' + roleLabel + '）' : '');
      $('#adminLink').classList.toggle('hidden', m.user.role !== 'admin' && m.user.role !== 'org_admin');
      $('#dispatchLink').classList.toggle('hidden', m.user.role !== 'admin' && m.user.role !== 'org_admin' && m.user.role !== 'dispatcher');
      $('#callDispatch').classList.toggle('hidden', m.user.role === 'admin' || m.user.role === 'org_admin' || m.user.role === 'dispatcher');
      S.retry = 0;
      setConn('on', '已連線');
      EventLog.add('ws', 'welcome resumed=' + (m.resumedChannel || ''));
      S.alerts = new Map((m.alerts || []).map(a => [a.id, a])); renderAlerts();
      renderChannels(); renderDms(); renderOthers();
      { const want = store.channel || m.resumedChannel || S.channel || 'lobby';
        const ok = S.channels.some(c => c.id === want) ? want : (S.channels[0] && S.channels[0].id);
        if (m.resumedChannel && m.resumedChannel === ok) { /* 伺服器已用 token 快速恢復頻道 */ }
        else if (ok) wsSend({ t: 'join', channel: ok });
        else { S.target = null; renderTarget(); } }
      if (store.shareLoc) { $('#shareLoc').checked = true; if (geoWatch === null) startLoc(); else sendLoc(true); }
      renderActivity();
      flushChatQueue();
      break;
    case 'pong':
      S.lastPong = Date.now();
      if (m.ts) S.rtt = Math.max(0, Date.now() - m.ts);
      updateConnQuality();
      break;
    case 'channels': S.channels = m.channels; renderChannels(); renderTarget(); break;
    case 'joined': {
      if (!m.channel) { S.channel = ''; S.target = null; renderTarget(); toast('你已沒有任何頻道的權限'); break; }
      if (m.reason === 'access_changed') toast('頻道權限已變更，已移回「大廳」');
      const changed = S.channel !== m.channel;
      S.channel = m.channel; store.channel = m.channel;
      const c = S.channels.find(x => x.id === m.channel);
      if (changed || !S.target || S.target.type === 'channel') { S.target = { type: 'channel', id: m.channel, name: c ? c.name : m.channel }; renderTarget(); renderActivity(); }
      renderChannels();
      break;
    }
    case 'members': if (m.channel === S.channel) { S.members = m.members; renderMembers(); } break;
    case 'online': S.online = m.online; renderOthers(); renderMembers(); break;
    case 'floor_granted':
      if (!S.pressing || m.conv !== S.pendingConv) { wsSend({ t: 'ptt_stop' }); break; }
      S.granted = true; S.streamId = m.streamId; S.lockPending = false;
      S.talkStartedAt = Date.now(); S.maxMs = m.maxMs || 60000;
      clearInterval(S.talkTimer);
      // 本機保險：伺服器沒收回時，超過上限 2 秒也會自己停
      S.talkTimer = setInterval(() => { if (!S.granted) return; refreshTalkingLabel(); if (Date.now() - S.talkStartedAt > S.maxMs + 2000) { stopTalk('local_max'); toast(`已達單次發話上限 ${Math.round(S.maxMs / 1000)} 秒`); } }, 500);
      btn.classList.remove('pressing'); btn.classList.add('talking'); btn.classList.toggle('vox-talking', S.talkKind === 'vox'); $('#pttText').textContent = talkLabel();
      S.txOpus = m.codec === 'opus' && !!Codec.api; if (Codec.enc) { Codec.enc.destroy(); Codec.enc = null; }
      for (const p of S.pending) wsSendAudio(p); S.pending = [];
      if (navigator.vibrate) navigator.vibrate(40);
      if (S.talkKind !== 'vox') cue('permit');
      try { startCaptions(m.conv); } catch (err) { console.warn("captions", err); }
      break;
    case 'floor_denied': {
      const was = S.pressing, kind = S.talkKind; S.pressing = false; S.granted = false; S.pending = []; S.locked = false; S.lockPending = false; btn.classList.remove('pressing', 'talking', 'locked', 'vox-talking'); releaseMicLater();
      if (kind === 'vox' || m.mode === 'vox') {
        // 聲控：不跳干擾提示，稍等再試；冷卻中則等冷卻結束並要求先安靜一下
        S.vox.cooldownUntil = Date.now() + (m.reason === 'cooldown' ? (m.retryMs || 3000) : 1500);
        if (m.reason === 'cooldown') S.vox.needSilence = true;
        updateTalkStatus();
        if (m.reason !== 'busy' && m.reason !== 'cooldown') toast('聲控無法發話：' + (m.reason === 'listen_only' ? '你是「只聽」角色' : m.reason === 'offline' ? '對方不在線' : m.reason));
        break;
      }
      if (m.reason === 'cooldown') { updateTalkStatus(); toast(`剛達到發話上限，請等 ${Math.ceil((m.retryMs || 3000) / 1000)} 秒再講，讓其他人有機會說話`); break; }
      if (m.reason === 'busy') { if (was) { flashBusy(m.byName); cue('busy'); } }
      else { updateTalkStatus(); toast(m.reason === 'offline' ? `${m.byName || '對方'} 目前不在線（不保存錄音，無法留言）` : m.reason === 'listen_only' ? '你在這個頻道是「只聽」角色，不能發話' : m.reason === 'no_access' ? '你沒有在這裡發話的權限' : '無法發話：' + m.reason); }
      break;
    }
    case 'floor_revoked': {
      const kind = S.talkKind;
      if (P.down) P.ignoreUp = true; // 還按著也要停，放開時不要再當成「點一下」
      P.manual = false;
      stopTalk('revoked ' + m.reason);
      if (kind === 'vox' || S.vox.armed) { S.vox.needSilence = true; S.vox.cooldownUntil = Date.now() + (m.cooldownMs || 1500); }
      if (m.reason === 'preempted') { toast(`⚠️ 你的發話被 ${m.byName} 中斷（優先權較高）`); if (navigator.vibrate) navigator.vibrate([100, 50, 100]); }
      else toast(m.reason === 'stalled' ? '網路不穩，語音中斷，已結束發話' : `已達單次發話上限 ${Math.round((m.maxMs || S.maxMs || 60000) / 1000)} 秒，已自動結束，讓其他人說話`);
      break;
    }
      break;
    case 'talk_start':
      S.activeTalks.set(m.conv, { from: m.from, fromName: m.fromName, streamId: m.streamId, prio: m.prio });
      S.liveStreams.set(m.streamId, { nextTime: 0, from: m.from, conv: m.conv });
      if (actx && actx.state !== 'running') actx.resume().catch(() => {});
      updateTalkStatus();
      if (m.conv.startsWith('dm:') && !(S.target && S.target.conv === m.conv)) toast(`📞 ${m.fromName} 私人對講中`);
      break;
    case 'talk_end': {
      const a = S.activeTalks.get(m.conv); if (a && a.streamId === m.streamId) S.activeTalks.delete(m.conv);
      const endSt = S.liveStreams.get(m.streamId);
      S.liveStreams.delete(m.streamId); codecEndStream(m.streamId);
      // 等對方最後一段聲音播完再「嘟」
      if (m.from !== S.myId && m.lastTalk && m.conv === currentConv()) cue('end', endSt && actx ? endSt.nextTime - actx.currentTime : 0);
      if (m.reason === 'preempted' && m.from !== S.myId) S.log.push({ conv: m.conv, note: `${nameById(m.from)} 被 ${m.byName} 中斷`, ts: Date.now() });
      if (m.lastTalk) {
        S.lastTalk[m.conv] = m.lastTalk;
        S.log.push({ conv: m.conv, ...m.lastTalk }); if (S.log.length > 200) S.log.shift();
        if (m.conv.startsWith('dm:')) upsertDm(m.conv, m.lastTalk);
      }
      if (m.conv === currentConv()) renderActivity();
      updateTalkStatus();
      break;
    }
    case 'channel_activity': { const c = S.channels.find(x => x.id === m.channel); if (c) { c.last = m.last; c.lastTalk = m.lastTalk; renderChannels(); } break; }
    case 'loc': S.locs.set(m.loc.id, m.loc); renderLocs(); break;
    case 'locs': S.locs = new Map(m.locs.map(l => [l.id, l])); renderLocs(); break;
    case 'loc_remove': S.locs.delete(m.id); renderLocs(); break;
    case 'alert': S.alerts.set(m.alert.id, m.alert); S.ackedAlerts.delete(m.alert.id); renderAlerts(); break;
    case 'alert_end': S.alerts.delete(m.id); renderAlerts(); toast(`✅ 警報已由 ${m.by} 解除`); break;
    case 'caption':
      if (m.conv === currentConv() || S.activeTalks.has(m.conv)) showCaptionLive(m);
      break;
    case 'chat':
      if (m.message && m.message.conv === currentConv()) {
        if (!S.chat.some(x => x.id === m.message.id)) { S.chat.push(m.message); renderChat(); }
      }
      break;
    case 'queue_self':
      S.dispatchCall = m.item;
      $('#dispatchStatus').classList.remove('hidden');
      $('#dispatchStatus').textContent = '已呼叫調度台，等候接聽…';
      $('#callDispatch').disabled = true;
      break;
    case 'dispatch_pickup':
      S.dispatchCall = m.item;
      $('#dispatchStatus').classList.remove('hidden');
      $('#dispatchStatus').textContent = (m.byName || '調度員') + ' 已接聽，現為一對一對講';
      $('#callDispatch').disabled = true;
      if (m.by) openDm(m.by, m.byName);
      break;
    case 'dispatch_transfer':
      S.dispatchCall = m.item;
      $('#dispatchStatus').classList.remove('hidden');
      $('#dispatchStatus').textContent = '已轉接給 ' + (m.toName || '另一位調度員');
      $('#callDispatch').disabled = true;
      if (m.to) openDm(m.to, m.toName);
      break;
    case 'dispatch_done':
      S.dispatchCall = null;
      $('#dispatchStatus').classList.add('hidden');
      $('#dispatchStatus').textContent = '';
      $('#callDispatch').disabled = false;
      toast('與調度台的通話已結束');
      break;
    case 'error': if (m.code === 'too_many_connections') S.tooMany = true; toast(m.msg); break;
  }
}
function nameById(id) { const u = S.online.find(x => x.id === id) || S.members.find(x => x.id === id); return u ? u.name : '某人'; }

// ---------- 畫面 ----------
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.add('hidden'), 3000); }
function fmtTime(ts) { const d = new Date(ts); const today = new Date().toDateString() === d.toDateString(); return (today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }); }
function updatePttEnabled() { btn.disabled = !S.connected || !S.target; }
function currentConv() { return S.target ? (S.target.type === 'dm' ? S.target.conv : S.target.id) : ''; }
function updateTalkStatus() {
  const parts = [];
  for (const [conv, a] of S.activeTalks) {
    if (a.from === S.myId) continue;
    if (conv.startsWith('dm:')) parts.push(`🔊 ${a.fromName} 正在私下對你說話`);
    else { const c = S.channels.find(x => x.id === conv); parts.push(`🔊 ${a.fromName} 正在說話${conv !== currentConv() ? `（${c ? c.name : ''}）` : ''}`); }
  }
  $('#talkStatus').textContent = parts.join('　') || '\u00a0';
  const listen = myRoleHere() === 'listener' && !myAlert();
  btn.classList.toggle('listen', listen);
  if (!S.pressing) {
    const busy = S.activeTalks.get(currentConv());
    btn.classList.toggle('busy', !!(busy && busy.from !== S.myId));
    const idle = store.talkMode === 'lock' ? '點一下開始講\n長按也能講' : store.talkMode === 'vox' ? (S.vox.armed ? '🎧 聲控待命中\n點一下關閉' : '點一下開啟聲控\n長按可直接講') : '按住講話';
    $('#pttText').textContent = listen ? '只聽（不能發話）' : busy && busy.from !== S.myId ? `${busy.fromName} 正在說話` : idle;
  }
}
function renderTarget() {
  const t = S.target;
  $('#targetLabel').textContent = !t ? '尚未加入頻道' : t.type === 'dm' ? `🔒 私人對講：${t.peerName}` : `# ${t.name}`;
  const r = t && t.type === 'channel' ? myRoleHere() : null;
  const rb = $('#roleBadge'); rb.classList.toggle('hidden', !r); rb.className = 'role-badge ' + (r || '') + (r ? '' : ' hidden'); rb.textContent = r ? `我的角色：${ROLE_LABEL[r]}` : '';
  $('#backToChannel').classList.toggle('hidden', !(t && t.type === 'dm'));
  // 換頻道／換私人對講：結束進行中的鎖定或聲控發話，聲控也關掉，避免講到別的頻道
  const cc = currentConv();
  if (S.pressing && S.pendingConv && S.pendingConv !== cc) stopTalk('switch');
  if (S.vox.armed && S.vox.conv !== cc) disarmVox('已切換對話，聲控已關閉；需要時請再開啟');
  updatePttEnabled(); updateTalkStatus();
}
function renderChannels() {
  $('#channelList').innerHTML = S.channels.map(c => {
    if (c.lastTalk) S.lastTalk[c.id] = c.lastTalk;
    const lt = c.lastTalk ? ` · 最近：${esc(c.lastTalk.fromName)} ${fmtTime(c.lastTalk.ts)}` : '';
    return `<li data-ch="${esc(c.id)}" class="${c.id === S.channel ? 'active' : ''}"><span># ${esc(c.name)} <span class="role-badge ${c.myRole}">${ROLE_LABEL[c.myRole]}</span></span><span class="meta">${c.online} 人在線${lt}</span></li>`;
  }).join('') || '<li class="muted">你目前沒有任何頻道，請聯絡管理員</li>';
  const c = S.channels.find(x => x.id === S.channel); if (c && S.target && S.target.type === 'channel' && S.target.name !== c.name) { S.target.name = c.name; renderTarget(); }
}
function renderMembers() {
  $('#memberList').innerHTML = S.members.map(u => `<li data-uid="${esc(u.id)}" data-name="${esc(u.name)}"><span><span class="av on"></span>${esc(u.name)}${u.id === S.myId ? '（你）' : ''} <span class="role-badge ${u.role}">${ROLE_LABEL[u.role] || ''}</span></span>${u.id === S.myId ? '' : '<span class="meta">私人對講 ›</span>'}</li>`).join('') || '<li class="muted">（沒有人）</li>';
}
function renderOthers() {
  const ids = new Set(S.members.map(u => u.id));
  const others = S.online.filter(u => !ids.has(u.id) && u.id !== S.myId);
  $('#otherList').innerHTML = others.map(u => `<li data-uid="${esc(u.id)}" data-name="${esc(u.name)}"><span><span class="av on"></span>${esc(u.name)}</span><span class="meta">私人對講 ›</span></li>`).join('') || '<li class="muted">（沒有）</li>';
}
function upsertDm(conv, lt) {
  const peerId = conv.slice(3).split(':').find(x => x !== S.myId) || S.myId;
  let d = S.dms.find(x => x.conv === conv);
  const peerName = lt.from === peerId ? lt.fromName : (lt.toName || d?.peerName || '對方');
  if (!d) { d = { conv, peerId, peerName, last: lt.ts }; S.dms.push(d); }
  d.last = Math.max(d.last, lt.ts); d.peerName = peerName;
  renderDms();
}
function renderDms() {
  S.dms.sort((a, b) => b.last - a.last);
  $('#dmList').innerHTML = S.dms.map(d => { if (d.lastTalk) S.lastTalk[d.conv] = d.lastTalk; return `<li data-uid="${esc(d.peerId)}" data-name="${esc(d.peerName)}"><span><span class="av"></span>${esc(d.peerName)}</span><span class="meta">最近 ${fmtTime(d.last)}</span></li>`; }).join('') || '<li class="muted">還沒有私人對講。到「成員」點一個人即可開始。</li>';
}
function openDm(peerId, peerName) {
  if (peerId === S.myId) return;
  const conv = 'dm:' + [S.myId, peerId].sort().join(':');
  S.target = { type: 'dm', peerId, peerName, conv }; renderTarget(); renderActivity(); renderDms();
}
function renderActivity() {
  const conv = currentConv(); const lt = S.lastTalk[conv];
  $('#lastTalk').textContent = lt ? `最近說話：${lt.from === S.myId ? '我' : lt.fromName} · ${fmtTime(lt.ts)} · ${(lt.durMs / 1000).toFixed(1)} 秒` : '這裡還沒有人說話';
  const items = S.log.filter(x => x.conv === conv).slice(-30).reverse();
  $('#activityList').innerHTML = items.map(x => x.note ? `<li class="muted"><span>⚠️ ${esc(x.note)}</span><span class="when">${fmtTime(x.ts)}</span></li>` : `<li class="${x.from === S.myId ? 'mine' : ''}"><span class="who">${esc(x.from === S.myId ? '我' : x.fromName)}</span><span class="when">${fmtTime(x.ts)} · ${(x.durMs / 1000).toFixed(1)} 秒</span></li>`).join('') || '<li class="muted">本次開啟後還沒有對講</li>';
  if (conv !== S.chatConv) loadChat(conv);
}

function authHeaders() { return { Authorization: 'Bearer ' + store.token }; }
async function loadChat(conv) {
  conv = conv || currentConv();
  S.chatConv = conv;
  if (!conv || !store.token) { S.chat = []; renderChat(); return; }
  try {
    const r = await fetch('/api/messages?conv=' + encodeURIComponent(conv) + '&limit=100', { headers: authHeaders(), cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    if (conv !== currentConv()) return;
    S.chat = j.messages || [];
    renderChat();
  } catch { if (conv === currentConv()) { S.chat = []; renderChat(); } }
}
const photoUrlCache = new Map();
async function photoSrc(id) {
  if (photoUrlCache.has(id)) return photoUrlCache.get(id);
  const r = await fetch('/api/photos/' + id, { headers: authHeaders() });
  if (!r.ok) return '';
  const url = URL.createObjectURL(await r.blob());
  photoUrlCache.set(id, url);
  return url;
}
// 聊天清單：只在換對話或清單被重設時整個重畫；之後新訊息只「加在最後面」，
// 而且只有原本就看著最底下時才自動捲到底（往上翻舊訊息時不會被拉走）
const ChatView = { conv: null, ids: [] };
function chatItemHtml(m) {
  const mine = m.from === S.myId;
  const who = `<div class="meta">${esc(mine ? '我' : m.fromName)} · ${fmtTime(m.ts)}</div>`;
  if (m.kind === 'photo') return `<li class="${mine ? 'mine' : ''}" data-mid="${esc(m.id)}">${who}<img data-photo="${esc(m.photoId)}" alt="照片"></li>`;
  if (m.kind === 'caption') return `<li class="${mine ? 'mine' : ''} caption" data-mid="${esc(m.id)}">${who}<div class="body"><span class="badge">字幕</span>${esc(m.text)}</div></li>`;
  return `<li class="${mine ? 'mine' : ''}" data-mid="${esc(m.id)}">${who}<div class="body">${esc(m.text)}</div></li>`;
}
function loadChatPhotos(root) {
  root.querySelectorAll('img[data-photo]:not([data-loaded])').forEach(img => {
    img.dataset.loaded = '1';
    photoSrc(img.dataset.photo).then(src => { if (src) img.src = src; });
  });
}
function renderChat() {
  const el = $('#chatList'); if (!el) return;
  const conv = currentConv();
  if (!conv) { el.innerHTML = '<li class="muted">請先選擇頻道或私人對講</li>'; ChatView.conv = null; ChatView.ids = []; return; }
  const ids = S.chat.map(m => m.id);
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
  const prefixSame = ChatView.conv === conv && ChatView.ids.length > 0 && ChatView.ids.length <= ids.length && ChatView.ids.every((id, i) => ids[i] === id);
  if (prefixSame) {
    const added = S.chat.slice(ChatView.ids.length);
    if (!added.length) return;
    const tmp = document.createElement('ul'); tmp.innerHTML = added.map(chatItemHtml).join('');
    const frag = document.createDocumentFragment(); while (tmp.firstChild) frag.appendChild(tmp.firstChild);
    el.appendChild(frag);
    loadChatPhotos(el);
    ChatView.ids = ids;
    const lastMine = added.some(m => m.from === S.myId);
    if (atBottom || lastMine) el.scrollTop = el.scrollHeight;
    return;
  }
  const switched = ChatView.conv !== conv;
  el.innerHTML = S.chat.map(chatItemHtml).join('') || '<li class="muted">還沒有文字或照片。語音不會出現在這裡。</li>';
  loadChatPhotos(el);
  ChatView.conv = conv; ChatView.ids = ids;
  if (switched || atBottom) el.scrollTop = el.scrollHeight;
}
async function compressImage(file) {
  const bmp = await createImageBitmap(file);
  const max = 1280;
  let w = bmp.width, h = bmp.height;
  if (Math.max(w, h) > max) { const s = max / Math.max(w, h); w = Math.round(w * s); h = Math.round(h * s); }
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const tryBlob = (type, q) => new Promise(res => canvas.toBlob(res, type, q));
  let type = 'image/webp', q = 0.82, blob = await tryBlob(type, q);
  if (!blob) { type = 'image/jpeg'; blob = await tryBlob(type, q); }
  while (blob && blob.size > 200 * 1024 && q > 0.4) { q -= 0.12; blob = await tryBlob(type, q); }
  if (!blob) throw new Error('無法壓縮圖片');
  if (blob.size > 220 * 1024) throw new Error('壓縮後仍超過 200KB');
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
  return { mime: blob.type || type, data: btoa(bin), bytes: blob.size };
}
async function sendChatText(text, convOpt) {
  const conv = convOpt || currentConv(); if (!conv) return toast('請先選擇頻道');
  text = String(text || '').trim(); if (!text) return;
  if (!S.connected || !store.token) {
    S.chatQueue.push({ text, conv });
    EventLog.add('chat', 'queued while offline n=' + S.chatQueue.length);
    toast('目前斷線，文字會在重連後自動送出（' + S.chatQueue.length + '）');
    return;
  }
  try {
    const r = await fetch('/api/messages', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ conv, text }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return toast(j.message || '送出失敗');
    if (j.message && conv === currentConv() && !S.chat.some(x => x.id === j.message.id)) { S.chat.push(j.message); renderChat(); }
    EventLog.add('chat', 'sent');
  } catch (err) {
    S.chatQueue.push({ text, conv });
    EventLog.add('chat', 'queue after error');
    toast('送出失敗，已加入重送佇列');
  }
}
async function flushChatQueue() {
  if (!S.chatQueue.length || !S.connected) return;
  const q = S.chatQueue.splice(0);
  EventLog.add('chat', 'flush ' + q.length);
  for (const item of q) await sendChatText(item.text, item.conv);
}
async function sendChatPhoto(file) {
  const conv = currentConv(); if (!conv) return toast('請先選擇頻道');
  toast('壓縮照片中…');
  let packed;
  try { packed = await compressImage(file); } catch (e) { return toast(e.message || '無法處理照片'); }
  const r = await fetch('/api/photos', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ conv, data: packed.data }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.message || '上傳失敗');
  if (j.message && !S.chat.some(x => x.id === j.message.id)) { S.chat.push(j.message); renderChat(); }
}



// ---------- 講話方式設定 ----------
document.querySelectorAll('#talkModeGrid [data-mode]').forEach(b => b.addEventListener('click', () => { setTalkMode(b.dataset.mode); toast('講話方式：' + TALK_MODE_LABEL[b.dataset.mode]); }));
$('#voxSens').value = store.voxSens; $('#voxSensVal').textContent = store.voxSens;
$('#voxSens').addEventListener('input', () => { store.voxSens = +$('#voxSens').value; $('#voxSensVal').textContent = store.voxSens; renderVoxState(); });
$('#voxTest').addEventListener('click', async () => {
  if (S.voxTesting) { S.voxTesting = false; $('#voxTest').textContent = '測試麥克風音量'; $('#voxLevel').style.width = '0'; releaseMicLater(); return; }
  unlockAudio();
  try { await ensureMic(); } catch (err) { return toast('無法使用麥克風：' + (err.message || err.name)); }
  S.voxTesting = true; $('#voxTest').textContent = '停止測試';
  setTimeout(() => { if (S.voxTesting) $('#voxTest').click(); }, 30000);
});
$('#modeChip').addEventListener('click', () => { const b = document.querySelector('.tabs button[data-tab="settings"]'); if (b) b.click(); setTimeout(() => $('#talkModeSection').scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); });
setTalkMode(store.talkMode);

// ---------- 事件 ----------
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
  ['channels', 'members', 'dms', 'map', 'settings'].forEach(t => $('#tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
  if (b.dataset.tab === 'map') { ensureMap(); setTimeout(() => { map && map.invalidateSize(); renderLocs(); fitMap(); }, 50); wsSend({ t: 'get_locs' }); }
  if (b.dataset.tab === 'settings') { loadCalls(); setupInviteBox(); }
}));
$('#channelList').addEventListener('click', (e) => { const li = e.target.closest('li[data-ch]'); if (!li) return; if (li.dataset.ch === S.channel) { const c = S.channels.find(x => x.id === S.channel); S.target = { type: 'channel', id: S.channel, name: c ? c.name : '' }; renderTarget(); renderActivity(); } else wsSend({ t: 'join', channel: li.dataset.ch }); });
['#memberList', '#otherList', '#dmList'].forEach(sel => $(sel).addEventListener('click', (e) => { const li = e.target.closest('li[data-uid]'); if (li) openDm(li.dataset.uid, li.dataset.name); }));
$('#backToChannel').addEventListener('click', () => { const c = S.channels.find(x => x.id === S.channel); S.target = { type: 'channel', id: S.channel, name: c ? c.name : '' }; renderTarget(); renderActivity(); });
$('#chatForm').addEventListener('submit', (e) => { e.preventDefault(); const t = $('#chatInput').value; $('#chatInput').value = ''; sendChatText(t).catch(err => toast(err.message)); });
$('#chatPhoto').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0]; e.target.value = '';
  if (f) sendChatPhoto(f).catch(err => toast(err.message));
});
$('#chatList').addEventListener('click', (e) => { if (e.target.tagName === 'IMG' && e.target.src) window.open(e.target.src, '_blank'); });
$('#logout').addEventListener('click', async () => {
  try { await fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + store.token } }); } catch {}
  stopLoc(); GeeloToken.clear().finally(() => location.reload());
});

function showLogin(msg) {
  try { S.ws && S.ws.close(); } catch {}
  $('#main').classList.add('hidden'); $('#login').classList.remove('hidden');
  $('#loginErr').textContent = msg || '';
}
function showMain() { $('#login').classList.add('hidden'); $('#main').classList.remove('hidden'); connect(); }
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); unlockAudio();
  const username = $('#username').value.trim(), password = $('#password').value, org = $('#org').value.trim();
  if (!org || !username || !password) { $('#loginErr').textContent = '請輸入公司代碼、帳號與密碼'; return; }
  store.org = org;
  $('#enter').disabled = true; $('#loginErr').textContent = '';
  // 免費主機閒置 15 分鐘會休眠，第一次要等它醒來：超過 3 秒就告訴使用者在等什麼
  const slow = setTimeout(() => { $('#loginErr').textContent = '伺服器正在喚醒中（免費主機閒置後會休眠），第一次約需 30–60 秒，請稍候，不用重按…'; }, 3000);
  try {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password, org }) });
    const j = await r.json().catch(() => ({}));
    clearTimeout(slow); $('#loginErr').textContent = '';
    if (!r.ok) { $('#loginErr').textContent = j.message || '登入失敗'; return; }
    store.token = j.token; $('#password').value = ''; S.retry = 0; showMain();
  } catch { $('#loginErr').textContent = '無法連線到伺服器（若剛喚醒請稍候再試）'; }
  finally { clearTimeout(slow); $('#enter').disabled = false; }
});
if (store.org && $('#org')) $('#org').value = store.org;
updateSttHint();
if (store.token) {
  showMain();
  toast('點一下畫面任一處以啟用聲音');
  document.addEventListener('pointerdown', function once() { unlockAudio(); document.removeEventListener('pointerdown', once); });
}
async function fileToReportShot(file) {
  if (!file) return null;
  if (file.size <= 300 * 1024 && /^image\/(jpeg|png|webp)$/.test(file.type)) {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    return btoa(bin);
  }
  const packed = await compressImage(file);
  if (packed.bytes > 300 * 1024) throw new Error('截圖請再壓縮到約 300KB 以內');
  return packed.data;
}
if ($('#reportShot')) $('#reportShot').addEventListener('change', () => {
  const f = $('#reportShot').files && $('#reportShot').files[0];
  $('#reportShotName').textContent = f ? (f.name + '（' + Math.round(f.size / 1024) + ' KB）') : '';
});
if ($('#openReport')) $('#openReport').addEventListener('click', () => { $('#reportErr').textContent = ''; $('#reportModal').classList.remove('hidden'); });
if ($('#openDelete')) $('#openDelete').addEventListener('click', () => { $('#deleteErr').textContent = ''; $('#deletePassword').value = ''; $('#deleteModal').classList.remove('hidden'); });
if ($('#deleteCancel')) $('#deleteCancel').addEventListener('click', () => $('#deleteModal').classList.add('hidden'));
if ($('#deleteSend')) $('#deleteSend').addEventListener('click', async () => {
  const password = $('#deletePassword').value;
  if (!password) { $('#deleteErr').textContent = '請輸入密碼'; return; }
  $('#deleteSend').disabled = true; $('#deleteErr').textContent = '';
  try {
    const r = await fetch('/api/me/delete', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { $('#deleteErr').textContent = j.message || '無法刪除'; return; }
    store.token = '';
    toast('帳號已刪除');
    setTimeout(() => location.reload(), 800);
  } catch { $('#deleteErr').textContent = '無法連線到伺服器'; }
  finally { $('#deleteSend').disabled = false; }
});
if ($('#reportCancel')) $('#reportCancel').addEventListener('click', () => $('#reportModal').classList.add('hidden'));
if ($('#reportSend')) $('#reportSend').addEventListener('click', async () => {
  const text = ($('#reportText').value || '').trim();
  if (!text) { $('#reportErr').textContent = '請填寫問題說明'; return; }
  $('#reportSend').disabled = true; $('#reportErr').textContent = '';
  try {
    let screenshot = null;
    const f = $('#reportShot').files && $('#reportShot').files[0];
    if (f) screenshot = await fileToReportShot(f);
    const r = await fetch('/api/reports', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ text, screenshot, meta: deviceMeta(), log: EventLog.dump() }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { $('#reportErr').textContent = j.message || '送出失敗'; return; }
    $('#reportText').value = ''; $('#reportShot').value = ''; $('#reportShotName').textContent = '';
    $('#reportModal').classList.add('hidden');
    toast('已送出回報，謝謝');
    EventLog.add('report', 'submitted ' + (j.report && j.report.id || ''));
  } catch (err) { $('#reportErr').textContent = err.message || '送出失敗'; }
  finally { $('#reportSend').disabled = false; }
});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

function fmtCall(c) {
  const when = new Date(c.startedAt).toLocaleString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' });
  const dur = ((c.durMs || 0) / 1000).toFixed(1);
  const where = c.kind === 'dm' ? ('私訊 · ' + (c.peerName || '對方')) : ('#' + (c.channelName || ''));
  return (c.fromName || '使用者') + ' → ' + where + ' · ' + when + ' · ' + dur + ' 秒' + (c.preempted ? ' · 被插話' : '');
}
async function loadCalls() {
  const el = $('#callList'); if (!el) return;
  try {
    const r = await fetch('/api/calls?limit=100', { headers: authHeaders() });
    const j = await r.json().catch(() => ({}));
    const rows = j.calls || [];
    el.innerHTML = rows.map(c => '<div class="call-item">' + esc(fmtCall(c)) + '</div>').join('') || '<p class="muted small">目前沒有通話紀錄</p>';
  } catch { el.innerHTML = '<p class="muted small">無法載入通話紀錄</p>'; }
}
async function downloadCallsCsv() {
  const r = await fetch('/api/calls?format=csv', { headers: authHeaders() });
  if (!r.ok) { toast('無法匯出'); return; }
  const blob = await r.blob();
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'geelo-calls.csv'; a.click();
}
// 邀請碼改用 POST 傳送，不放在網址裡（避免出現在伺服器、CDN 的紀錄）
async function inviteQrUrl(code) {
  try {
    const r = await fetch('/api/invites/qr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    return r.ok ? URL.createObjectURL(await r.blob()) : '';
  } catch { return ''; }
}
function parseInviteCode(raw) {
  const s = String(raw || '').trim();
  try {
    const u = new URL(s, location.origin);
    const h = new URLSearchParams(u.hash.replace(/^#/, '')).get('code'); // 新格式 /join#code=…
    const c = h || u.searchParams.get('code');                           // 舊格式 /join?code=…
    if (c && /^[A-Za-z0-9_-]{8,24}$/.test(c)) return c;
  } catch {}
  if (/^[A-Za-z0-9_-]{8,24}$/.test(s)) return s;
  return '';
}
function canManageInvites() {
  if (!S.me) return false;
  if (S.me.role === 'admin' || S.me.role === 'org_admin') return true;
  return (S.channels || []).some(c => c.myRole === 'supervisor');
}
function setupInviteBox() {
  const box = $('#inviteCreateBox'); if (!box) return;
  const ok = canManageInvites();
  box.classList.toggle('hidden', !ok);
  if (!ok) return;
  const sel = $('#inviteChannel');
  const list = (S.channels || []).filter(c => S.me.role === 'admin' || S.me.role === 'org_admin' || c.myRole === 'supervisor');
  sel.innerHTML = list.map(c => `<option value="${esc(c.id)}"># ${esc(c.name)}</option>`).join('');
  loadMyInvites();
}
async function loadMyInvites() {
  const el = $('#inviteMine'); if (!el) return;
  try {
    const r = await fetch('/api/invites', { headers: authHeaders() });
    const j = await r.json().catch(() => ({}));
    el.innerHTML = (j.invites || []).map(i => {
      const st = i.revoked ? '已撤銷' : (i.expiresAt && i.expiresAt < Date.now() ? '已過期' : (i.maxUses && (i.uses || 0) >= i.maxUses ? '已用完' : '有效'));
      return `<div class="call-item" data-inv="${esc(i.code)}"><div>${esc(i.channelName)} · ${i.kind === 'register' ? '邀請註冊' : '加入頻道'} · ${st} · ${i.uses || 0}${i.maxUses ? '/' + i.maxUses : ''} 次</div>
        <div class="muted small"><a class="link" href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.url)}</a></div>
        ${i.revoked ? '' : '<button type="button" data-revoke="' + esc(i.code) + '">撤銷</button>'}</div>`;
    }).join('') || '<p class="muted small">尚無邀請</p>';
  } catch { el.innerHTML = ''; }
}
if ($('#bigText') && window.PttBig) { $('#bigText').checked = PttBig.get(); $('#bigText').addEventListener('change', () => PttBig.set($('#bigText').checked)); }
if ($('#saveData')) { $('#saveData').checked = store.saveData; updateCodecStatus(); $('#saveData').addEventListener('change', () => { store.saveData = $('#saveData').checked; updateCodecStatus(); toast(store.saveData ? '已開啟省流量，重新連線後生效' : '已改用未壓縮聲音，重新連線後生效'); if (store.saveData) loadCodec().then(() => forceReconnect('codec on')); else forceReconnect('codec off'); }); }
if ($('#cueTones')) { $('#cueTones').checked = store.cueTones; $('#cueTones').addEventListener('change', () => { store.cueTones = $('#cueTones').checked; if (store.cueTones) cue('permit'); }); }
if ($('#themeSelect')) {
  $('#themeSelect').value = (window.PttTheme && PttTheme.get()) || 'system';
  $('#themeSelect').addEventListener('change', () => PttTheme.set($('#themeSelect').value));
}
if ($('#callRefresh')) $('#callRefresh').addEventListener('click', loadCalls);
if ($('#callExport')) $('#callExport').addEventListener('click', downloadCallsCsv);
if ($('#inviteAccept')) $('#inviteAccept').addEventListener('click', async () => {
  const code = parseInviteCode($('#inviteCodeIn').value);
  const err = $('#inviteJoinErr'); err.textContent = '';
  if (!code) { err.textContent = '請輸入有效的邀請碼或連結'; return; }
  try {
    const r = await fetch('/api/invites/accept', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { err.textContent = j.message || '無法加入'; return; }
    toast('已加入 ' + ((j.channel && j.channel.name) || '頻道'));
    if (j.channel && j.channel.id) wsSend({ t: 'join', channel: j.channel.id });
  } catch { err.textContent = '無法連線到伺服器'; }
});
if ($('#inviteCreate')) $('#inviteCreate').addEventListener('click', async () => {
  const channelId = $('#inviteChannel').value;
  const kind = $('#inviteKind').value;
  const hours = $('#inviteHours').value;
  const uses = $('#inviteUses').value;
  const body = { channelId, kind };
  if (hours) body.expiresInHours = +hours;
  if (uses) body.maxUses = +uses;
  try {
    const r = await fetch('/api/invites', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(j.message || '無法產生邀請'); return; }
    const inv = j.invite;
    $('#inviteResult').classList.remove('hidden');
    $('#inviteUrl').textContent = inv.url; $('#inviteUrl').href = inv.url;
    inviteQrUrl(inv.code).then(u => { if (u) $('#inviteQr').src = u; });
    loadMyInvites();
  } catch { toast('無法連線到伺服器'); }
});
if ($('#inviteMine')) $('#inviteMine').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-revoke]'); if (!b) return;
  if (!confirm('確定撤銷此邀請？')) return;
  await fetch('/api/invites/revoke', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ code: b.dataset.revoke }) });
  loadMyInvites();
});
