// 第二階段端對端測試（協定層，模擬多個帳號）
// 用法：ADMIN_USERNAME=... ADMIN_PASSWORD=... node test/e2e.js [baseUrl] [--data-dir=路徑]
// 測試會自行建立 t_ 開頭的測試帳號與頻道，最後全部刪除。
const fs = require('fs'); const path = require('path');
const WebSocket = require('ws');
const BASE = (process.argv.find(a => /^https?:/.test(a)) || 'http://localhost:8800').replace(/\/$/, '');
const DATA_DIR = (process.argv.find(a => a.startsWith('--data-dir=')) || '').slice(11);
const WSURL = BASE.replace(/^http/, 'ws') + '/ws';
const ADMIN_U = process.env.ADMIN_USERNAME, ADMIN_P = process.env.ADMIN_PASSWORD;
if (!ADMIN_U || !ADMIN_P) { console.error('請設定 ADMIN_USERNAME / ADMIN_PASSWORD'); process.exit(2); }
const results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name]); console.log(cond ? 'PASS' : 'FAIL', name, extra); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
// 每次測試用一個隨機的來源位址，避免連跑幾次時被「同一 IP」的次數限制擋住（限制本身另有測試）。
// 伺服器不再相信 X-Forwarded-For，所以要用測試密語（伺服器的 TEST_IP_SECRET，這裡從 GEELO_TEST_SECRET 讀；不會印出）。
const TEST_SECRET = process.env.GEELO_TEST_SECRET || '';
if (!TEST_SECRET) console.log('（提醒：沒設定 GEELO_TEST_SECRET，所有請求都會用這台電腦的真實位址，連跑幾次可能被次數限制擋住）');
const ipHdr = (ip) => TEST_SECRET ? { 'X-Geelo-Test-Ip': ip, 'X-Geelo-Test-Secret': TEST_SECRET } : {};
const RUN_IP = `10.${90 + Math.floor(Math.random() * 100)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
async function http(method, p, body, token) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...ipHdr(RUN_IP), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
const login = async (u, p, org = 'DEMO') => (await http('POST', '/api/login', { username: u, password: p, org })).body?.token;
function client(token, label, extraHello = {}, wsUrl = WSURL) {
  return new Promise((res) => {
    const ws = new WebSocket(wsUrl); const c = { ws, label, msgs: [], bin: [], closed: null };
    c.send = (o) => ws.send(JSON.stringify(o));
    c.wait = (pred, ms = 6000) => new Promise((r, j) => { const t0 = Date.now(); (function chk() { const m = c.msgs.find(pred); if (m) return r(m); if (Date.now() - t0 > ms) return j(new Error('timeout ' + label)); setTimeout(chk, 25); })(); });
    c.has = (pred) => c.msgs.some(pred);
    c.clear = () => { c.msgs = []; c.bin = []; };
    ws.on('message', (d, isBin) => { if (isBin) c.bin.push(Buffer.from(d)); else c.msgs.push(JSON.parse(d.toString())); });
    ws.on('close', (code) => { c.closed = code; });
    ws.on('error', () => {});
    ws.on('open', () => { c.send({ t: 'hello', token, ...extraHello }); const t0 = Date.now(); (function chk() { if (c.msgs.some(m => m.t === 'welcome' || m.t === 'auth_failed') || c.closed) return res(c); if (Date.now() - t0 > 8000) return res(c); setTimeout(chk, 25); })(); });
  });
}
function tone(ms, f = 440) { const n = 16000 * ms / 1000; const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * i / 16000) * 8000), i * 2); return b; }
async function isOnlineAdm(tok, id) { const r = await http('GET', '/api/admin/users', null, tok); return r.body.users.find(u => u.id === id)?.online; }
// 經過 Render 代理時，伺服器端關閉的 WebSocket 不一定會即時傳到客戶端；前端收到 auth_failed 會自行關閉
async function waitClosed(c, ms = 4000) { const t0 = Date.now(); while (c.closed === null && Date.now() - t0 < ms) await sleep(50); return c.closed; }
async function talk(c, conv, ms = 300, extra = {}) {
  c.send({ t: 'ptt_start', conv, ...extra });
  const g = await c.wait(m => (m.t === 'floor_granted' || m.t === 'floor_denied') && !m._seen); g._seen = true; return g;
}
function walk(d) { let out = []; if (!fs.existsSync(d)) return out; for (const f of fs.readdirSync(d)) { const p = path.join(d, f); out = out.concat(fs.statSync(p).isDirectory() ? walk(p) : [p]); } return out; }

(async () => {
  const sfx = Date.now().toString(36).slice(-5);
  const created = { users: [], channels: [], orgs: [] };
  let adminTok;
  let demoSeatRestore = null;
  try {
    const h = await http('GET', '/api/health');
    ok('健康檢查', h.status === 200 && h.body.ok && h.body.storesAudio === false, JSON.stringify(h.body));

    // ===== 未登入 =====
    const anon = await client('not-a-token', 'anon');
    ok('未登入（無效 token）的 WebSocket 被拒絕', anon.has(m => m.t === 'auth_failed') && !anon.has(m => m.t === 'welcome'));
    ok('未登入呼叫 API 回 401', (await http('GET', '/api/admin/users')).status === 401 && (await http('GET', '/api/locations')).status === 401 && (await http('GET', '/api/me')).status === 401);
    ok('錯誤密碼登入失敗', (await http('POST', '/api/login', { username: ADMIN_U, password: ADMIN_P + 'x', org: 'DEMO' })).status === 401);
    adminTok = await login(ADMIN_U, ADMIN_P);
    {
      // 亂填 X-Forwarded-For 不能改變伺服器看到的來源位址（不帶測試密語）
      const ptok = await login(ADMIN_U, ADMIN_P, 'PLATFORM');
      const chk = (h) => fetch(BASE + '/api/platform/ip-check', { headers: { Authorization: 'Bearer ' + ptok, ...h } }).then(r => r.json());
      const a = await chk({}), b = await chk({ 'X-Forwarded-For': '1.2.3.4' }), c = await chk({ 'X-Forwarded-For': '9.9.9.9, 8.8.4.4' });
      const d = TEST_SECRET ? await chk({ 'X-Geelo-Test-Ip': '10.66.6.6', 'X-Geelo-Test-Secret': 'wrong-secret-value' }) : a;
      ok('亂填 X-Forwarded-For 或錯的測試密語，伺服器看到的位址不變', a.ip && a.ip === b.ip && a.ip === c.ip && a.ip === d.ip && !['1.2.3.4', '9.9.9.9', '8.8.4.4', '10.66.6.6'].includes(a.ip), 'hops=' + a.trustedHops);
      if (TEST_SECRET) ok('帶對測試密語才可以指定位址（只給自動測試用）', (await chk(ipHdr('10.66.6.6'))).ip === '10.66.6.6');
    }
    ok('管理員登入成功', !!adminTok);
    const meA = await http('GET', '/api/me', null, adminTok);
    ok('管理員身分為 admin', meA.body?.user?.role === 'admin');
    ok('管理員以 DEMO 登入會帶公司資料', meA.body?.org?.code === 'DEMO');
    // 測試會建立十幾個帳號；DEMO 已有真人帳號時可能碰到座位上限，先暫時放寬，結束時還原
    const orgList = await http('GET', '/api/platform/orgs', null, adminTok);
    const demoOrg = (orgList.body.orgs || []).find(o => o.code === 'DEMO');
    if (demoOrg && (demoOrg.seatLimit || 0) < 50) {
      demoSeatRestore = { id: demoOrg.id, seatLimit: demoOrg.seatLimit };
      await http('PATCH', '/api/platform/orgs/' + demoOrg.id, { seatLimit: 50 }, adminTok);
    }

    // ===== 後台：建立使用者與頻道、指派角色 =====
    const mk = async (key, name, password, role) => {
      const r = await http('POST', '/api/admin/users', { username: `t_${key}_${sfx}`, displayName: name, password, role }, adminTok);
      if (r.status !== 201) throw new Error('create user failed ' + JSON.stringify(r.body));
      created.users.push(r.body.user.id); return { ...r.body.user, password: password || r.body.password };
    };
    const sup = await mk('sup', '主管王', 'Sup-pass-123'), m1 = await mk('m1', '一般李', 'M1-pass-123'), m2 = await mk('m2', '一般陳', 'M2-pass-123');
    const lis = await mk('lis', '只聽林', 'Lis-pass-123'), outs = await mk('out', '局外張', '');
    ok('後台建立 5 個使用者（未給密碼時自動產生）', created.users.length === 5 && outs.password && outs.password.length >= 12);
    ok('重複帳號被拒絕', (await http('POST', '/api/admin/users', { username: `t_sup_${sfx}`, password: 'xxxxxxxx1' }, adminTok)).status === 409);
    const chR = await http('POST', '/api/admin/channels', { name: `測試頻道-${sfx}`, open: false }, adminTok);
    const CH = chR.body.channel.id; created.channels.push(CH);
    ok('後台建立封閉頻道', chR.status === 201 && chR.body.channel.open === false);
    for (const [u, role] of [[sup, 'supervisor'], [m1, 'member'], [m2, 'member'], [lis, 'listener']]) await http('PUT', `/api/admin/channels/${CH}/members/${u.id}`, { role }, adminTok);
    const chs = await http('GET', '/api/admin/channels', null, adminTok);
    const roles = Object.fromEntries(chs.body.channels.find(c => c.id === CH).members.map(m => [m.name, m.role]));
    ok('後台指派頻道角色（主管/一般/只聽）', roles['主管王'] === 'supervisor' && roles['一般李'] === 'member' && roles['只聽林'] === 'listener', JSON.stringify(roles));

    // ===== 非管理員進不了後台 =====
    const tok = {}; for (const u of [sup, m1, m2, lis, outs]) tok[u.id] = await login(u.username, u.password);
    ok('一般使用者可以登入', Object.values(tok).every(Boolean));
    const r403 = await http('GET', '/api/admin/users', null, tok[m1.id]);
    const r403b = await http('POST', '/api/admin/channels', { name: 'x' }, tok[m1.id]);
    ok('非管理員呼叫後台 API 回 403', r403.status === 403 && r403b.status === 403);

    // ===== 連線、頻道權限 =====
    const C = {}; for (const u of [sup, m1, m2, lis, outs]) C[u.id] = await client(tok[u.id], u.displayName);
    const ADM = await client(adminTok, 'admin');
    ok('所有帳號 WebSocket 登入成功', [...Object.values(C), ADM].every(c => c.has(m => m.t === 'welcome')));
    const outWelcome = C[outs.id].msgs.find(m => m.t === 'welcome');
    ok('局外人的頻道清單看不到封閉頻道', !outWelcome.channels.some(c => c.id === CH) && outWelcome.channels.some(c => c.id === 'lobby'));
    C[outs.id].send({ t: 'join', channel: CH });
    ok('局外人加入封閉頻道被拒', !!(await C[outs.id].wait(m => m.t === 'error' && m.code === 'no_access')));
    C[outs.id].send({ t: 'join', channel: 'lobby' }); ADM.send({ t: 'join', channel: 'lobby' });
    for (const u of [sup, m1, m2, lis]) C[u.id].send({ t: 'join', channel: CH });
    for (const u of [sup, m1, m2, lis]) await C[u.id].wait(m => m.t === 'joined' && m.channel === CH);
    await sleep(400);
    const mem = [...C[m1.id].msgs].reverse().find(m => m.t === 'members' && m.channel === CH);
    ok('頻道成員名單含 4 人與角色', mem && mem.members.length === 4 && mem.members.find(x => x.id === lis.id).role === 'listener', mem && mem.members.map(x => x.name + ':' + x.role).join(','));

    // ===== 對講 + floor control（原有功能）=====
    const g1 = await talk(C[m1.id], CH);
    ok('一般成員取得發言權', g1.t === 'floor_granted');
    await C[m2.id].wait(m => m.t === 'talk_start' && m.from === m1.id);
    const b1 = await talk(C[m2.id], CH);
    ok('同優先權的另一位一般成員被擋（busy）', b1.t === 'floor_denied' && b1.reason === 'busy' && b1.byName === '一般李');
    const pcm = tone(500); for (let i = 0; i < 5; i++) { C[m1.id].ws.send(pcm.subarray(i * 3200, (i + 1) * 3200)); await sleep(60); }
    await sleep(500);
    const got = (c) => Buffer.concat(c.bin.map(b => b.subarray(4)));
    ok('語音即時轉發給同頻道（含只聽者），內容一致', got(C[m2.id]).equals(pcm) && got(C[lis.id]).equals(pcm) && got(C[sup.id]).equals(pcm), `${C[m2.id].bin.length} 包`);
    ok('其他頻道的人收不到', C[outs.id].bin.length === 0 && ADM.bin.length === 0 && C[m1.id].bin.length === 0);
    const lisTry = await talk(C[lis.id], CH);
    ok('只聽者按講被拒（listen_only）', lisTry.t === 'floor_denied' && lisTry.reason === 'listen_only');

    // ===== 優先搶話 =====
    const gs = await talk(C[sup.id], CH);
    const rev = await C[m1.id].wait(m => m.t === 'floor_revoked' && m.reason === 'preempted');
    const te = await C[m2.id].wait(m => m.t === 'talk_end' && m.reason === 'preempted');
    ok('主管按下可中斷一般成員，被中斷者收到提示', gs.t === 'floor_granted' && rev.byName === '主管王' && te.byName === '主管王');
    const back = await talk(C[m1.id], CH);
    ok('主管說話時一般成員無法搶回（busy）', back.t === 'floor_denied' && back.reason === 'busy' && back.byName === '主管王');
    C[sup.id].ws.send(tone(200)); await sleep(150); C[sup.id].send({ t: 'ptt_stop' });
    await C[m2.id].wait(m => m.t === 'talk_end' && m.from === sup.id && m.reason === 'released');

    // ===== 持續說話：鎖定講話 / 聲控（同一套 floor 協定）=====
    const hT = await http('GET', '/api/health');
    const MAXMS = hT.body.maxTalkMs, CDMS = hT.body.talkCooldownMs;
    ok('健康檢查回報發話上限、冷卻與講話方式', MAXMS >= 5000 && typeof CDMS === 'number' && JSON.stringify(hT.body.talkModes) === '["hold","lock","vox"]', `max=${MAXMS} cd=${CDMS}`);
    for (const c of Object.values(C)) c.clear();
    const silence = Buffer.alloc(3200);
    const gHold = await talk(C[m1.id], CH);
    ok('沒帶 mode 時視為按住講話（向下相容）', gHold.t === 'floor_granted' && gHold.mode === 'hold');
    C[m1.id].send({ t: 'ptt_stop' }); await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id && m.reason === 'released');
    for (const c of Object.values(C)) c.clear();
    // 鎖定講話：持續送 2.5 秒（含靜音）不會被收回，再點一下結束
    const gLock = await talk(C[m1.id], CH, 0, { mode: 'lock' });
    const tsLock = await C[m2.id].wait(m => m.t === 'talk_start' && m.from === m1.id);
    ok('鎖定講話取得發言權，帶 mode=lock 與上限', gLock.t === 'floor_granted' && gLock.mode === 'lock' && gLock.maxMs === MAXMS && tsLock.mode === 'lock');
    for (let i = 0; i < 25; i++) { C[m1.id].ws.send(i % 2 ? silence : tone(100)); await sleep(100); }
    ok('鎖定講話持續 2.5 秒沒有被中斷', !C[m1.id].has(m => m.t === 'floor_revoked') && !C[m2.id].has(m => m.t === 'talk_end'));
    const busyLock = await talk(C[m2.id], CH, 0, { mode: 'lock' });
    ok('鎖定講話中，同優先權的人被擋（busy）', busyLock.t === 'floor_denied' && busyLock.reason === 'busy');
    C[m1.id].send({ t: 'ptt_stop' });
    const teLock = await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id);
    ok('再點一下結束鎖定講話（released，有時長）', teLock.reason === 'released' && teLock.mode === 'lock' && teLock.lastTalk && teLock.lastTalk.durMs >= 2000, JSON.stringify(teLock.lastTalk));
    // 鎖定講話被主管插話
    for (const c of Object.values(C)) c.clear();
    await talk(C[m1.id], CH, 0, { mode: 'lock' }); C[m1.id].ws.send(tone(100));
    const gSupL = await talk(C[sup.id], CH);
    const revL = await C[m1.id].wait(m => m.t === 'floor_revoked' && m.reason === 'preempted');
    ok('鎖定講話可被較高優先權插話並收到通知', gSupL.t === 'floor_granted' && revL.byName === '主管王');
    C[sup.id].ws.send(tone(100)); C[sup.id].send({ t: 'ptt_stop' }); await C[m2.id].wait(m => m.t === 'talk_end' && m.from === sup.id);
    // 聲控：不搶話
    for (const c of Object.values(C)) c.clear();
    await talk(C[m1.id], CH); C[m1.id].ws.send(tone(100));
    const voxSup = await talk(C[sup.id], CH, 0, { mode: 'vox' });
    ok('聲控不會插話（主管聲控遇到有人說話回 busy）', voxSup.t === 'floor_denied' && voxSup.reason === 'busy' && voxSup.mode === 'vox' && !C[m1.id].has(m => m.t === 'floor_revoked'));
    C[m1.id].send({ t: 'ptt_stop' }); await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id);
    // 聲控：說一段、停頓放掉、再說一段
    for (const c of Object.values(C)) c.clear();
    let voxOk = true;
    for (let k = 0; k < 3; k++) {
      const gv = await talk(C[m2.id], CH, 0, { mode: 'vox' });
      const ts = await C[m1.id].wait(m => m.t === 'talk_start' && m.from === m2.id && m.mode === 'vox' && !m._seen); ts._seen = true;
      for (let i = 0; i < 4; i++) { C[m2.id].ws.send(tone(100)); await sleep(80); }
      C[m2.id].send({ t: 'ptt_stop' });
      const te = await C[m1.id].wait(m => m.t === 'talk_end' && m.from === m2.id && !m._seen); te._seen = true;
      voxOk = voxOk && gv.t === 'floor_granted' && gv.mode === 'vox' && te.reason === 'released' && te.mode === 'vox';
      await sleep(150);
    }
    ok('聲控連續 3 段：每段都正常取得與放掉發言權', voxOk);
    ok('聲控語音有轉發給同頻道', C[m1.id].bin.length >= 10 && C[lis.id].bin.length >= 10, `${C[m1.id].bin.length} 包`);
    // 聲控被主管插話
    for (const c of Object.values(C)) c.clear();
    await talk(C[m2.id], CH, 0, { mode: 'vox' }); C[m2.id].ws.send(tone(100));
    await talk(C[sup.id], CH);
    const revV = await C[m2.id].wait(m => m.t === 'floor_revoked' && m.reason === 'preempted');
    ok('聲控發話中可被較高優先權插話', !!revV);
    C[sup.id].ws.send(tone(100)); C[sup.id].send({ t: 'ptt_stop' }); await C[m1.id].wait(m => m.t === 'talk_end' && m.from === sup.id);
    // 鎖定講話中切換頻道 → 自動結束
    for (const c of Object.values(C)) c.clear();
    await talk(C[m1.id], CH, 0, { mode: 'lock' }); C[m1.id].ws.send(tone(100));
    C[m1.id].send({ t: 'join', channel: 'lobby' });
    const teSw = await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id);
    ok('鎖定講話中切換頻道，發言權自動釋放', teSw.reason === 'left' || teSw.reason === 'switch', teSw.reason);
    C[m1.id].send({ t: 'join', channel: CH }); await C[m1.id].wait(m => m.t === 'joined' && m.channel === CH);
    // 鎖定講話中斷線 → 自動結束
    for (const c of Object.values(C)) c.clear();
    const X2 = await client(tok[m2.id], 'm2-第二連線');
    X2.send({ t: 'join', channel: CH }); await X2.wait(m => m.t === 'joined' && m.channel === CH);
    const gX = await talk(X2, CH, 0, { mode: 'lock' }); X2.ws.send(tone(100));
    await C[m1.id].wait(m => m.t === 'talk_start' && m.from === m2.id);
    X2.ws.terminate();
    const teDc = await C[m1.id].wait(m => m.t === 'talk_end' && m.from === m2.id, 8000);
    ok('鎖定講話中斷線，發言權自動釋放', gX.t === 'floor_granted' && (teDc.reason === 'disconnect' || teDc.reason === 'stalled'), teDc.reason);
    await sleep(300);
    // 單次發話上限：鎖定講話一直講，到上限伺服器收回並冷卻
    for (const c of Object.values(C)) c.clear();
    const t0Max = Date.now();
    const gMax = await talk(C[m1.id], CH, 0, { mode: 'lock' });
    let revMax = null;
    while (Date.now() - t0Max < MAXMS + 8000) {
      C[m1.id].ws.send(tone(100)); await sleep(200);
      revMax = C[m1.id].msgs.find(m => m.t === 'floor_revoked'); if (revMax) break;
    }
    const elapsedMax = Date.now() - t0Max;
    const teMax = await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id);
    ok('鎖定講話到達上限由伺服器自動收回（timeout）', gMax.t === 'floor_granted' && revMax && revMax.reason === 'timeout' && revMax.maxMs === MAXMS && teMax.reason === 'timeout' && elapsedMax >= MAXMS - 1500 && elapsedMax <= MAXMS + 5000, `${elapsedMax} ms`);
    if (CDMS > 0) {
      const cd = await talk(C[m1.id], CH, 0, { mode: 'vox' });
      ok('到上限後同一人立刻再要發言權被擋（cooldown）', cd.t === 'floor_denied' && cd.reason === 'cooldown' && cd.retryMs > 0 && cd.retryMs <= CDMS, JSON.stringify(cd));
      const other = await talk(C[m2.id], CH);
      ok('冷卻期間其他人可以馬上說話', other.t === 'floor_granted');
      C[m2.id].ws.send(tone(100)); C[m2.id].send({ t: 'ptt_stop' }); await C[m1.id].wait(m => m.t === 'talk_end' && m.from === m2.id && m.reason === 'released');
      await sleep(CDMS + 300);
      const again = await talk(C[m1.id], CH, 0, { mode: 'lock' });
      ok('冷卻結束後可以再講', again.t === 'floor_granted');
      C[m1.id].ws.send(tone(100)); C[m1.id].send({ t: 'ptt_stop' }); await C[m2.id].wait(m => m.t === 'talk_end' && m.from === m1.id && m.reason === 'released');
    }

    // ===== 位置與可見範圍 =====
    for (const c of [...Object.values(C), ADM]) c.clear();
    C[m1.id].send({ t: 'loc', lat: 25.0330, lng: 121.5654, acc: 15, battery: 0.82, charging: false });
    const l2 = await C[m2.id].wait(m => m.t === 'loc' && m.loc.id === m1.id);
    const la = await ADM.wait(m => m.t === 'loc' && m.loc.id === m1.id);
    await sleep(400);
    ok('同頻道成員收到位置與電量', l2.loc.lat === 25.033 && l2.loc.battery === 82 && l2.loc.charging === false && l2.loc.online === true);
    ok('管理員（在別的頻道）也看得到', la.loc.lng === 121.5654);
    ok('其他頻道的一般成員看不到', !C[outs.id].has(m => m.t === 'loc' && m.loc.id === m1.id));
    const apiOut = await http('GET', '/api/locations', null, tok[outs.id]);
    const apiAdm = await http('GET', '/api/locations', null, adminTok);
    const apiM2 = await http('GET', '/api/locations', null, tok[m2.id]);
    ok('位置 API 可見範圍：管理員全體、同頻道可見、他頻道不可見', !apiOut.body.locations.some(l => l.id === m1.id) && apiAdm.body.locations.some(l => l.id === m1.id) && apiM2.body.locations.some(l => l.id === m1.id));
    C[lis.id].send({ t: 'loc', lat: 25.04, lng: 121.56 }); // 不支援電量
    const l3 = await C[m2.id].wait(m => m.t === 'loc' && m.loc.id === lis.id);
    ok('沒有電量資訊時為 null（畫面顯示「不明」）', l3.loc.battery === null);
    const locKeys = Object.keys(apiAdm.body.locations.find(l => l.id === m1.id));
    ok('位置只有最新一筆（沒有軌跡欄位）', !locKeys.some(k => /track|history|points/i.test(k)), locKeys.join(','));

    // ===== 緊急警報 =====
    for (const c of [...Object.values(C), ADM]) c.clear();
    const gsup = await talk(C[sup.id], CH); // 主管先講話
    C[lis.id].send({ t: 'alert_start', lat: 25.0478, lng: 121.5170, acc: 8 });
    const aM2 = await C[m2.id].wait(m => m.t === 'alert');
    const aAdm = await ADM.wait(m => m.t === 'alert');
    const aSelf = await C[lis.id].wait(m => m.t === 'alert');
    await sleep(300);
    ok('警報廣播給同頻道成員與管理員（含姓名與位置）', aM2.alert.name === '只聽林' && aM2.alert.lat === 25.0478 && aAdm.alert.id === aM2.alert.id && aSelf.alert.userId === lis.id && aM2.alert.channelName === `測試頻道-${sfx}`);
    ok('其他頻道的一般成員收不到警報', !C[outs.id].has(m => m.t === 'alert'));
    const galert = await talk(C[lis.id], CH);
    const revSup = await C[sup.id].wait(m => m.t === 'floor_revoked' && m.reason === 'preempted');
    ok('警報期間發送者（即使是只聽）取得最高發話權，可中斷主管', gsup.t === 'floor_granted' && galert.t === 'floor_granted' && galert.prio === 100 && revSup.byName === '只聽林');
    C[lis.id].ws.send(tone(200)); await sleep(100); C[lis.id].send({ t: 'ptt_stop' });
    C[m2.id].send({ t: 'alert_resolve', id: aM2.alert.id });
    ok('非管理員（非發送者）不能解除警報', !!(await C[m2.id].wait(m => m.t === 'error' && m.code === 'forbidden')));
    const lateAlerts = await http('GET', '/api/alerts', null, tok[m2.id]);
    ok('進行中的警報可查詢', lateAlerts.body.alerts.length === 1);
    const res = await http('POST', `/api/admin/alerts/${aM2.alert.id}/resolve`, {}, adminTok);
    const e1 = await C[lis.id].wait(m => m.t === 'alert_end'), e2 = await C[m2.id].wait(m => m.t === 'alert_end');
    ok('管理員解除警報，所有人收到解除通知', res.status === 200 && e1.id === aM2.alert.id && e2.by && (await ADM.wait(m => m.t === 'alert_end')).id === aM2.alert.id);
    const after = await talk(C[lis.id], CH);
    ok('警報解除後只聽者又不能講', after.t === 'floor_denied' && after.reason === 'listen_only');

    // ===== 一對一私人對講 =====
    for (const c of Object.values(C)) c.clear();
    const gd = await talk(C[m1.id], undefined, 0, { to: outs.id });
    await C[outs.id].wait(m => m.t === 'talk_start' && m.conv === gd.conv);
    C[m1.id].ws.send(tone(300)); await sleep(300); C[m1.id].send({ t: 'ptt_stop' });
    await C[outs.id].wait(m => m.t === 'talk_end' && m.conv === gd.conv); await sleep(200);
    ok('私人對講（跨頻道）只有對方收到', gd.t === 'floor_granted' && C[outs.id].bin.length === 1 && C[m2.id].bin.length === 0 && C[sup.id].bin.length === 0);
    ok('私人對講以帳號身分識別', gd.conv === 'dm:' + [m1.id, outs.id].sort().join(':'));

    // ===== 文字與照片 =====
    const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
    C[m2.id].clear();
    const txt = await http('POST', '/api/messages', { conv: CH, text: '你好，這是頻道文字' }, tok[m1.id]);
    const wsChat = await C[m2.id].wait(m => m.t === 'chat' && m.message && m.message.text === '你好，這是頻道文字');
    ok('頻道文字訊息：HTTP 建立且同頻道成員即時收到', txt.status === 201 && txt.body.message.kind === 'text' && wsChat.message.from === m1.id);
    const chatHist = await http('GET', `/api/messages?conv=${CH}`, null, tok[lis.id]);
    ok('只聽者可以讀取頻道文字紀錄', chatHist.status === 200 && chatHist.body.messages.some(x => x.text === '你好，這是頻道文字'));
    const noAuth = await http('GET', `/api/messages?conv=${CH}`);
    const outHist = await http('GET', `/api/messages?conv=${CH}`, null, tok[outs.id]);
    ok('未登入與局外人不能讀頻道訊息', noAuth.status === 401 && outHist.status === 403);
    const ph = await http('POST', '/api/photos', { conv: CH, data: jpeg.toString('base64') }, tok[m1.id]);
    ok('頻道照片上傳成功', ph.status === 201 && ph.body.message.kind === 'photo' && ph.body.message.photoId, JSON.stringify(ph.body && ph.body.message));
    const pid = ph.body.message.photoId;
    const imgOk = await fetch(BASE + '/api/photos/' + pid, { headers: { Authorization: 'Bearer ' + tok[m2.id] } });
    const imgNo = await fetch(BASE + '/api/photos/' + pid);
    const imgOut = await fetch(BASE + '/api/photos/' + pid, { headers: { Authorization: 'Bearer ' + tok[outs.id] } });
    ok('照片網址驗證登入與頻道權限（同頻道可、未登入 401、局外人 403）', imgOk.status === 200 && (imgOk.headers.get('content-type') || '').includes('jpeg') && imgNo.status === 401 && imgOut.status === 403);
    const tooBig = await http('POST', '/api/photos', { conv: CH, data: Buffer.alloc(230 * 1024, 0xff).toString('base64') }, tok[m1.id]);
    ok('超過約 200KB 的照片被拒絕', tooBig.status === 413 || tooBig.status === 400, 'status=' + tooBig.status);
    const dmConv = 'dm:' + [m1.id, outs.id].sort().join(':');
    const dmT = await http('POST', '/api/messages', { conv: dmConv, text: '私人文字' }, tok[m1.id]);
    const dmSee = await http('GET', `/api/messages?conv=${encodeURIComponent(dmConv)}`, null, tok[outs.id]);
    const dmHide = await http('GET', `/api/messages?conv=${encodeURIComponent(dmConv)}`, null, tok[m2.id]);
    ok('一對一文字只有雙方能讀', dmT.status === 201 && dmSee.body.messages.some(x => x.text === '私人文字') && dmHide.status === 403);
    const empty = await http('POST', '/api/messages', { conv: CH, text: '   ' }, tok[m1.id]);
    ok('空白文字被拒絕', empty.status === 400);

    // ===== 調度台 =====
    const dispHtml = await fetch(BASE + '/dispatch');
    ok('/dispatch 頁面可開啟', dispHtml.status === 200 && (await dispHtml.text()).includes('調度台'));
    const dsp = await mk('dsp', '調度甲', 'Dsp-pass-123', 'dispatcher');
    const dsp2 = await mk('dsp2', '調度乙', 'Dsp2-pass-123', 'dispatcher');
    ok('後台可建立調度員角色', dsp.role === 'dispatcher' && dsp2.role === 'dispatcher');
    const rolePatch = await http('PATCH', `/api/admin/users/${dsp.id}`, { role: 'dispatcher' }, adminTok);
    ok('後台可把身分設為調度員', rolePatch.status === 200 && rolePatch.body.user.role === 'dispatcher');
    const dspTok = await login(dsp.username, dsp.password);
    const dsp2Tok = await login(dsp2.username, dsp2.password);
    ok('調度員可以登入', !!dspTok && !!dsp2Tok);
    const D1 = await client(dspTok, 'dsp1'), D2 = await client(dsp2Tok, 'dsp2');
    ok('調度員 welcome 含佇列與調度員名單', D1.has(m => m.t === 'welcome' && Array.isArray(m.queue) && Array.isArray(m.dispatchers)));
    C[m1.id].clear(); C[m1.id].send({ t: 'listen', channels: [CH] });
    ok('一般使用者不能同時監聽多頻道', !!(await C[m1.id].wait(m => m.t === 'error' && m.code === 'forbidden')));
    D1.send({ t: 'listen', channels: [CH, 'lobby'] });
    const listening = await D1.wait(m => m.t === 'listening');
    ok('調度員可同時監聽多個頻道', listening.channels.includes(CH) && listening.channels.includes('lobby'), JSON.stringify(listening.channels));
    C[m1.id].clear(); D1.clear(); C[m2.id].clear();
    const gLis = await talk(C[m1.id], CH);
    C[m1.id].ws.send(tone(250, 660));
    const tsLis = await D1.wait(m => m.t === 'talk_start' && m.from === m1.id && m.conv === CH);
    await sleep(300);
    ok('調度員監聽時可收到頻道誰在講與語音', gLis.t === 'floor_granted' && !!tsLis && D1.bin.length > 0, `frames=${D1.bin.length}`);
    C[m1.id].send({ t: 'ptt_stop' });
    await D1.wait(m => m.t === 'talk_end' && m.from === m1.id);
    D1.clear(); C[m2.id].clear();
    const gDispTalk = await talk(D1, CH);
    D1.ws.send(tone(200, 330));
    await C[m2.id].wait(m => m.t === 'talk_start' && m.from === dsp.id && m.conv === CH);
    await sleep(250);
    ok('調度員可對監聽中的頻道發話，成員聽得到', gDispTalk.t === 'floor_granted' && C[m2.id].bin.length > 0, `frames=${C[m2.id].bin.length}`);
    D1.send({ t: 'ptt_stop' });
    await C[m2.id].wait(m => m.t === 'talk_end' && m.from === dsp.id);
    D1.clear(); C[m1.id].clear();
    C[m1.id].send({ t: 'dispatch_call' });
    const qSelf = await C[m1.id].wait(m => m.t === 'queue_self');
    const qD = await D1.wait(m => m.t === 'queue' && (m.items || []).some(i => i.from === m1.id && i.status === 'waiting'));
    ok('個人呼叫調度台會進入共用佇列', qSelf.item && qSelf.item.status === 'waiting' && !!qD, qSelf.item && qSelf.item.id);
    D1.send({ t: 'dispatch_call' });
    ok('調度員不能呼叫調度台', !!(await D1.wait(m => m.t === 'error' && m.code === 'forbidden')));
    D1.send({ t: 'dispatch_pickup', id: qSelf.item.id });
    const pkUser = await C[m1.id].wait(m => m.t === 'dispatch_pickup');
    const pkD = await D1.wait(m => m.t === 'dispatch_pickup' && m.pickup);
    ok('調度員接聽後轉成一對一', pkUser.conv && pkUser.conv.startsWith('dm:') && pkD.conv === pkUser.conv && pkUser.conv.includes(dsp.id));
    D1.clear(); C[m1.id].clear();
    const gCall = await talk(D1, pkD.conv);
    D1.ws.send(tone(180, 440));
    await C[m1.id].wait(m => m.t === 'talk_start' && m.conv === pkD.conv);
    D1.send({ t: 'ptt_stop' });
    ok('接聽後雙方可一對一對講', gCall.t === 'floor_granted');
    D2.clear(); C[m1.id].clear();
    D1.send({ t: 'dispatch_transfer', id: qSelf.item.id, to: dsp2.id });
    const xfUser = await C[m1.id].wait(m => m.t === 'dispatch_transfer');
    const xf2 = await D2.wait(m => m.t === 'dispatch_transfer' && m.pickup);
    ok('可把通話轉接給其他在線調度員', xfUser.to === dsp2.id && xf2.conv && xf2.conv.includes(dsp2.id) && xf2.conv.includes(m1.id));
    D2.send({ t: 'dispatch_done', id: qSelf.item.id });
    ok('結束呼叫後雙方收到通知', !!(await C[m1.id].wait(m => m.t === 'dispatch_done')) && !!(await D2.wait(m => m.t === 'dispatch_done')));
    for (const c of [D1, D2]) try { c.ws.close(); } catch {}


    // ===== 即時語音轉文字 =====
    const homeHtml = await (await fetch(BASE + '/')).text();
    ok('對講頁面含即時字幕區塊與說明', homeHtml.includes('id="captionLive"') && homeHtml.includes('id="sttHint"'));
    const set0 = await http('GET', '/api/admin/settings', null, adminTok);
    ok('公司預設不儲存字幕', set0.status === 200 && set0.body.settings && set0.body.settings.saveCaptions === false);
    C[m1.id].clear(); C[m2.id].clear();
    const gCap = await talk(C[m1.id], CH);
    C[m1.id].send({ t: 'caption', conv: CH, text: '臨時字幕一二', interim: true });
    const capI = await C[m2.id].wait(m => m.t === 'caption' && m.text === '臨時字幕一二');
    ok('發言中的即時字幕會轉發給同頻道', gCap.t === 'floor_granted' && capI.interim === true && capI.from === m1.id);
    C[m2.id].send({ t: 'caption', conv: CH, text: '不該出現', interim: false });
    await sleep(250);
    ok('非發言者不能送字幕', !C[m1.id].has(m => m.t === 'caption' && m.text === '不該出現'));
    C[m1.id].send({ t: 'caption', conv: CH, text: '最終字幕甲', interim: false });
    await C[m2.id].wait(m => m.t === 'caption' && m.text === '最終字幕甲' && m.interim === false);
    const histOff = await http('GET', `/api/messages?conv=${CH}`, null, tok[m2.id]);
    ok('未開啟存檔時最終字幕不會寫入文字紀錄', !(histOff.body.messages || []).some(x => x.text === '最終字幕甲'));
    const onSave = await http('PATCH', '/api/admin/settings', { saveCaptions: true }, adminTok);
    ok('公司管理員可開啟儲存字幕', onSave.status === 200 && onSave.body.settings.saveCaptions === true);
    C[m2.id].clear();
    C[m1.id].send({ t: 'caption', conv: CH, text: '存檔字幕乙', interim: false });
    const capChat = await C[m2.id].wait(m => m.t === 'chat' && m.message && m.message.kind === 'caption' && m.message.text === '存檔字幕乙');
    const histOn = await http('GET', `/api/messages?conv=${CH}`, null, tok[m2.id]);
    ok('開啟存檔後最終字幕以文字保存（不存語音）', !!capChat && (histOn.body.messages || []).some(x => x.kind === 'caption' && x.text === '存檔字幕乙'));
    C[m1.id].send({ t: 'ptt_stop' });
    await http('PATCH', '/api/admin/settings', { saveCaptions: false }, adminTok);

    // ===== 後台操作即時生效 =====
    await http('DELETE', `/api/admin/channels/${CH}/members/${lis.id}`, null, adminTok);
    const moved = await C[lis.id].wait(m => m.t === 'joined' && m.reason === 'access_changed');
    ok('移除頻道成員 → 立即被移回大廳', moved.channel === 'lobby');
    const dis = await http('PATCH', `/api/admin/users/${m2.id}`, { disabled: true }, adminTok);
    const cl2 = await waitClosed(C[m2.id]); const lg2 = (await http('POST', '/api/login', { username: m2.username, password: m2.password, org: 'DEMO' })).status;
    const on2 = await isOnlineAdm(adminTok, m2.id);
    ok('停用使用者 → 立即被踢下線（收到 auth_failed、伺服器標為離線），且無法再登入', dis.status === 200 && C[m2.id].has(m => m.t === 'auth_failed') && on2 === false && lg2 === 403, `auth_failed=${C[m2.id].has(m => m.t === 'auth_failed')} 伺服器在線=${on2} close=${cl2} login=${lg2}`);
    const offDm = await talk(C[m1.id], undefined, 0, { to: m2.id });
    ok('對不在線（已停用）的人私人對講被拒', offDm.t === 'floor_denied');
    const rp = await http('PATCH', `/api/admin/users/${m1.id}`, { resetPassword: true }, adminTok);
    const cl1 = await waitClosed(C[m1.id]);
    const oldTokOk = (await http('GET', '/api/me', null, tok[m1.id])).status;
    const newOk = !!(await login(m1.username, rp.body.password)), oldPwOk = !!(await login(m1.username, m1.password));
    const on1 = await isOnlineAdm(adminTok, m1.id);
    ok('重設密碼 → 產生新密碼、舊登入與連線失效、新密碼可登入', rp.body.password && oldTokOk === 401 && C[m1.id].has(m => m.t === 'auth_failed') && on1 === false && newOk && !oldPwOk, `伺服器在線=${on1} close=${cl1} oldToken=${oldTokOk} new=${newOk} oldPw=${oldPwOk}`);
    ok('管理員不能停用自己', (await http('PATCH', `/api/admin/users/${meA.body.user.id}`, { disabled: true }, adminTok)).status === 400);
    const supC = C[sup.id]; supC.clear();
    const del = await http('DELETE', `/api/admin/channels/${CH}`, null, adminTok);
    const mv2 = await supC.wait(m => m.t === 'joined' && m.reason === 'access_changed');
    ok('刪除頻道 → 成員被移回大廳；大廳不能刪', del.status === 200 && mv2.channel === 'lobby' && (await http('DELETE', '/api/admin/channels/lobby', null, adminTok)).status === 400);
    created.channels = [];

    // ===== 斷線釋放發言權 =====
    supC.clear(); C[outs.id].clear();
    const gl = await talk(C[outs.id], 'lobby');
    supC.ws.readyState === 1 && await supC.wait(m => m.t === 'talk_start' && m.from === outs.id);
    C[outs.id].ws.terminate();
    const t1 = Date.now(); const rel = await supC.wait(m => m.t === 'talk_end' && (m.reason === 'disconnect' || m.reason === 'stalled'), 25000);
    ok('講話者斷線時伺服器自動釋放發言權', gl.t === 'floor_granted' && !!rel, `原因=${rel.reason}，${Date.now() - t1}ms`);


    // ===== 多公司隔離與收費佔位 =====
    const platHtml = await fetch(BASE + '/platform');
    ok('/platform 頁面可開啟', platHtml.status === 200 && (await platHtml.text()).includes('平台後台'));
    const noOrg = await http('POST', '/api/login', { username: ADMIN_U, password: ADMIN_P });
    ok('登入未帶公司代碼回 400 need_org', noOrg.status === 400 && noOrg.body.error === 'need_org');
    const platLogin = await http('POST', '/api/login', { username: ADMIN_U, password: ADMIN_P, org: 'PLATFORM' });
    ok('平台管理員可用 PLATFORM 代碼登入', platLogin.status === 200 && platLogin.body.user.role === 'admin' && !platLogin.body.org);
    const platTok = platLogin.body.token;
    ok('PLATFORM 範圍不能直接呼叫公司後台', (await http('GET', '/api/admin/users', null, platTok)).status === 400);
    const plans = await http('GET', '/api/platform/plans', null, adminTok);
    ok('方案金額標示為範例佔位', plans.status === 200 && plans.body.example === true && plans.body.plans.standard.example === true && plans.body.plans.standard.priceMonthly === 990);
    const orgCode = ('T' + sfx).toUpperCase();
    const orgC = await http('POST', '/api/platform/orgs', { code: orgCode, name: `測試公司-${sfx}`, plan: 'standard', seatLimit: 1, adminUsername: `t_oa_${sfx}`, adminDisplayName: '公司管甲', adminPassword: 'Oa-pass-123' }, adminTok);
    if (orgC.body && orgC.body.org) created.orgs.push(orgC.body.org.id);
    ok('平台可建立公司並指定公司管理員', orgC.status === 201 && orgC.body.org && orgC.body.org.code === orgCode && orgC.body.admin.role === 'org_admin', JSON.stringify(orgC.body && orgC.body.org));
    const ORG = orgC.body && orgC.body.org;
    const oaTok = ORG ? await login(`t_oa_${sfx}`, 'Oa-pass-123', orgCode) : null;
    ok('公司管理員用該公司代碼登入', !!oaTok);
    ok('公司管理員不能進平台後台 API', oaTok ? (await http('GET', '/api/platform/orgs', null, oaTok)).status === 403 : false);
    const seatDenied = oaTok ? await http('POST', '/api/admin/users', { username: `t_x2_${sfx}`, password: 'Xx-pass-123' }, oaTok) : { status: 0, body: {} };
    ok('超過座位數不能再建立帳號', seatDenied.status === 403 && seatDenied.body.error === 'seat_limit');
    const seatUp = ORG ? await http('PATCH', `/api/platform/orgs/${ORG.id}`, { seatLimit: 5 }, adminTok) : { status: 0, body: {} };
    ok('平台可調整公司座位數', seatUp.status === 200 && seatUp.body.org && seatUp.body.org.seatLimit === 5);
    const sameName = `t_same_${sfx}`;
    const demoTwin = await http('POST', '/api/admin/users', { username: sameName, displayName: '同名甲', password: 'Same-pass-123' }, adminTok);
    if (demoTwin.body && demoTwin.body.user) created.users.push(demoTwin.body.user.id);
    const otherTwin = oaTok ? await http('POST', '/api/admin/users', { username: sameName, displayName: '同名乙', password: 'Othr-pass-123' }, oaTok) : { status: 0, body: {} };
    ok('不同公司可以使用相同帳號名稱', demoTwin.status === 201 && otherTwin.status === 201 && demoTwin.body.user.id !== otherTwin.body.user.id);
    const tokDemoSame = await login(sameName, 'Same-pass-123', 'DEMO');
    const tokOtherSame = otherTwin.status === 201 ? await login(sameName, 'Othr-pass-123', orgCode) : null;
    const crossLogin = await http('POST', '/api/login', { username: sameName, password: 'Same-pass-123', org: orgCode });
    ok('同名帳號在錯誤公司代碼下無法登入', !!tokDemoSame && !!tokOtherSame && crossLogin.status === 401);
    const otherLobby = ORG ? ('lobby-' + ORG.id) : 'lobby-missing';
    const leakChat = tokDemoSame ? await http('POST', '/api/messages', { conv: otherLobby, text: '不該送到別家' }, tokDemoSame) : { status: 0 };
    const leakRead = tokDemoSame ? await http('GET', `/api/messages?conv=${encodeURIComponent(otherLobby)}`, null, tokDemoSame) : { status: 0 };
    ok('不能對另一家公司的大廳傳訊或讀取', leakChat.status === 403 && leakRead.status === 403);
    const demoLobbyRead = tokOtherSame ? await http('GET', '/api/messages?conv=lobby', null, tokOtherSame) : { status: 0 };
    ok('另一家公司讀不到預設公司大廳訊息', demoLobbyRead.status === 403);
    const Cdemo = tokDemoSame ? await client(tokDemoSame, 'demoSame') : { has: () => false, msgs: [], ws: { close() {} } };
    const Coth = tokOtherSame ? await client(tokOtherSame, 'otherSame') : { has: () => false, msgs: [], ws: { close() {} } };
    ok('兩家公司的同名帳號各自 WebSocket 登入', Cdemo.has(m => m.t === 'welcome' && m.org && m.org.code === 'DEMO') && Coth.has(m => m.t === 'welcome' && m.org && m.org.code === orgCode));
    const crossDm = tokDemoSame && otherTwin.body && otherTwin.body.user ? await talk(Cdemo, undefined, 0, { to: otherTwin.body.user.id }) : { t: 'nope' };
    ok('跨公司一對一對講被拒', crossDm.t === 'floor_denied');
    const onlineDemo = ((Cdemo.msgs || []).find(m => m.t === 'welcome') || {}).online || [];
    ok('線上名單不含另一家公司的人', !onlineDemo.some(x => otherTwin.body && otherTwin.body.user && x.id === otherTwin.body.user.id));
    const checkout = oaTok ? await http('POST', '/api/billing/checkout', { plan: 'standard', period: 'monthly' }, oaTok) : { status: 0, body: {} };
    ok('結帳為未接金流的佔位回應', checkout.status === 200 && checkout.body.ok === false && checkout.body.error === 'not_connected' && checkout.body.example === true && checkout.body.amount === 990);
    const expire = ORG ? await http('PATCH', `/api/platform/orgs/${ORG.id}`, { expiresAt: Date.now() - 1000 }, adminTok) : { status: 0 };
    const expLogin = await http('POST', '/api/login', { username: `t_oa_${sfx}`, password: 'Oa-pass-123', org: orgCode });
    ok('方案到期後無法登入', expire.status === 200 && expLogin.status === 403 && expLogin.body.error === 'org_expired');
    const paid = ORG ? await http('POST', `/api/platform/orgs/${ORG.id}/mark-paid`, { days: 30, note: 'e2e 佔位' }, adminTok) : { status: 0, body: {} };
    const paidLogin = await http('POST', '/api/login', { username: `t_oa_${sfx}`, password: 'Oa-pass-123', org: orgCode });
    ok('標記已付款後可再登入（未經過真實金流）', paid.status === 200 && paid.body.org && paid.body.org.billing && paid.body.org.billing.example === true && paidLogin.status === 200);
    const disOrg = ORG ? await http('PATCH', `/api/platform/orgs/${ORG.id}`, { disabled: true }, adminTok) : { status: 0 };
    const disLogin = await http('POST', '/api/login', { username: `t_oa_${sfx}`, password: 'Oa-pass-123', org: orgCode });
    ok('停用公司後無法登入', disOrg.status === 200 && disLogin.status === 403 && disLogin.body.error === 'org_disabled');
    ok('預設公司不能刪除', (await http('DELETE', '/api/platform/orgs/odefault', null, adminTok)).status === 400);
    try { Cdemo.ws.close(); Coth.ws.close(); } catch {}

    // ===== 問題回報 =====
    const rep = await mk('rep', '回報員', 'Rep-pass-123');
    const tokRep = await login(rep.username, rep.password);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    const leakLog = [
      '2026-01-01T00:00:00.000Z [ws] connecting',
      '2026-01-01T00:00:01.000Z [ws] hello token=SUPER_SECRET_TOKEN_VALUE_XXXX',
      '{"password":"hunter2-should-hide","token":"another-secret-token-value"}',
      'ok line'
    ];
    const rpt = await http('POST', '/api/reports', {
      text: '測試回報：連線曾中斷',
      screenshot: png.toString('base64'),
      meta: { platform: 'web', device: 'e2e', os: 'Linux', appVersion: 'e2e', browser: 'node', userAgent: 'e2e', token: 'should-not-appear' },
      log: leakLog
    }, tokRep);
    ok('使用者可送出回報（含截圖與日誌）', rpt.status === 201 && rpt.body.report && rpt.body.report.id && rpt.body.report.hasScreenshot, JSON.stringify(rpt.body && rpt.body.report));
    const rid = rpt.body && rpt.body.report && rpt.body.report.id;
    const rptEmpty = await http('POST', '/api/reports', { text: '   ' }, tokRep);
    ok('空白回報被拒絕', rptEmpty.status === 400);
    const tooShot = await http('POST', '/api/reports', { text: '大圖', screenshot: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(301 * 1024, 1)]).toString('base64') }, tokRep);
    ok('超過約 300KB 的截圖被拒絕', tooShot.status === 413 || tooShot.status === 400, 'status=' + tooShot.status);
    const admList = await http('GET', '/api/admin/reports', null, adminTok);
    const found = (admList.body.reports || []).find(r => r.id === rid);
    ok('公司後台看得到自己公司的回報', admList.status === 200 && !!found);
    ok('回報日誌已過濾 token／密碼', !!(found && found.log && found.log.every(l => !/SUPER_SECRET_TOKEN_VALUE_XXXX|hunter2-should-hide|another-secret-token-value/.test(l))) && JSON.stringify(found && found.meta || {}).indexOf('should-not-appear') < 0, JSON.stringify(found && found.log));
    const shotAdm = await fetch(BASE + '/api/admin/reports/' + rid + '/screenshot', { headers: { Authorization: 'Bearer ' + adminTok } });
    ok('公司後台可下載截圖', shotAdm.status === 200 && (shotAdm.headers.get('content-type') || '').includes('png'));
    const shotNo = await fetch(BASE + '/api/admin/reports/' + rid + '/screenshot');
    ok('未登入不能下載回報截圖', shotNo.status === 401);
    const marked = await http('PATCH', '/api/platform/reports/' + rid, { status: 'handled', note: '已查看' }, adminTok);
    ok('平台後台可標記已處理', marked.status === 200 && marked.body.report.status === 'handled' && marked.body.report.note === '已查看');
    const platList = await http('GET', '/api/platform/reports?status=handled', null, adminTok);
    ok('平台後台可看全部回報', platList.status === 200 && (platList.body.reports || []).some(r => r.id === rid));
    const exported = await http('GET', '/api/platform/reports/export', null, adminTok);
    ok('平台管理員專用匯出 API 可拉回報', exported.status === 200 && Array.isArray(exported.body.reports) && exported.body.reports.some(r => r.id === rid));
    const userList = await http('GET', '/api/admin/reports', null, tokRep);
    ok('一般使用者不能列出公司回報', userList.status === 403);
    let rateHits = 0, lastRate = null;
    for (let i = 0; i < 6; i++) {
      lastRate = await http('POST', '/api/reports', { text: '頻率測試 ' + i }, tokRep);
      if (lastRate.status === 201) rateHits++;
    }
    ok('回報有頻率限制（同一使用者每小時最多 5 則）', lastRate.status === 429 && rateHits <= 5, 'hits=' + rateHits + ' last=' + lastRate.status);

    // ===== 斷線重連與弱網路 =====
    const chR2 = await http('POST', '/api/admin/channels', { name: `重連頻道-${sfx}`, open: false }, adminTok);
    const CH2 = chR2.body.channel.id; created.channels.push(CH2);
    const ra = await mk('ra', '重連甲', 'Ra-pass-123'), rb = await mk('rb', '重連乙', 'Rb-pass-123');
    for (const u of [ra, rb]) await http('PUT', `/api/admin/channels/${CH2}/members/${u.id}`, { role: 'member' }, adminTok);
    const tokA = await login(ra.username, ra.password), tokB = await login(rb.username, rb.password);
    let CA = await client(tokA, '重連甲'), CB = await client(tokB, '重連乙');
    CA.send({ t: 'join', channel: CH2 }); CB.send({ t: 'join', channel: CH2 });
    await CA.wait(m => m.t === 'joined' && m.channel === CH2);
    await CB.wait(m => m.t === 'joined' && m.channel === CH2);

    const pingTs = Date.now();
    CB.clear();
    CB.send({ t: 'ping', ts: pingTs });
    const pong = await CB.wait(m => m.t === 'pong');
    ok('ping 會回 pong 並帶回原時間戳（可供 RTT）', pong.ts === pingTs && typeof pong.serverTime === 'number');

    CB.clear();
    const gDrop = await talk(CA, CH2);
    await CB.wait(m => m.t === 'talk_start' && m.from === ra.id);
    CA.ws.send(tone(200));
    CA.ws.close();
    const teDrop = await CB.wait(m => m.t === 'talk_end' && m.from === ra.id);
    ok('講話中斷線時伺服器安全釋放發言權', gDrop.t === 'floor_granted' && teDrop && (teDrop.reason === 'disconnect' || teDrop.reason === 'stalled'), teDrop && teDrop.reason);
    const afterDrop = await talk(CB, CH2);
    ok('發言權釋放後其他人可立刻取得', afterDrop.t === 'floor_granted');
    CB.send({ t: 'ptt_stop' });
    await CB.wait(m => m.t === 'talk_end' && m.from === rb.id).catch(() => null);
    CA = await client(tokA, '重連甲-resume', { resume: { channel: CH2 } });
    const welR = CA.msgs.find(m => m.t === 'welcome');
    ok('以 token 重連可快速恢復 session 並回到原頻道', !!(welR && welR.resumedChannel === CH2) && CA.has(m => m.t === 'joined' && m.channel === CH2 && m.resumed), JSON.stringify(welR && { resumedChannel: welR.resumedChannel }));

    let weakOk = false, weakExtra = '略過（無法啟動本機代理）';
    try {
      const { startWsProxy } = require('./net-proxy');
      const proxy = await startWsProxy({ target: WSURL, delayMs: 50, dropBin: 0.2 });
      const P1 = await client(tokA, 'ra-proxy', { resume: { channel: CH2 } }, proxy.url);
      const P2 = await client(tokB, 'rb-proxy', { resume: { channel: CH2 } }, proxy.url);
      const joined1 = P1.has(m => m.t === 'welcome');
      const joined2 = P2.has(m => m.t === 'welcome');
      P1.send({ t: 'join', channel: CH2 }); P2.send({ t: 'join', channel: CH2 });
      await P1.wait(m => m.t === 'joined' && m.channel === CH2);
      await P2.wait(m => m.t === 'joined' && m.channel === CH2);
      const gP = await talk(P1, CH2);
      for (let i = 0; i < 8; i++) P1.ws.send(tone(80));
      await sleep(1400);
      P1.send({ t: 'ptt_stop' });
      await sleep(400);
      const gotSome = P2.bin.length > 0;
      weakOk = joined1 && joined2 && gP.t === 'floor_granted' && gotSome;
      weakExtra = `delay=50ms drop=20% frames=${P2.bin.length} dropped=${proxy.stats.dropped} granted=${gP.t}`;
      try { P1.ws.close(); P2.ws.close(); } catch {}
      await proxy.close();
    } catch (e) { weakExtra = String(e.message || e); }
    ok('弱網路代理（延遲＋丟包）下仍可重連、恢復頻道並收到部分語音', weakOk, weakExtra);
    try { CA.ws.close(); CB.ws.close(); } catch {}

    // 清掉本次測試回報，避免留下資料
    const leftover = await http('GET', '/api/platform/reports', null, adminTok);
    for (const r of (leftover.body && leftover.body.reports) || []) {
      if (r.userId === rep.id || (r.text || '').includes('測試回報') || (r.text || '').includes('頻率測試') || (r.text || '').includes('hello debug')) {
        await http('DELETE', '/api/platform/reports/' + r.id, null, adminTok);
      }
    }

    // ===== 上架與刪除帳號 =====
    const privacy = await (await fetch(BASE + '/privacy')).text();
    const terms = await (await fetch(BASE + '/terms')).text();
    const delPage = await (await fetch(BASE + '/delete-account')).text();
    ok('隱私權政策頁說明位置、麥克風、照片 7 天、不存錄音與回報日誌', privacy.includes('【待填】') && privacy.includes('不保存任何錄音') && privacy.includes('7 天') && privacy.includes('問題回報') && privacy.includes('法律專業人士'));
    ok('服務條款頁可開啟', terms.includes('服務條款') && terms.includes('【待填】') && terms.includes('不保存錄音'));
    ok('刪除帳號說明頁提供 Play 要求的網頁入口', delPage.includes('刪除我的帳號') && delPage.includes('最後一位管理員') && delPage.includes('id="delForm"'));


    const vic = await mk('vic', '將刪除', 'Vic-pass-123');
    const tokVic = await login(vic.username, vic.password);
    const vicMsg = await http('POST', '/api/messages', { conv: 'lobby', text: '刪除前留下的話' }, tokVic);
    const delWrong = await http('POST', '/api/me/delete', { password: 'not-the-password' }, tokVic);
    ok('刪除帳號時密碼錯誤會被拒絕', vicMsg.status === 201 && delWrong.status === 400 && delWrong.body.error === 'wrong_password');
    const delVic = await http('POST', '/api/me/delete', { password: 'Vic-pass-123' }, tokVic);
    const loginGone = await http('POST', '/api/login', { username: vic.username, password: 'Vic-pass-123', org: 'DEMO' });
    const lobbyAfter = await http('GET', '/api/messages?conv=lobby', null, adminTok);
    ok('使用者可刪除帳號且之後無法登入', delVic.status === 200 && loginGone.status === 401);
    ok('已刪帳號的訊息會匿名化', (lobbyAfter.body.messages || []).some(m => m.text === '刪除前留下的話' && (m.from === 'deleted' || m.fromName === '已刪除的使用者')));
    const delAdmin = await http('POST', '/api/me/delete', { password: ADMIN_P }, adminTok);
    ok('平台管理員不能自助刪除', delAdmin.status === 400 && delAdmin.body.error === 'platform_admin');
    const lastA = await mk('la', '末管', 'La-pass-123', 'org_admin');
    const tokLA = await login(lastA.username, lastA.password);
    const delLast = await http('POST', '/api/me/delete', { password: 'La-pass-123' }, tokLA);
    ok('公司最後一位管理員不能自助刪除', delLast.status === 400 && delLast.body.error === 'last_admin', JSON.stringify(delLast.body));

    // ===== 通話紀錄、邀請、PTT token =====
    const adminCalls = await http('GET', '/api/admin/calls?limit=50', null, adminTok);
    ok('通話紀錄不含音訊且有說話者與時長', adminCalls.status === 200 && Array.isArray(adminCalls.body.calls) && adminCalls.body.calls.length > 0 && adminCalls.body.calls.every(c => !c.audio && c.fromName && typeof c.durMs === 'number' && (c.preempted === true || c.preempted === false)));
    const csvR = await fetch(BASE + '/api/admin/calls?format=csv', { headers: { Authorization: 'Bearer ' + adminTok } });
    const csvText = await csvR.text();
    ok('通話紀錄可匯出 CSV', csvR.status === 200 && csvText.includes('fromName') && csvText.includes('durMs') && !/RIFF|WAVE/.test(csvText));
    const myCalls = await http('GET', '/api/calls', null, tok[sup.id]);
    ok('使用者看得到自己參與的通話紀錄', myCalls.status === 200 && (myCalls.body.calls || []).some(c => c.from === sup.id || c.peerId === sup.id));

    const joinPage = await (await fetch(BASE + '/join?code=placeholder')).text();
    ok('加入頻道頁可開啟', joinPage.includes('加入頻道') && joinPage.includes('QR'));

    const invCh = await http('POST', '/api/admin/channels', { name: `邀請頻道-${sfx}`, open: false }, adminTok);
    const ICH = invCh.body.channel.id; created.channels.push(ICH);
    await http('PUT', `/api/admin/channels/${ICH}/members/${sup.id}`, { role: 'supervisor' }, adminTok);
    const invByAdmin = await http('POST', '/api/admin/invites', { channelId: ICH, kind: 'join', maxUses: 2, expiresInHours: 24 }, adminTok);
    ok('管理員可產生邀請連結', invByAdmin.status === 201 && invByAdmin.body.invite && invByAdmin.body.invite.url.includes('/join#code='));
    const invQr = await fetch(BASE + '/api/invites/' + invByAdmin.body.invite.code + '/qr');
    const qrTxt = await invQr.text();
    ok('邀請 QR 由本機產生 SVG', invQr.status === 200 && /<svg/i.test(qrTxt) && !qrTxt.includes('http://api.qrserver'));

    const joiner = await mk('jn', '受邀者', 'Jn-pass-123');
    const tokJn = await login(joiner.username, joiner.password);
    const invAcc = await http('POST', '/api/invites/' + invByAdmin.body.invite.code + '/accept', {}, tokJn);
    ok('已登入者可透過邀請加入頻道', invAcc.status === 200 && invAcc.body.channel && invAcc.body.channel.id === ICH);

    const invBySup = await http('POST', '/api/invites', { channelId: ICH, kind: 'join', maxUses: 3, expiresInHours: 2 }, tok[sup.id]);
    ok('頻道主管可產生邀請', invBySup.status === 201 && invBySup.body.invite && invBySup.body.invite.code);

    const invRev = await http('POST', '/api/admin/invites/' + invByAdmin.body.invite.id + '/revoke', {}, adminTok);
    const accGone = await http('POST', '/api/invites/' + invByAdmin.body.invite.code + '/accept', {}, tokJn);
    ok('撤銷後邀請失效', invRev.status === 200 && accGone.status === 410);

    const invReg = await http('POST', '/api/admin/invites', { channelId: ICH, kind: 'register', maxUses: 1 }, adminTok);
    const guestName = `t_new_${sfx}`;
    const registered = await http('POST', '/api/invites/' + invReg.body.invite.code + '/register', { username: guestName, password: 'New-pass-123', displayName: '新人' });
    ok('邀請註冊可建立帳號並加入該公司', registered.status === 201 && registered.body.user && registered.body.user.username === guestName);
    if (registered.body && registered.body.user) created.users.push(registered.body.user.id);
    const guestLogin = await login(guestName, 'New-pass-123');
    ok('邀請註冊的新人可以用該公司代碼登入', !!guestLogin);
    const usedUp = await http('POST', '/api/invites/' + invReg.body.invite.code + '/register', { username: `t_xx_${sfx}`, password: 'New-pass-123', displayName: '另一人' });
    ok('邀請註冊受次數上限限制', usedUp.status === 410, JSON.stringify(usedUp.body));

    const ptt = await http('POST', '/api/me/ptt-push', { platform: 'ios', kind: 'voip-ptt', token: 'aabbccddeeff00112233445566778899', bundleId: 'app.ptt.mobile', channelId: 'lobby', channelUUID: '00000000-0000-4000-8000-000000000001' }, tokJn);
    ok('裝置可登記 PTT token', ptt.status === 200 && ptt.body.ok);
    const pttDel = await http('DELETE', '/api/me/ptt-push', null, tokJn);
    ok('可清除 PTT token', pttDel.status === 200);
    const hApns = await http('GET', '/api/health');
    ok('未設定 APNs 金鑰時功能安靜停用', hApns.body.apns === false);

    // ===== 全面檢查後新增：安全與濫用防護 =====
    {
      // 用自己的帳號與頻道，避免受前面測試（重設密碼、刪帳號）影響
      const q1 = await mk('q1', '測試甲', 'Q1-pass-123'), q2 = await mk('q2', '測試乙', 'Q2-pass-123'), q3 = await mk('q3', '測試丙', 'Q3-pass-123');
      const qch = await http('POST', '/api/admin/channels', { name: `安全頻道-${sfx}`, open: false }, adminTok);
      const QCH = qch.body.channel.id; created.channels.push(QCH);
      for (const u of [q1, q2]) await http('PUT', `/api/admin/channels/${QCH}/members/${u.id}`, { role: 'member' }, adminTok);
      const qtok1 = await login(q1.username, q1.password);
      const page = await fetch(BASE + '/');
      const csp = page.headers.get('content-security-policy') || '';
      ok('網頁有安全標頭（CSP、禁止被嵌入、nosniff）', csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'") && page.headers.get('x-frame-options') === 'DENY' && page.headers.get('x-content-type-options') === 'nosniff', csp.slice(0, 80));
      const joinHtml = await (await fetch(BASE + '/join')).text(), delHtml = await (await fetch(BASE + '/delete-account')).text();
      ok('邀請頁與刪除帳號頁沒有內嵌程式碼（配合 CSP）', !/<script>/.test(joinHtml) && !/<script>/.test(delHtml) && /join\.js/.test(joinHtml) && /delete-account\.js/.test(delHtml));
      const hh = await http('GET', '/api/health');
      ok('健康檢查不公開使用者／公司數量', hh.body.users === undefined && hh.body.orgs === undefined && hh.body.online === undefined);

      // 登入：同一帳號換不同 IP 也會被鎖
      const ghost = `t_ghost_${sfx}`; let lastSt = 0;
      for (let i = 0; i < 31; i++) {
        const r = await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', ...ipHdr(`10.9.${i}.${i + 1}`) }, body: JSON.stringify({ username: ghost, password: 'wrong-' + i, org: 'DEMO' }) });
        lastSt = r.status;
      }
      ok('同一帳號連續錯 30 次後被鎖（換 IP 也一樣）', lastSt === 429, 'last=' + lastSt);

      // 改密碼：錯太多次會被擋；改成功後其他裝置的登入失效
      let pwSt = 0;
      for (let i = 0; i < 11; i++) pwSt = (await http('POST', '/api/me/password', { oldPassword: 'nope-' + i, newPassword: 'whatever-123' }, qtok1)).status;
      ok('改密碼時舊密碼錯 10 次後被擋（429）', pwSt === 429, 'last=' + pwSt);
      const tokA = await login(q2.username, q2.password), tokB = await login(q2.username, q2.password);
      const chg = await http('POST', '/api/me/password', { oldPassword: q2.password, newPassword: 'M2-new-pass-456' }, tokA);
      const meA2 = await http('GET', '/api/me', null, tokA), meB2 = await http('GET', '/api/me', null, tokB);
      ok('改密碼後，其他裝置的登入失效、目前這台保留', chg.status === 200 && meA2.status === 200 && meB2.status === 401, `chg=${chg.status} A=${meA2.status} B=${meB2.status}`);
      q2.password = 'M2-new-pass-456';

      // 重新啟用帳號也要檢查人數上限
      const orgs0 = await http('GET', '/api/platform/orgs', null, adminTok);
      const demo0 = orgs0.body.orgs.find(o => o.code === 'DEMO');
      await http('PATCH', '/api/admin/users/' + q3.id, { disabled: true }, adminTok);
      const orgs1 = await http('GET', '/api/platform/orgs', null, adminTok);
      const used = orgs1.body.orgs.find(o => o.code === 'DEMO').seatsUsed;
      await http('PATCH', '/api/platform/orgs/' + demo0.id, { seatLimit: used }, adminTok);
      const reEn = await http('PATCH', '/api/admin/users/' + q3.id, { disabled: false }, adminTok);
      await http('PATCH', '/api/platform/orgs/' + demo0.id, { seatLimit: demo0.seatLimit }, adminTok);
      const reEn2 = await http('PATCH', '/api/admin/users/' + q3.id, { disabled: false }, adminTok);
      ok('人數已滿時不能重新啟用停用的帳號', reEn.status === 403 && reEn.body.error === 'seat_limit' && reEn2.status === 200, `${reEn.status}/${reEn2.status}`);

      // 邀請連結不會被偽造的標頭變成 javascript: 連結
      const invS = await http('POST', '/api/admin/invites', { channelId: QCH, kind: 'join' }, adminTok);
      const invCode = invS.body && invS.body.invite && invS.body.invite.code;
      const invR = await fetch(BASE + '/api/invites/' + invCode, { headers: { 'X-Forwarded-Proto': 'javascript', 'X-Forwarded-Host': 'x%0aalert(1)' } });
      const invJ = await invR.json().catch(() => ({}));
      ok('邀請連結只會是 http/https 網址', invR.status === 200 && /^https?:\/\/[A-Za-z0-9.:-]+\/join#code=/.test(invJ.invite.url), invJ.invite && invJ.invite.url);
      if (invS.body && invS.body.invite) await http('DELETE', '/api/admin/invites/' + invS.body.invite.id, null, adminTok);

      // WebSocket：文字洗版限速、語音封包檢查、警報位置檢查
      const F1 = await client(qtok1, 'flood1'), F2 = await client(await login(q2.username, q2.password), 'flood2');
      F1.send({ t: 'join', channel: QCH }); F2.send({ t: 'join', channel: QCH });
      await F1.wait(m => m.t === 'joined' && m.channel === QCH); await F2.wait(m => m.t === 'joined' && m.channel === QCH);
      for (let i = 0; i < 25; i++) F1.send({ t: 'chat', conv: QCH, text: '洗版測試 ' + i });
      await sleep(800);
      const chatsGot = F2.msgs.filter(m => m.t === 'chat' && (m.message.text || '').startsWith('洗版測試')).length;
      ok('連續狂送文字會被限速', F1.has(m => m.t === 'error' && m.code === 'rate_limited') && chatsGot <= 12, 'got=' + chatsGot);
      await sleep(3500);
      const gF = await talk(F1, QCH);
      await F2.wait(m => m.t === 'talk_start' && m.from === q1.id);
      F2.bin = [];
      F1.ws.send(Buffer.alloc(20000)); F1.ws.send(Buffer.alloc(3201));
      await sleep(300);
      const badDropped = F2.bin.length === 0;
      for (let i = 0; i < 60; i++) F1.ws.send(tone(100)); // 一口氣送 6 秒
      await sleep(800);
      F1.send({ t: 'ptt_stop' });
      await F2.wait(m => m.t === 'talk_end' && m.from === q1.id).catch(() => null); // 等網路上還在路上的封包都到（雲端測試較慢）
      await sleep(200);
      const relayedMs = F2.bin.reduce((n, b) => n + (b.length - 4), 0) / 32;
      ok('過大或格式錯的語音封包會被丟掉', gF.t === 'floor_granted' && badDropped);
      ok('送得比即時快太多的語音會被截掉（防灌爆聽眾流量）', relayedMs >= 2500 && relayedMs <= 4500, Math.round(relayedMs) + ' ms');
      F1.send({ t: 'alert_start', lat: 999, lng: 'abc', acc: { x: 1 } });
      const al = await F2.wait(m => m.t === 'alert' && m.alert.userId === q1.id);
      ok('警報的位置格式不對時當作「位置不明」', al.alert.lat === null && al.alert.lng === null && al.alert.acc === null, JSON.stringify([al.alert.lat, al.alert.lng, al.alert.acc]));
      F1.send({ t: 'alert_resolve', id: al.alert.id });
      await F2.wait(m => m.t === 'alert_end' && m.id === al.alert.id);
      F1.ws.close(); F2.ws.close();
    }

    // ===== 刷臉／指紋登入（Android 裝置金鑰） =====
    {
      const d1 = await mk('d1', '指紋甲', 'D1-pass-123');
      const dl = (tok, ip) => fetch(BASE + '/api/login/device', { method: 'POST', headers: { 'Content-Type': 'application/json', ...ipHdr(ip || RUN_IP) }, body: JSON.stringify({ deviceToken: tok }) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
      const newKey = async (tok, name = '測試手機') => (await http('POST', '/api/me/device-keys', { name }, tok)).body;
      let t1 = await login(d1.username, d1.password);
      const k1 = await newKey(t1);
      ok('開啟刷臉／指紋登入：伺服器發一把裝置金鑰（只回傳一次）', k1 && typeof k1.deviceToken === 'string' && k1.deviceToken.length >= 40 && /^dk/.test(k1.deviceKey.id), k1 && k1.deviceKey && k1.deviceKey.name);
      const lst = await http('GET', '/api/me/device-keys', null, t1);
      ok('裝置清單不會再顯示金鑰本身或雜湊', lst.body.deviceKeys.length === 1 && !JSON.stringify(lst.body).includes(k1.deviceToken) && Object.keys(lst.body.deviceKeys[0]).sort().join() === 'createdAt,id,lastUsed,name');
      const r1 = await dl(k1.deviceToken);
      const meR = await http('GET', '/api/me', null, r1.body && r1.body.token);
      ok('用裝置金鑰換到新的登入（等同密碼登入）', r1.status === 200 && meR.status === 200 && meR.body.user.id === d1.id && r1.body.deviceKeyId === k1.deviceKey.id);
      const rBad = await dl('x'.repeat(43), '10.77.1.1'), rShort = await dl('abc', '10.77.1.1');
      ok('錯的或格式不對的裝置金鑰登入失敗', rBad.status === 401 && rBad.body.error === 'device_key_invalid' && rShort.status === 401);
      await http('DELETE', '/api/me/device-keys/' + k1.deviceKey.id, null, t1);
      ok('設定裡關掉後，舊的裝置金鑰立刻失效', (await dl(k1.deviceToken)).status === 401);
      const k2 = await newKey(t1);
      await http('POST', '/api/logout', { deviceKeyId: k2.deviceKey.id }, t1);
      ok('登出（帶裝置金鑰編號）後，裝置金鑰和登入都失效', (await dl(k2.deviceToken)).status === 401 && (await http('GET', '/api/me', null, t1)).status === 401);
      t1 = await login(d1.username, d1.password);
      const k3 = await newKey(t1);
      const s3 = (await dl(k3.deviceToken)).body.token;
      await http('POST', '/api/logout', {}, s3);
      ok('用刷臉／指紋登入的那次登出，也會把那把裝置金鑰作廢', (await dl(k3.deviceToken)).status === 401);
      const k4 = await newKey(t1);
      const chg = await http('POST', '/api/me/password', { oldPassword: d1.password, newPassword: 'D1-new-pass-456' }, t1);
      d1.password = 'D1-new-pass-456';
      ok('改密碼後所有裝置金鑰作廢', chg.status === 200 && chg.body.deviceKeysRevoked === true && (await dl(k4.deviceToken)).status === 401);
      const k5 = await newKey(t1);
      const pDis = await http('PATCH', '/api/admin/users/' + d1.id, { disabled: true }, adminTok);
      const rDis = await dl(k5.deviceToken);
      const pEn = await http('PATCH', '/api/admin/users/' + d1.id, { disabled: false }, adminTok);
      const rRe = await dl(k5.deviceToken);
      ok('帳號被停用時裝置金鑰作廢（重新啟用也不會復活）', rDis.status === 401 && rRe.status === 401, JSON.stringify([!!(k5 && k5.deviceToken), pDis.status, rDis.status, pEn.status, rRe.status]));
      t1 = await login(d1.username, d1.password);
      const k6 = await newKey(t1);
      await http('PATCH', '/api/admin/users/' + d1.id, { password: 'D1-admin-reset-789' }, adminTok);
      d1.password = 'D1-admin-reset-789';
      const r6 = await dl(k6.deviceToken);
      ok('管理員重設密碼時裝置金鑰作廢', r6.status === 401, JSON.stringify([!!(k6 && k6.deviceToken), r6.status]));
      t1 = await login(d1.username, d1.password);
      const many = []; for (let i = 0; i < 6; i++) many.push(await newKey(t1, '手機' + i));
      const lst2 = await http('GET', '/api/me/device-keys', null, t1);
      const m0 = await dl(many[0] && many[0].deviceToken), m5 = await dl(many[5] && many[5].deviceToken);
      ok('每人最多 5 支手機，第 6 支會擠掉最舊的', lst2.body.deviceKeys && lst2.body.deviceKeys.length === 5 && m0.status === 401 && m5.status === 200, JSON.stringify([lst2.status, lst2.body.deviceKeys && lst2.body.deviceKeys.length, m0.status, m5.status, many.filter(Boolean).length]));
      let last = 0; const ip = `10.78.${Math.floor(Math.random() * 200)}.9`;
      for (let i = 0; i < 21; i++) last = (await dl('y'.repeat(40) + i, ip)).status;
      const blockedGood = (await dl(many[5].deviceToken, ip)).status;
      ok('同一網路位址亂猜裝置金鑰 20 次後被鎖（連正確的也先擋）', last === 429 && blockedGood === 429, `${last}/${blockedGood}`);
      let lastC = 0; for (let i = 0; i < 10; i++) lastC = (await http('POST', '/api/me/device-keys', { name: 'x' }, t1)).status;
      ok('建立裝置金鑰有次數限制（每小時 20 次）', lastC === 429, 'last=' + lastC);
      if (DATA_DIR) {
        await sleep(300);
        const txt = fs.readFileSync(path.join(DATA_DIR, 'db.json'), 'utf8');
        ok('伺服器資料裡只存裝置金鑰的雜湊，沒有原文', !txt.includes(many[5].deviceToken) && txt.includes('"deviceKeys"'));
      }
    }

    // ===== 語音壓縮（Opus）與新舊版相容 =====
    {
      const G = require('../public/opus-codec');
      const OC = await G.init(require('opusscript/build/opusscript_native_wasm.js')());
      const chirp = (n) => { const x = new Int16Array(n); for (let i = 0; i < n; i++) x[i] = Math.round(9000 * Math.sin(2 * Math.PI * (200 * i / 16000 + 1500 * (i / 16000) ** 2 / 2))); return x; };
      const corr = (x, y, maxD = 500) => { let best = 0; for (let d = 0; d < maxD; d++) { let a = 0, b = 0, c = 0; for (let i = 1600; i < x.length - 1600; i += 2) { const q = y[i + d] || 0; a += x[i] * q; b += x[i] * x[i]; c += q * q; } const r = a / Math.sqrt(b * c || 1); if (r > best) best = r; } return best; };
      const pcmOf = (bins) => { const n = bins.reduce((k, b) => k + b.length - 4, 0); const out = new Int16Array(n / 2); let o = 0; for (const b of bins) { const v = new Int16Array(b.buffer.slice(b.byteOffset + 4, b.byteOffset + b.length)); out.set(v, o); o += v.length; } return out; };
      const o1 = await mk('o1', '壓縮甲', 'O1-pass-123'), o2 = await mk('o2', '舊版乙', 'O2-pass-123'), o3 = await mk('o3', '壓縮丙', 'O3-pass-123');
      const och = await http('POST', '/api/admin/channels', { name: `壓縮頻道-${sfx}`, open: false }, adminTok);
      const OCH = och.body.channel.id; created.channels.push(OCH);
      for (const u of [o1, o2, o3]) await http('PUT', `/api/admin/channels/${OCH}/members/${u.id}`, { role: 'member' }, adminTok);
      const OPUS_HELLO = { audio: { codecs: ['opus', 'pcm'], tx: 'opus' } };
      const A = await client(await login(o1.username, o1.password), 'opusA', OPUS_HELLO);   // 新版：送壓縮、收壓縮
      const B = await client(await login(o2.username, o2.password), 'legacyB');             // 舊版 0.5.1：完全不提 audio
      const C = await client(await login(o3.username, o3.password), 'opusC', { audio: { codecs: ['opus', 'pcm'] } }); // 能收壓縮、送 PCM
      const wA = A.msgs.find(m => m.t === 'welcome'), wB = B.msgs.find(m => m.t === 'welcome'), wC = C.msgs.find(m => m.t === 'welcome');
      ok('支援壓縮的連線會談好用 Opus；舊版沒提就維持 PCM', wA.audio && wA.audio.rx === 'opus' && wA.audio.tx === 'opus' && wB.audio.rx === 'pcm' && wB.audio.tx === 'pcm' && wC.audio.rx === 'opus' && wC.audio.tx === 'pcm', JSON.stringify([wA.audio, wB.audio, wC.audio]));
      for (const c of [A, B, C]) { c.send({ t: 'join', channel: OCH }); await c.wait(m => m.t === 'joined' && m.channel === OCH); }

      // 1) 新版講（Opus）→ 舊版聽到 PCM、新版收到原樣壓縮
      const src = chirp(16000), enc = OC.createEncoder(); const msgs = [];
      for (let o = 0; o < src.length; o += 1600) { const p = enc.push(src.slice(o, o + 1600)); if (p.length) msgs.push(Buffer.from(G.frame(p))); }
      enc.destroy();
      const gA = await talk(A, OCH);
      await B.wait(m => m.t === 'talk_start' && m.from === o1.id); await C.wait(m => m.t === 'talk_start' && m.from === o1.id);
      B.bin = []; C.bin = [];
      for (const m of msgs) A.ws.send(m);
      await sleep(900);
      A.send({ t: 'ptt_stop' });
      const endB = await B.wait(m => m.t === 'talk_end' && m.from === o1.id);
      const sentBytes = msgs.reduce((k, m) => k + m.length, 0), gotC = C.bin.reduce((k, b) => k + b.length - 4, 0);
      const pcmB = pcmOf(B.bin);
      ok('新版發話時伺服器確認用壓縮格式', gA.t === 'floor_granted' && gA.codec === 'opus', gA.codec);
      ok('新版講話：舊版（0.5.1）聽到的是可播放的 PCM，聲音正確', Math.abs(pcmB.length - 16000) <= 640 && corr(src, pcmB) > 0.9, `samples=${pcmB.length} corr=${corr(src, pcmB).toFixed(3)}`);
      ok('新版講話：其他新版收到原樣的壓縮資料（不重新壓縮、不加延遲）', gotC === sentBytes && C.bin.every(b => b.readUInt32BE(0) === gA.streamId), `${gotC}/${sentBytes}`);
      ok('壓縮後流量不到原本的 1/8（1 秒：PCM 32000 bytes）', sentBytes > 0 && sentBytes * 8 < 32000, sentBytes + ' bytes');
      ok('壓縮發話的長度照實計算（通話紀錄秒數正確）', endB.lastTalk && Math.abs(endB.lastTalk.durMs - 1000) <= 60, endB.lastTalk && endB.lastTalk.durMs);

      // 2) 舊版講（PCM）→ 新版收到壓縮、可解回正確聲音；講完把不滿 20ms 的尾巴也送出
      await sleep(400);
      A.bin = []; C.bin = [];
      const gB = await talk(B, OCH);
      await A.wait(m => m.t === 'talk_start' && m.from === o2.id);
      const srcB = chirp(16000 + 160); // 刻意不是 20ms 的倍數
      const pcmBuf = Buffer.from(srcB.buffer);
      for (let o = 0; o < pcmBuf.length; o += 3200) B.ws.send(pcmBuf.subarray(o, Math.min(pcmBuf.length, o + 3200)));
      await sleep(900);
      B.send({ t: 'ptt_stop' });
      await A.wait(m => m.t === 'talk_end' && m.from === o2.id); await C.wait(m => m.t === 'talk_end' && m.from === o2.id);
      const dec = OC.createDecoder(); const outA = [];
      for (const b of A.bin) for (const p of G.parseFramed(b.subarray(4))) outA.push(...dec.decode(p));
      dec.destroy();
      const gotA = A.bin.reduce((k, b) => k + b.length - 4, 0);
      ok('舊版講話：新版收到壓縮資料，解開後聲音正確', gB.codec === 'pcm' && corr(srcB, Int16Array.from(outA)) > 0.9 && gotA * 8 < pcmBuf.length, `corr=${corr(srcB, Int16Array.from(outA)).toFixed(3)} bytes=${gotA}`);
      ok('舊版講話：結尾不足 20ms 的聲音也有送到（不會吃字尾）', outA.length >= srcB.length && outA.length - srcB.length < 320, `${outA.length}/${srcB.length}`);
      ok('同一段話，兩個新版收到的壓縮資料一樣（只壓縮一次）', C.bin.length === A.bin.length && C.bin.every((b, i) => b.equals(A.bin[i])));

      // 3) 壞掉或偽造的壓縮封包會被丟掉；壓縮也有同樣的「不能比即時快太多」限制
      await sleep(400);
      const gA2 = await talk(A, OCH);
      await B.wait(m => m.t === 'talk_start' && m.from === o1.id && m.streamId === gA2.streamId);
      B.bin = []; C.bin = [];
      A.ws.send(Buffer.from([0, 9, 1, 2]));                 // 長度寫 9 但只有 2 bytes
      A.ws.send(Buffer.from([0, 0]));                       // 長度 0
      A.ws.send(Buffer.from([0, 2, 0x03, 0x00]));           // code 3 但幀數 0
      A.ws.send(Buffer.alloc(9000, 1));                     // 太大
      await sleep(400);
      const junkDropped = B.bin.length === 0 && C.bin.length === 0;
      const enc2 = OC.createEncoder(); const big = chirp(16000 * 6); const flood = [];
      for (let o = 0; o < big.length; o += 1600) { const p = enc2.push(big.slice(o, o + 1600)); if (p.length) flood.push(Buffer.from(G.frame(p))); }
      enc2.destroy();
      for (const m of flood) A.ws.send(m);
      await sleep(900);
      A.send({ t: 'ptt_stop' });
      await B.wait(m => m.t === 'talk_end' && m.streamId === gA2.streamId);
      const relayedB = pcmOf(B.bin).length / 16;
      ok('格式錯的壓縮封包會被丟掉', junkDropped);
      ok('壓縮語音一樣會被限制不能送得比即時快太多', relayedB >= 2500 && relayedB <= 4800, Math.round(relayedB) + ' ms');

      const hO = await http('GET', '/api/health');
      ok('健康檢查顯示支援 Opus、通話紀錄保留 7 天', Array.isArray(hO.body.audioCodecs) && hO.body.audioCodecs.includes('opus') && hO.body.callLogRetentionDays === 7, JSON.stringify([hO.body.audioCodecs, hO.body.callLogRetentionDays]));
      const pg = await fetch(BASE + '/'); const cspO = pg.headers.get('content-security-policy') || '';
      const wasmR = await fetch(BASE + '/vendor/opus/opusscript_native_wasm.wasm'); const wasmB = Buffer.from(await wasmR.arrayBuffer());
      ok('網頁的壓縮模組能載入（WASM 檔案與安全設定正確，且不允許 eval）', wasmR.status === 200 && (wasmR.headers.get('content-type') || '').startsWith('application/wasm') && wasmB.subarray(0, 4).toString('hex') === '0061736d' && cspO.includes("'wasm-unsafe-eval'") && !cspO.includes("'unsafe-eval'"), wasmR.headers.get('content-type'));
      A.ws.close(); B.ws.close(); C.ws.close();
    }

    // ===== 不保存錄音 =====
    const hist = await http('GET', '/api/history?conv=lobby', null, adminTok), wav = await fetch(BASE + '/audio/0123456789abcdef.wav');
    const h2 = await http('GET', '/api/health');
    let local = '（雲端：無法直接檢查磁碟）', localOk = true;
    if (DATA_DIR) {
      const files = walk(DATA_DIR).map(f => path.relative(DATA_DIR, f));
      const txt = fs.existsSync(path.join(DATA_DIR, 'db.json')) ? fs.readFileSync(path.join(DATA_DIR, 'db.json'), 'utf8') : '';
      const sep = require('path').sep;
      const allow = f => f === 'db.json' || f === 'audit.json' || f === 'chat.json' || f === 'reports.json' || f === 'call-logs.json'
        || f === 'photos' || f.startsWith('photos' + sep)
        || f === 'report-shots' || f.startsWith('report-shots' + sep);
      localOk = files.every(allow) && !/RIFF|WAVE/.test(txt);
      local = `data/ 檔案 [${files.join(', ')}]，且 db.json 沒有音訊`;
    }
    ok('講完後伺服器沒有留下音訊檔／歷史（也不存位置與警報）', hist.status === 404 && wav.status === 404 && h2.body.storesAudio === false && localOk, `history→${hist.status}、audio→${wav.status}；${local}`);
    for (const c of [...Object.values(C), ADM, anon]) try { c.ws.close(); } catch {}
  } catch (e) {
    console.error('ERROR', e); results.push(['FAIL', 'exception']);
  } finally {
    // ===== 清理測試資料 =====
    if (adminTok) {
      await http('PATCH', '/api/admin/settings', { saveCaptions: false }, adminTok);
      for (const id of created.channels) await http('DELETE', `/api/admin/channels/${id}`, null, adminTok);
      for (const id of created.users) await http('DELETE', `/api/admin/users/${id}`, null, adminTok);
      const lobbyLeft = await http('GET', '/api/messages?conv=lobby', null, adminTok);
      for (const m of (lobbyLeft.body && lobbyLeft.body.messages) || []) {
        if ((m.text || '') === '刪除前留下的話') await http('DELETE', '/api/admin/messages/' + m.id, null, adminTok);
      }
      const leftoverInv = await http('GET', '/api/admin/invites', null, adminTok);
      const chNow = await http('GET', '/api/admin/channels', null, adminTok);
      const liveCh = new Set(((chNow.body && chNow.body.channels) || []).map(c => c.id));
      for (const i of (leftoverInv.body && leftoverInv.body.invites) || []) {
        if (!liveCh.has(i.channelId)) await http('DELETE', '/api/admin/invites/' + i.id, null, adminTok);
      }
      const testIds = new Set(created.users);
      const leftoverCalls = await http('GET', '/api/admin/calls?limit=1000', null, adminTok);
      for (const c of (leftoverCalls.body && leftoverCalls.body.calls) || []) {
        const testName = (c.channelName || '').includes('測試頻道-') || (c.channelName || '').includes('重連頻道-');
        if (testIds.has(c.from) || testIds.has(c.peerId) || testName) {
          await http('DELETE', '/api/admin/calls/' + c.id, null, adminTok);
        }
      }
      for (const id of created.orgs) await http('DELETE', `/api/platform/orgs/${id}`, null, adminTok);
      const us = await http('GET', '/api/admin/users', null, adminTok), cs = await http('GET', '/api/admin/channels', null, adminTok);
      const og = await http('GET', '/api/platform/orgs', null, adminTok);
      const left = us.body.users.filter(u => u.username.startsWith('t_') && u.username.endsWith(sfx)), leftC = cs.body.channels.filter(c => c.name.endsWith(sfx));
      const leftO = (og.body.orgs || []).filter(o => (o.code || '').includes(sfx.toUpperCase()) || (o.name || '').includes(sfx));
      for (const o of leftO) await http('DELETE', `/api/platform/orgs/${o.id}`, null, adminTok);
      const og2 = await http('GET', '/api/platform/orgs', null, adminTok);
      const leftO2 = (og2.body.orgs || []).filter(o => (o.code || '').includes(sfx.toUpperCase()) || (o.name || '').includes(sfx));
      if (demoSeatRestore) await http('PATCH', '/api/platform/orgs/' + demoSeatRestore.id, { seatLimit: demoSeatRestore.seatLimit }, adminTok);
      await http('POST', '/api/logout', {}, adminTok);
      ok('清理：本次測試帳號、頻道與公司已刪除', !left.length && !leftC.length && !leftO2.length, `剩下使用者 ${us.body.users.map(u => u.username).join(',')}；頻道 ${cs.body.channels.map(c => c.name).join(',')}；公司 ${(og2.body.orgs || []).map(o => o.code).join(',')}`);
    }
    const fails = results.filter(r => r[0] === 'FAIL').length;
    console.log(`\n${results.length - fails}/${results.length} 通過`); process.exit(fails ? 1 : 0);
  }
})();
