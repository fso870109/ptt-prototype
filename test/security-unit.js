// 單元測試：密碼雜湊（非同步、不卡住語音）、CSV 公式注入防護
'use strict';
const A = require('../lib/auth');
const { CallLog } = require('../lib/calllog');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(cond ? 'PASS' : 'FAIL', name, extra); };
(async () => {
  const h = await A.hashPw('correct horse');
  ok('非同步雜湊格式與同步版相容', h.startsWith('scrypt$16384$8$1$') && A.verifyPassword('correct horse', h));
  ok('非同步驗證：正確密碼通過', await A.verifyPw('correct horse', h));
  ok('非同步驗證：錯誤密碼失敗', !(await A.verifyPw('wrong', h)));
  ok('帳號不存在（沒有雜湊）時驗證失敗且不出錯', !(await A.verifyPw('x', null)) && !(await A.verifyPw('x', undefined)));
  ok('舊的同步雜湊也能用非同步驗證', await A.verifyPw('abc12345', A.hashPassword('abc12345')));
  ok('不合理的 scrypt 參數直接拒絕（防止耗盡記憶體）', !(await A.verifyPw('x', 'scrypt$1073741824$8$1$AAAA$AAAA')));
  // 雜湊進行時事件迴圈不會被卡住
  let ticks = 0; const iv = setInterval(() => ticks++, 5);
  await Promise.all([A.hashPw('a'), A.hashPw('b'), A.hashPw('c'), A.hashPw('d')]);
  clearInterval(iv);
  ok('雜湊在背景執行緒進行，計時器照常跑', ticks >= 3, 'ticks=' + ticks);
  const csv = new CallLog({ kind: 'json' }).toCsv([{ id: 'k1', kind: 'channel', channelName: '=HYPERLINK("http://evil")', peerName: '+1', fromName: '@SUM(A1)', startedAt: 0, durMs: 1000, preempted: false }]);
  ok('CSV 匯出會擋公式注入', csv.includes(`"'=HYPERLINK(""http://evil"")"`) && csv.includes(`"'+1"`) && csv.includes(`"'@SUM(A1)"`));
  // 通話紀錄只留 7 天：舊資料一清理就刪掉，查詢也看不到
  {
    const { CALLLOG_RETENTION_MS } = require('../lib/calllog');
    const os = require('os'), path = require('path'), fs = require('fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-'));
    const cl = new CallLog({ kind: 'json', dataDir: dir });
    await cl.init();
    const day = 864e5, t = Date.now();
    for (const [id, age] of [['old', 8 * day], ['edge', 7 * day + 60e3], ['new', 6 * day], ['now', 0]]) cl.rows.push({ id, orgId: 'o', conv: 'c', kind: 'channel', from: 'u', ts: t - age, startedAt: t - age, durMs: 1000 });
    const seen = (await cl.list({ orgId: 'o', limit: 100 })).map(r => r.id).sort().join(',');
    const r = await cl.cleanup();
    ok('通話紀錄保留期是 7 天', CALLLOG_RETENTION_MS === 7 * day);
    ok('超過 7 天的通話紀錄查不到', seen === 'new,now', seen);
    ok('自動清理會刪掉超過 7 天的通話紀錄（含既有資料）', r.removed === 2 && cl.rows.map(x => x.id).sort().join(',') === 'new,now', JSON.stringify(r));
  }
  // 營業時間保持清醒：時段判斷與每月時數
  {
    const K = require('../lib/keepalive');
    const tp = (h, m = 0) => Date.UTC(2026, 10, 30, h - 8, m); // 台灣時間 h:m
    const w = K.parseHours('4-20');
    ok('保持清醒：台灣 04:00 起、19:59 仍在、20:00 停', !K.inWindow(tp(3, 59), w) && K.inWindow(tp(4, 0), w) && K.inWindow(tp(19, 59), w) && !K.inWindow(tp(20, 0), w) && !K.inWindow(tp(23, 0), w));
    const night = K.parseHours('22-6');
    ok('保持清醒：可設定跨午夜時段', K.inWindow(tp(23), night) && K.inWindow(tp(5), night) && !K.inWindow(tp(12), night));
    const c = K.config({ PUBLIC_URL: 'https://x.example/' });
    ok('保持清醒：預設每天 16 小時、每月最多 496 小時（低於免費 750 小時）', c.enabled && c.hoursPerDay === 16 && c.maxHoursPerMonth === 496 && c.interval === 10 && c.url === 'https://x.example');
    ok('保持清醒：沒有網址或設為 off 就不啟動；間隔不會超過 14 分鐘', !K.config({}).enabled && !K.config({ PUBLIC_URL: 'https://x', KEEPALIVE: 'off' }).enabled && K.config({ PUBLIC_URL: 'https://x', KEEPALIVE_INTERVAL_MIN: '60' }).interval === 14);
  }
  // 語音壓縮：封包解析與長度計算（RFC 6716）
  {
    const G = require('../public/opus-codec');
    ok('Opus 長度：20ms SILK 一格 = 320 取樣', G.packetSamples(Uint8Array.from([(9 << 3) | 0, 1])) === 320);
    ok('Opus 長度：2.5ms CELT 兩格 = 80 取樣；code 3 讀幀數', G.packetSamples(Uint8Array.from([(16 << 3) | 1, 1])) === 80 && G.packetSamples(Uint8Array.from([(11 << 3) | 3, 2, 0])) === 1920);
    ok('Opus 長度：超過 120ms 或幀數 0 視為壞封包', G.packetSamples(Uint8Array.from([(11 << 3) | 3, 3])) === 0 && G.packetSamples(Uint8Array.from([(16 << 3) | 3, 0])) === 0 && G.packetSamples(new Uint8Array(0)) === 0);
    const fr = G.frame([Uint8Array.from([1, 2, 3]), Uint8Array.from([4])]);
    const back = G.parseFramed(fr);
    ok('Opus 分格：打包再拆開一致；截斷的資料拒絕', back.length === 2 && back[0].join() === '1,2,3' && back[1].join() === '4' && G.parseFramed(fr.subarray(0, fr.length - 1)) === null && G.parseFramed(Uint8Array.from([0, 0])) === null);
    const OC = await G.init(require('opusscript/build/opusscript_native_wasm.js')());
    const e = OC.createEncoder(), d = OC.createDecoder();
    const x = new Int16Array(16000); for (let i = 0; i < x.length; i++) x[i] = Math.round(9000 * Math.sin(2 * Math.PI * (200 * i / 16000 + 1500 * (i / 16000) ** 2 / 2)));
    const pk = []; for (let o = 0; o < x.length; o += 1000) pk.push(...e.push(x.slice(o, o + 1000))); pk.push(...e.flush());
    const y = []; let bytes = 0; for (const p of pk) { bytes += p.length; y.push(...d.decode(p)); }
    let best = 0; for (let dd = 0; dd < 300; dd++) { let a = 0, b = 0, cc = 0; for (let i = 1000; i < 15000; i++) { a += x[i] * y[i + dd]; b += x[i] ** 2; cc += y[i + dd] ** 2; } best = Math.max(best, a / Math.sqrt(b * cc)); }
    ok('Opus 壓縮再解開：聲音相關度 > 0.95、1 秒約 2KB（PCM 32KB）', best > 0.95 && bytes < 3000 && pk.length === 50, `corr=${best.toFixed(3)} bytes=${bytes} pk=${pk.length}`);
    // 反覆建立／釋放不會漏記憶體或互相干擾
    for (let i = 0; i < 300; i++) { const e2 = OC.createEncoder(), d2 = OC.createDecoder(); d2.decode(e2.encodeFrame(x.slice(0, 320))); e2.destroy(); d2.destroy(); }
    const y2 = d.decode(e.encodeFrame(x.slice(320, 640)));
    ok('Opus：反覆建立／釋放 300 次後仍正常', y2.length === 320);
    // 網頁用的版本（改掉 new Function 以符合 CSP）跟原版結果一模一樣
    const W = await G.init(require('../public/vendor/opus/opusscript_native_wasm.js')());
    const e3 = OC.createEncoder(), e4 = W.createEncoder(), d4 = W.createDecoder();
    let same = true; for (let o = 0; o < 3200; o += 320) { const p3 = e3.encodeFrame(x.slice(o, o + 320)), p4 = e4.encodeFrame(x.slice(o, o + 320)); if (p3.join() !== p4.join()) same = false; d4.decode(p4); }
    const glue = require('fs').readFileSync(require('path').join(__dirname, '../public/vendor/opus/opusscript_native_wasm.js'), 'utf8');
    ok('網頁版 Opus（符合 CSP 的修改版）壓縮結果與原版完全相同', same && !glue.includes('qb(m).apply'));
    e3.destroy(); e4.destroy(); d4.destroy();
    e.destroy(); d.destroy();
  }
  {
    // 來源位址：用戶端亂填的 X-Forwarded-For 不能改變伺服器看到的位址
    const CI = require('../lib/client-ip');
    const R = (xff, sock = '::1', extra = {}) => ({ headers: { ...(xff !== null ? { 'x-forwarded-for': xff } : {}), ...extra }, socket: { remoteAddress: sock } });
    const render = CI.makeClientIp({ env: { RENDER: 'true' } });
    const real = '203.0.113.7', cf = '172.71.1.2', lb = '10.24.3.4';
    ok('Render：沒亂填時取到真實位址', render(R(`${real}, ${cf}, ${lb}`)) === real);
    ok('Render：亂填 X-Forwarded-For 也一樣是真實位址', render(R(`1.2.3.4,${real}, ${cf}, ${lb}`)) === real && render(R(`9.9.9.9, 8.8.8.8, ${real}, ${cf}, ${lb}`)) === real);
    ok('Render：標頭層數不夠（沒經過代理）時不信任標頭', render(R('1.2.3.4', '198.51.100.9')) === '198.51.100.9');
    const local = CI.makeClientIp({ env: {} });
    ok('本機（沒有代理）：完全忽略 X-Forwarded-For', local(R('1.2.3.4', '::ffff:127.0.0.1')) === '127.0.0.1' && CI.trustedHops({}) === 0 && CI.trustedHops({ RENDER: 'true' }) === 2 && CI.trustedHops({ RENDER: 'true', TRUSTED_PROXY_HOPS: '1' }) === 1);
    const sec = 'x'.repeat(40);
    const withSecret = CI.makeClientIp({ env: { RENDER: 'true', TEST_IP_SECRET: sec } });
    const base = `${real}, ${cf}, ${lb}`;
    ok('測試密語正確才可以指定位址', withSecret(R(base, '::1', { 'x-geelo-test-ip': '10.9.1.2', 'x-geelo-test-secret': sec })) === '10.9.1.2');
    ok('測試密語錯誤或沒帶時不能指定位址', withSecret(R(base, '::1', { 'x-geelo-test-ip': '10.9.1.2', 'x-geelo-test-secret': 'wrong' })) === real && withSecret(R(base, '::1', { 'x-geelo-test-ip': '10.9.1.2' })) === real);
    ok('沒設定測試密語（或太短）時完全關閉', render(R(base, '::1', { 'x-geelo-test-ip': '10.9.1.2', 'x-geelo-test-secret': '' })) === real && CI.makeClientIp({ env: { RENDER: 'true', TEST_IP_SECRET: 'short' } })(R(base, '::1', { 'x-geelo-test-ip': '10.9.1.2', 'x-geelo-test-secret': 'short' })) === real);
    ok('指定的測試位址格式不對時不採用', withSecret(R(base, '::1', { 'x-geelo-test-ip': '<script>', 'x-geelo-test-secret': sec })) === real);
  }
  {
    // 資料庫 SSL：Neon 要驗證憑證；本機不用 SSL；舊 Render 庫只加密
    const { sslFor } = require('../lib/pgssl');
    const neon = 'postgresql://u:p@ep-x-pooler.c-5.ap-southeast-1.aws.neon.tech/db?sslmode=require';
    ok('Neon 連線：加密並驗證憑證', JSON.stringify(sslFor(neon, {})) === '{"rejectUnauthorized":true}');
    ok('本機資料庫：不用 SSL', sslFor('postgres://u@127.0.0.1:5432/db', {}) === undefined);
    ok('舊 Render 資料庫：只加密不驗證（只在搬家時用）', sslFor('postgres://u:p@dpg-abc123-a.singapore-postgres.render.com/db', {}).rejectUnauthorized === false);
    ok('PGSSL_VERIFY=0 緊急關閉驗證', sslFor(neon, { PGSSL_VERIFY: '0' }).rejectUnauthorized === false);
  }
  {
    // 操作紀錄：不記密碼、動作名稱正確
    const { describe, pickDetail } = require('../lib/audit');
    const d = pickDetail({ username: 'a', password: 'secret-pw-1', newPassword: 'x', role: 'member', token: 'tkn' });
    ok('操作紀錄的細節不含密碼或 token', !JSON.stringify(d).includes('secret-pw-1') && !JSON.stringify(d).includes('tkn') && d.username === 'a');
    ok('操作紀錄的動作名稱', describe('POST', '/api/admin/users').action === 'admin.users.create' && describe('GET', '/api/admin/users') === null && describe('POST', '/api/invites').action === 'invite.create');
  }
  console.log(`\n${pass}/${pass + fail} 通過`); process.exit(fail ? 1 : 0);
})();
