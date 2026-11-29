'use strict';
// 取得「真正的」來源位址，給次數限制（登入、註冊、回報、刷臉登入）使用。
//
// X-Forwarded-For 最左邊的值是用戶端自己可以亂填的，不能拿來當位址。
// 每一層代理只會在「最右邊」加上它看到的連線位址，所以要從右邊往回數：
// 跳過我們信任的代理層數，剩下最右邊那一個才是真正連進來的人。
//
// Render 實測（2026-11-30）：
//   X-Forwarded-For: <用戶端亂填的…>, <真實用戶端>, <Cloudflare 節點 172.71.x.x>, <Render 負載平衡 10.x.x.x>
//   socket 位址是 ::1（容器內的代理）
//   → 信任 2 層（Cloudflare + Render），取右邊數來第 3 個。
// 本機開發（沒有代理）：信任 0 層，直接用 socket 位址，X-Forwarded-For 完全忽略。
//
// 測試用：設定 TEST_IP_SECRET（至少 32 字）時，帶對密語標頭的請求可以指定位址，
// 讓自動測試在同一台電腦上模擬不同來源。沒設定就完全關閉；密語不會記錄或回傳。
const crypto = require('crypto');

const IP_RE = /^[0-9a-fA-F:.]{2,45}$/;

function trustedHops(env = process.env) {
  if (env.TRUSTED_PROXY_HOPS !== undefined && env.TRUSTED_PROXY_HOPS !== '') {
    const n = Math.floor(+env.TRUSTED_PROXY_HOPS);
    return Number.isFinite(n) && n >= 0 && n <= 10 ? n : 0;
  }
  return env.RENDER ? 2 : 0;   // Render 會自動設定 RENDER=true
}

function normalize(ip) {
  ip = String(ip || '').trim();
  if (ip.startsWith('::ffff:') && ip.includes('.')) ip = ip.slice(7);
  return IP_RE.test(ip) ? ip : '';
}

function secretMatches(given, secret) {
  if (!secret || secret.length < 32 || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

function makeClientIp({ env = process.env } = {}) {
  const hops = trustedHops(env);
  const secret = env.TEST_IP_SECRET || '';
  return function clientIp(req) {
    const h = req.headers || {};
    if (secret && h['x-geelo-test-ip'] && secretMatches(String(h['x-geelo-test-secret'] || ''), secret)) {
      const t = normalize(h['x-geelo-test-ip']); if (t) return t;
    }
    const sock = normalize(req.socket && req.socket.remoteAddress) || 'unknown';
    if (hops === 0) return sock;
    const chain = String(h['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    // 鏈太短代表沒經過預期的代理（不該發生）；不信任標頭，退回 socket 位址
    if (chain.length < hops + 1) return sock;
    return normalize(chain[chain.length - 1 - hops]) || sock;
  };
}

module.exports = { makeClientIp, trustedHops, normalize, secretMatches };
