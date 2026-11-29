'use strict';
const crypto = require('crypto');
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [alg, N, r, p, salt, hash] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const got = crypto.scryptSync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(want, got);
  } catch { return false; }
}
// 非同步版本：scrypt 在背景執行緒計算，不會卡住語音轉發（同步版每次約 50ms 會讓所有人的語音停頓）
const scryptAsync = (pw, salt, keylen, opts) => new Promise((res, rej) => crypto.scrypt(pw, salt, keylen, { ...opts, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? rej(e) : res(k)));
async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
// 帳號不存在時也算一次假的雜湊，讓回應時間一樣，避免從時間差猜出哪些帳號存在
const DUMMY_HASH = hashPassword('geelo-dummy-' + crypto.randomBytes(8).toString('hex'));
async function verifyPw(pw, stored) {
  try {
    const parts = String(stored || DUMMY_HASH).split('$');
    const [alg, N, r, p, salt, hash] = parts.length === 6 ? parts : DUMMY_HASH.split('$');
    if (alg !== 'scrypt') return false;
    const want = Buffer.from(hash, 'base64');
    const n = +N, rr = +r, pp = +p;
    if (!(n >= 1024 && n <= 1048576 && rr >= 1 && rr <= 32 && pp >= 1 && pp <= 16)) return false;
    const got = await scryptAsync(String(pw), Buffer.from(salt, 'base64'), want.length, { N: n, r: rr, p: pp });
    return !!stored && crypto.timingSafeEqual(want, got);
  } catch { return false; }
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newToken = () => crypto.randomBytes(32).toString('base64url');
function genPassword(len = 14) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let s = ''; const b = crypto.randomBytes(len); for (let i = 0; i < len; i++) s += chars[b[i] % chars.length]; return s;
}
module.exports = { hashPassword, verifyPassword, hashPw, verifyPw, sha256, newToken, genPassword };
