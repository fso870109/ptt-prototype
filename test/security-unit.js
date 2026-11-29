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
  console.log(`\n${pass}/${pass + fail} 通過`); process.exit(fail ? 1 : 0);
})();
