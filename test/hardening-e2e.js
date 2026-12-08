// 2026-12-08 安全強化項目的端對端測試（邀請期限／撤銷、頻率限制、連線上限、跨公司警報、操作紀錄、CORS/CSP 等）
// 用法：ADMIN_USERNAME=... ADMIN_PASSWORD=... GEELO_TEST_SECRET=... node test/hardening-e2e.js [baseUrl]
// 測試帳號一律 t_ 開頭，結束時刪除。
const WebSocket = require('ws');
const BASE = (process.argv.find(a => /^https?:/.test(a)) || 'http://localhost:8800').replace(/\/$/, '');
const WSURL = BASE.replace(/^http/, 'ws') + '/ws';
const ADMIN_U = process.env.ADMIN_USERNAME, ADMIN_P = process.env.ADMIN_PASSWORD;
if (!ADMIN_U || !ADMIN_P) { console.error('請設定 ADMIN_USERNAME / ADMIN_PASSWORD'); process.exit(2); }
const TEST_SECRET = process.env.GEELO_TEST_SECRET || '';
const ipHdr = (ip) => TEST_SECRET ? { 'X-Geelo-Test-Ip': ip, 'X-Geelo-Test-Secret': TEST_SECRET } : {};
const RUN_IP = `10.${90 + Math.floor(Math.random() * 100)}.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
const results = []; const ok = (name, cond, extra = '') => { results.push([cond ? 'PASS' : 'FAIL', name]); console.log(cond ? 'PASS' : 'FAIL', name, extra); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function http(method, p, body, token, extraHeaders = {}) {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...ipHdr(RUN_IP), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extraHeaders }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text(); let j = null; try { j = JSON.parse(txt); } catch {}
  return { status: r.status, body: j, text: txt, headers: r.headers };
}
const login = async (u, p, org = 'DEMO') => (await http('POST', '/api/login', { username: u, password: p, org })).body?.token;
function client(token, label, hdrs = {}) {
  return new Promise((res) => {
    const ws = new WebSocket(WSURL, { headers: hdrs }); const c = { ws, label, msgs: [], closed: null, closeReason: '' };
    c.send = (o) => ws.send(JSON.stringify(o));
    c.wait = (pred, ms = 6000) => new Promise((r, j) => { const t0 = Date.now(); (function chk() { const m = c.msgs.find(pred); if (m) return r(m); if (Date.now() - t0 > ms) return j(new Error('timeout ' + label)); setTimeout(chk, 25); })(); });
    ws.on('message', (d, isBin) => { if (!isBin) c.msgs.push(JSON.parse(d.toString())); });
    ws.on('close', (code, reason) => { c.closed = code; c.closeReason = String(reason || ''); });
    ws.on('error', () => {});
    ws.on('open', () => {
      if (!token) return res(c);
      c.send({ t: 'hello', token }); const t0 = Date.now();
      (function chk() { if (c.msgs.some(m => m.t === 'welcome' || m.t === 'auth_failed') || c.closed) return res(c); if (Date.now() - t0 > 8000) return res(c); setTimeout(chk, 25); })();
    });
    ws.on('unexpected-response', () => res(c));
  });
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64').toString('base64');

(async () => {
  const sfx = 'h' + Date.now().toString(36).slice(-4);
  const created = { users: [], channels: [], orgs: [] };
  let adminTok; const socks = [];
  try {
    // ===== 健康檢查欄位 =====
    const h = await http('GET', '/api/health');
    ok('健康檢查列出聊天保留、照片額度、操作紀錄保留天數', h.status === 200 && h.body.chatRetentionDays === 90 && h.body.chatPerConvMax === 1000 && h.body.photoOrgQuotaBytes > 0 && h.body.auditRetentionDays === 180, JSON.stringify({ c: h.body.chatRetentionDays, q: h.body.photoOrgQuotaBytes, a: h.body.auditRetentionDays }));
    // ===== CORS / CSP / Referrer =====
    const evil = await http('GET', '/api/health', null, null, { Origin: 'https://evil.example' });
    const acao = evil.headers.get('access-control-allow-origin');
    ok('CORS 不再允許任意網站（沒有 *、也不回應陌生來源）', acao !== '*' && acao !== 'https://evil.example' && /Origin/i.test(evil.headers.get('vary') || ''), 'ACAO=' + acao);
    const page = await fetch(BASE + '/');
    const csp = page.headers.get('content-security-policy') || '';
    const conn = (csp.match(/connect-src([^;]*)/) || [])[1] || '';
    ok('CSP connect-src 只允許本站（沒有萬用的 wss: / https:）', /'self'/.test(conn) && !/(^|\s)(wss:|https:|\*)(\s|$)/.test(conn), conn.trim());
    ok('Referrer-Policy 為 same-origin', page.headers.get('referrer-policy') === 'same-origin');
    const html = await page.text();
    ok('網頁允許雙指放大（沒有 user-scalable=no）', !/user-scalable\s*=\s*no|maximum-scale\s*=\s*1\b/.test(html));
    ok('網頁先載入加密的 token 保存模組', html.includes('/tokenstore.js'));
    const miss = await fetch(BASE + '/does-not-exist-' + sfx + '.js');
    const spa = await fetch(BASE + '/some-page-' + sfx);
    ok('不存在的檔案回 404（不再回首頁）、一般頁面路徑仍回首頁', miss.status === 404 && spa.status === 200);
    const sw = await (await fetch(BASE + '/sw.js')).text();
    ok('Service Worker 已換新版本並會清掉舊快取', !sw.includes("'ptt-v12'") && sw.includes('caches.delete'));

    adminTok = await login(ADMIN_U, ADMIN_P);
    ok('管理員登入', !!adminTok);
    const mk = async (key, password, extra = {}) => {
      const r = await http('POST', '/api/admin/users', { username: `t_${key}_${sfx}`, displayName: key, password, ...extra }, adminTok);
      if (r.status !== 201) throw new Error('create user failed ' + r.status);
      created.users.push(r.body.user.id); return { ...r.body.user, password };
    };
    const sup = await mk('hsup', 'Hsup-pass-123'), mem = await mk('hmem', 'Hmem-pass-123'), del = await mk('hdel', 'Hdel-pass-123');
    const chR = await http('POST', '/api/admin/channels', { name: `強化測試-${sfx}`, open: false }, adminTok);
    const CH = chR.body.channel.id; created.channels.push(CH);
    for (const [u, role] of [[sup, 'supervisor'], [mem, 'member'], [del, 'supervisor']]) await http('PUT', `/api/admin/channels/${CH}/members/${u.id}`, { role }, adminTok);
    const tSup = await login(sup.username, sup.password), tMem = await login(mem.username, mem.password), tDel = await login(del.username, del.password);

    // ===== 邀請：預設期限與次數、上限、#code 連結、POST 查詢 =====
    const t0 = Date.now();
    const i1 = await http('POST', '/api/invites', { channelId: CH, kind: 'join' }, tSup);
    const inv1 = i1.body && i1.body.invite;
    ok('沒填期限與次數的邀請：預設 7 天、10 次', i1.status === 201 && inv1.maxUses === 10 && Math.abs(inv1.expiresAt - (t0 + 7 * 864e5)) < 120e3, inv1 && JSON.stringify({ m: inv1.maxUses, e: inv1.expiresAt - t0 }));
    const i2 = await http('POST', '/api/invites', { channelId: CH, kind: 'join', expiresInHours: 99999, maxUses: 999999 }, tSup);
    ok('邀請期限最多 30 天、次數最多 1000', i2.status === 201 && i2.body.invite.maxUses === 1000 && i2.body.invite.expiresAt - t0 <= 720 * 3600e3 + 120e3);
    const i3 = await http('POST', '/api/admin/invites', { channelId: CH, kind: 'join' }, adminTok);
    ok('後台產生的邀請也有預設期限與次數', i3.status === 201 && i3.body.invite.maxUses === 10 && i3.body.invite.expiresAt > t0);
    ok('邀請連結把邀請碼放在 # 後面', /\/join#code=[A-Za-z0-9_-]+$/.test(inv1.url), inv1.url);
    const lk = await http('POST', '/api/invites/lookup', { code: inv1.code });
    ok('用 POST（不放網址）查詢邀請', lk.status === 200 && lk.body.invite && lk.body.invite.channelName);
    const qr = await fetch(BASE + '/api/invites/qr', { method: 'POST', headers: { 'Content-Type': 'application/json', ...ipHdr(RUN_IP) }, body: JSON.stringify({ code: inv1.code }) });
    const qrTxt = await qr.text();
    ok('用 POST 取得 QR 圖（SVG、禁止執行程式）', qr.status === 200 && /svg/.test(qr.headers.get('content-type') || '') && qrTxt.includes('<svg') && /nosniff/.test(qr.headers.get('x-content-type-options') || ''));
    const old = await http('GET', '/api/invites/' + inv1.code);
    ok('舊版 App 用的網址查詢方式仍可用（相容 0.5.x）', old.status === 200);
    ok('查不到的邀請碼回 404', (await http('POST', '/api/invites/lookup', { code: 'ZZZZZZZZZZZZ' })).status === 404);
    const acc = await http('POST', '/api/invites/accept', { code: inv1.code }, tMem);
    ok('用 POST（邀請碼放內文）加入頻道', acc.status === 200 || acc.status === 201, String(acc.status));
    const rv = await http('POST', '/api/invites/revoke', { code: i2.body.invite.code }, tSup);
    const rvL = await http('POST', '/api/invites/lookup', { code: i2.body.invite.code });
    ok('用 POST 撤銷邀請後就查不到', rv.status === 200 && rvL.status !== 200, rv.status + '/' + rvL.status);

    // ===== 刪除帳號後，他建立的邀請自動失效 =====
    const di = await http('POST', '/api/invites', { channelId: CH, kind: 'register' }, tDel);
    const dCode = di.body && di.body.invite && di.body.invite.code;
    const before = await http('POST', '/api/invites/lookup', { code: dCode });
    const dd = await http('POST', '/api/me/delete', { password: del.password }, tDel);
    const after = await http('POST', '/api/invites/lookup', { code: dCode });
    const reg = await http('POST', '/api/invites/register', { code: dCode, username: `t_reg_${sfx}`, password: 'Reg-pass-123', displayName: 'x' });
    if (reg.body && reg.body.user) created.users.push(reg.body.user.id);
    ok('刪除帳號後，他建立的邀請不能再用', before.status === 200 && dd.status === 200 && after.status !== 200 && reg.status !== 201, `${before.status}/${dd.status}/${after.status}/${reg.status}`);

    // ===== 頻率限制：文字訊息、照片 =====
    // 同時送出（雲端每個請求要幾百毫秒，一則一則送會剛好跟上補充速度）
    const codes = (await Promise.all(Array.from({ length: 14 }, (_, i) => http('POST', '/api/messages', { conv: CH, text: '限速測試 ' + i }, tMem)))).map(r => r.status);
    ok('文字訊息傳太快會被擋（429）', codes.filter(c => c === 201).length >= 8 && codes.includes(429), codes.join(','));
    const pc = (await Promise.all(Array.from({ length: 7 }, () => http('POST', '/api/photos', { conv: CH, data: PNG }, tSup)))).map(r => r.status);
    ok('照片傳太快會被擋（429）', pc.filter(c => c === 201).length >= 4 && pc.includes(429), pc.join(','));
    // ===== 聊天紀錄：沒有 since 時拿「最新」幾則 =====
    const lst = await http('GET', `/api/messages?conv=${encodeURIComponent(CH)}&limit=3`, null, tSup);
    const texts = ((lst.body && lst.body.messages) || []).filter(m => m.kind !== 'photo').map(m => m.text);
    const lastOk = codes.lastIndexOf(201) >= 0 ? codes.lastIndexOf(201) : codes.lastIndexOf(200);
    ok('打開對話時載入的是最新的訊息（不是最舊的）', lst.status === 200 && lst.body.messages.length === 3 && lst.body.messages.every(m => !('orgId' in m)) && lst.body.messages.every(m => m.kind === 'photo'), JSON.stringify(texts));

    // ===== 每個帳號同時最多 5 條連線 =====
    const many = [];
    for (let i = 0; i < 7; i++) { const c = await client(tMem, 'm' + i); many.push(c); socks.push(c); }
    // 經過雲端代理（Render／Cloudflare）時，伺服器切斷後用戶端那一側可能看不到關閉，所以看「收到 too_many_connections 提示」
    const kicked = (c) => c.closed === 4009 || c.msgs.some(m => m.code === 'too_many_connections');
    for (let t = 0; t < 50 && many.filter(kicked).length < 2; t++) await sleep(100);
    console.log('  連線狀態', many.map(c => c.closed === null ? 'open' : c.closed).join(','), many.map(c => c.msgs.some(m => m.t === 'welcome') ? 'W' : '-').join(''));
    const closed = many.filter(kicked).length, alive = many.length - closed;
    ok('同一帳號超過 5 條連線時，關掉最舊的', closed === 2 && alive === 5 && kicked(many[0]) && kicked(many[1]), `closed=${closed} alive=${alive}`);
    for (const c of many) try { c.ws.close(); } catch {}
    // ===== 還沒登入的空連線：同一位址最多 20 條 =====
    if (TEST_SECRET) {
      const pre = [];
      // 同時開（一條一條開的話，雲端延遲讓最早的連線先因 10 秒沒登入被關掉）
      pre.push(...await Promise.all(Array.from({ length: 23 }, (_, i) => client(null, 'pre' + i, ipHdr(RUN_IP.replace(/\.\d+$/, '.250'))))));
      socks.push(...pre);
      await sleep(800);
      // 被拒絕的連線：伺服器已關閉，送 hello 也不會有回應（經過雲端代理時用戶端不一定看得到關閉）
      for (const c of pre) { try { c.send({ t: 'hello', token: tMem }); } catch {} }
      await sleep(3000);
      const rej = pre.filter(c => c.closed !== null || !c.msgs.some(m => m.t === 'welcome')).length;
      const welcomed = pre.length - rej;
      console.log('  空連線', pre.map(c => c.closed !== null ? c.closed : (c.msgs.some(m => m.t === 'welcome') ? 'W' : 'x')).join(','));
      ok('同一位址太多還沒登入的空連線會被拒絕（最多 20 條）', rej >= 3 && welcomed <= 20, 'rejected=' + rej);
      for (const c of pre) try { c.ws.close(); } catch {}
      await sleep(300);
    }

    // ===== 跨公司不能解除警報 =====
    const orgCode = ('T' + sfx).toUpperCase();
    const orgC = await http('POST', '/api/platform/orgs', { code: orgCode, name: `強化測試公司-${sfx}`, plan: 'standard', seatLimit: 3, adminUsername: `t_hoa_${sfx}`, adminDisplayName: '別家管理員', adminPassword: 'Hoa-pass-123' }, adminTok);
    if (orgC.body && orgC.body.org) created.orgs.push(orgC.body.org.id);
    const oaTok = await login(`t_hoa_${sfx}`, 'Hoa-pass-123', orgCode);
    const cSup = await client(tSup, 'sup'); socks.push(cSup);
    const cOa = await client(oaTok, 'otherOrgAdmin'); socks.push(cOa);
    cSup.send({ t: 'join', channel: CH }); await sleep(300);
    cSup.send({ t: 'alert_start', lat: 25.0, lng: 121.5, acc: 10 });
    const al = await cSup.wait(m => m.t === 'alert');
    cOa.send({ t: 'alert_resolve', id: al.alert.id });
    const denied = await cOa.wait(m => m.t === 'error', 4000).catch(() => null);
    const still = await http('GET', '/api/alerts', null, adminTok);
    ok('別家公司的管理員不能解除這家公司的警報', !!denied && (still.body.alerts || []).some(a => a.id === al.alert.id));
    cSup.send({ t: 'alert_resolve', id: al.alert.id }); await sleep(400);

    // ===== 操作紀錄 =====
    const au = await http('GET', '/api/admin/audit?limit=200', null, adminTok);
    const rows = (au.body && au.body.audit) || [];
    ok('後台有操作紀錄（建立帳號、頻道、邀請）', au.status === 200 && rows.some(r => r.action === 'admin.users.create') && rows.some(r => r.action === 'invite.create'), rows.slice(0, 5).map(r => r.action).join(','));
    ok('操作紀錄不含密碼', !JSON.stringify(rows).includes('pass-123'));
    const pa = await http('GET', '/api/platform/audit?limit=50', null, adminTok);
    ok('平台管理員可以看全部公司的操作紀錄', pa.status === 200 && Array.isArray(pa.body.audit) && pa.body.audit.some(r => r.action === 'platform.org.create'));
    ok('公司管理員不能看平台操作紀錄', (await http('GET', '/api/platform/audit', null, oaTok)).status === 403);
    const oa = await http('GET', '/api/admin/audit', null, oaTok);
    ok('公司管理員只看得到自己公司的紀錄', oa.status === 200 && (oa.body.audit || []).every(r => r.orgId === orgC.body.org.id));
  } catch (e) {
    console.error('ERROR', e); results.push(['FAIL', 'exception']);
  } finally {
    for (const c of socks) try { c.ws.close(); } catch {}
    if (adminTok) {
      for (const id of created.channels) await http('DELETE', `/api/admin/channels/${id}`, null, adminTok);
      for (const id of created.users) await http('DELETE', `/api/admin/users/${id}`, null, adminTok);
      for (const id of created.orgs) await http('DELETE', `/api/platform/orgs/${id}`, null, adminTok);
      const inv = await http('GET', '/api/admin/invites', null, adminTok);
      const chNow = await http('GET', '/api/admin/channels', null, adminTok);
      const live = new Set(((chNow.body && chNow.body.channels) || []).map(c => c.id));
      for (const i of (inv.body && inv.body.invites) || []) if (!live.has(i.channelId)) await http('DELETE', '/api/admin/invites/' + i.id, null, adminTok);
      const us = await http('GET', '/api/admin/users', null, adminTok);
      const og = await http('GET', '/api/platform/orgs', null, adminTok);
      const left = (us.body.users || []).filter(u => u.username.endsWith('_' + sfx));
      const leftO = (og.body.orgs || []).filter(o => (o.code || '').includes(sfx.toUpperCase()));
      await http('POST', '/api/logout', {}, adminTok);
      ok('清理：本次測試資料已刪除', !left.length && !leftO.length, left.map(u => u.username).join(','));
    }
    const fails = results.filter(r => r[0] === 'FAIL').length;
    console.log(`\n${results.length - fails}/${results.length} 通過`); process.exit(fails ? 1 : 0);
  }
})();
