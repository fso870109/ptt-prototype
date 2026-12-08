// 文字保留／每對話上限、各公司照片額度的單元測試。
// 用法：node test/media-unit.js                （JSON 模式，用暫存資料夾）
//       DATABASE_URL=postgres://... node test/media-unit.js   （Postgres 模式；請用測試用資料庫）
process.env.PHOTO_ORG_QUOTA_MB = '1';
const os = require('os'), fs = require('fs'), path = require('path');
const { Store } = require('../lib/store');
const media = require('../lib/media');
const results = []; const ok = (n, c, x = '') => { results.push(c); console.log(c ? 'PASS' : 'FAIL', n, x); };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geelo-media-'));
  const store = new Store({ databaseUrl: process.env.DATABASE_URL, dataDir: dir });
  await store.init();
  const m = new media.Media(store); await m.init();
  const tag = 'mu' + Date.now().toString(36);
  const now = Date.now();
  ok('每家公司照片額度讀環境變數', media.PHOTO_ORG_QUOTA_BYTES === 1024 * 1024);
  // 1005 則文字＋3 則 100 天前的
  for (let i = 0; i < 1005; i++) await m.addMessage({ id: `${tag}a${i}`, conv: tag + '-A', from: 'u1', fromName: 'x', kind: 'text', text: 't' + i, ts: now - 1005 + i });
  for (let i = 0; i < 3; i++) await m.addMessage({ id: `${tag}b${i}`, conv: tag + '-B', from: 'u1', fromName: 'x', kind: 'text', text: 'old' + i, ts: now - 100 * 864e5 });
  const newest = await m.listMessages(tag + '-A', { limit: 3 });
  ok('沒有 since 時回傳最新 3 則（時間正序）', newest.map(x => x.text).join(',') === 't1002,t1003,t1004', newest.map(x => x.text).join(','));
  const after = await m.listMessages(tag + '-A', { since: now - 1005 + 1, limit: 2 });
  ok('有 since 時往後補抓', after.map(x => x.text).join(',') === 't2,t3');
  // 照片：公司 A 4 張 300KB，公司 B 1 張
  const buf = Buffer.alloc(300 * 1024, 1);
  for (let i = 0; i < 4; i++) { const id = (tag + 'pa' + i).padEnd(16, '0').slice(0, 16); await m.addPhoto({ id, conv: tag + '-A', mime: 'image/png', buf, ts: now + i, orgId: 'oA' + tag }); await m.addMessage({ id: tag + 'ma' + i, conv: tag + '-A', from: 'u1', fromName: 'x', kind: 'photo', photoId: id, mime: 'image/png', ts: now + i, orgId: 'oA' + tag }); }
  { const id = (tag + 'pb0').padEnd(16, '0').slice(0, 16); await m.addPhoto({ id, conv: tag + '-B', mime: 'image/png', buf, ts: now - 5, orgId: 'oB' + tag }); await m.addMessage({ id: tag + 'mb0', conv: tag + '-B', from: 'u1', fromName: 'x', kind: 'photo', photoId: id, mime: 'image/png', ts: now - 5, orgId: 'oB' + tag }); }
  const u0 = await m.photoUsage();
  ok('照片用量依公司分開計算', u0.byOrg['oA' + tag] === 4 * buf.length && u0.byOrg['oB' + tag] === buf.length);
  const n = await m.evictOrgPhotos('oA' + tag, buf.length);
  const u1 = await m.photoUsage();
  ok('公司 A 超過額度：只刪 A 最舊、剛好夠用的張數', n === 2 && u1.byOrg['oA' + tag] === 2 * buf.length, 'removed=' + n);
  ok('不會刪到別家公司的照片', u1.byOrg['oB' + tag] === buf.length);
  const r = await m.cleanup({});
  const A = await m.listMessages(tag + '-A', { limit: 200 });
  ok('清理：超過 90 天的文字刪除', r.textExpired >= 3 && (await m.listMessages(tag + '-B', { limit: 200 })).every(x => x.kind === 'photo'), JSON.stringify(r));
  ok('清理：每個對話最多保留最新 1000 則文字', r.textCapped >= 5 && !A.some(x => x.text === 't4') , 'capped=' + r.textCapped);
  // 收尾
  await m.deleteConvs([tag + '-A', tag + '-B']).catch(() => {});
  if (store.pool) await store.pool.end().catch(() => {});
  console.log(`\n${results.filter(Boolean).length}/${results.length} 通過`); process.exit(results.every(Boolean) ? 0 : 1);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
