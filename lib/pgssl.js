'use strict';
// Postgres 連線的 SSL 設定。
// Neon（以及其他有正式憑證的主機）：加密而且驗證憑證（防中間人）。Neon 使用 Let's Encrypt 憑證，Node 內建的根憑證即可驗證。
// 舊的 Render 免費資料庫只在一次性搬家時當來源，維持只加密不驗證。
// 緊急退路：環境變數 PGSSL_VERIFY=0 可暫時關閉驗證（不建議）。
function sslFor(url, env = process.env) {
  const u = String(url || '');
  const need = /sslmode=(require|verify-ca|verify-full)/.test(u) || /\.render\.com|neon\.tech/.test(u) || env.PGSSL === '1';
  if (!need) return undefined;
  if (env.PGSSL_VERIFY === '0') return { rejectUnauthorized: false };
  if (/\.render\.com/.test(u) || /@dpg-[a-z0-9]+-a[/:]/.test(u)) return { rejectUnauthorized: false };
  return { rejectUnauthorized: true };
}
module.exports = { sslFor };
