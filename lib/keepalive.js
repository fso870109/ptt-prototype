'use strict';
/**
 * 營業時間保持清醒（Render 免費方案閒置 15 分鐘會睡著，下一個人要等約 1 分鐘才叫得醒）。
 *
 * 為什麼不是 24 小時：Render 免費方案整個工作區每月只有 750 小時，
 * 這個工作區還有其他免費服務（例如 auction-bid-sync）。Geelo 一直醒著要 720–744 小時，
 * 加上其他服務就會超過 750，超過時「所有」免費服務會被暫停到下個月。
 * 所以只在台灣時間 04:00–20:00（每天 16 小時，31 天最多 496 小時）保持清醒，
 * 留約 254 小時給其他服務與晚上臨時使用。
 *
 * 設定（環境變數）：
 *   KEEPALIVE=off              關閉
 *   KEEPALIVE_HOURS=4-20       台灣時間幾點到幾點（正式站目前設 1-6，每月最多 155 小時）（含開始、不含結束；可跨午夜如 22-6）
 *   KEEPALIVE_INTERVAL_MIN=10  每幾分鐘戳自己一次（要小於 15）
 * 需要 PUBLIC_URL（自己對外的網址），從外面繞一圈進來才算「有人來」。
 */
const TZ_OFFSET_H = 8; // Asia/Taipei，無夏令時間

function parseHours(str) {
  const m = /^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/.exec(str || '');
  if (!m) return { start: 4, end: 20 };
  const start = Math.min(23, +m[1]), end = Math.min(24, +m[2]);
  return { start, end };
}
function taipeiHour(ms) { return new Date(ms + TZ_OFFSET_H * 3600e3).getUTCHours(); }
function inWindow(ms, win) {
  const h = taipeiHour(ms);
  if (win.start === win.end) return false;
  return win.start < win.end ? (h >= win.start && h < win.end) : (h >= win.start || h < win.end);
}
function hoursPerDay(win) { return win.start === win.end ? 0 : (win.end - win.start + 24) % 24 || 24; }

function config(env = process.env) {
  const win = parseHours(env.KEEPALIVE_HOURS);
  const interval = Math.max(1, Math.min(14, +env.KEEPALIVE_INTERVAL_MIN || 10));
  const url = (env.PUBLIC_URL || '').replace(/\/$/, '');
  const enabled = env.KEEPALIVE !== 'off' && !!url;
  return { enabled, win, interval, url, hoursPerDay: hoursPerDay(win), maxHoursPerMonth: hoursPerDay(win) * 31 };
}

function start(env = process.env, log = console) {
  const c = config(env);
  if (!c.enabled) return c;
  const tick = async () => {
    if (!inWindow(Date.now(), c.win)) return;
    try {
      const r = await fetch(c.url + '/api/health?keepalive=1', { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'geelo-keepalive' } });
      if (!r.ok) log.warn('[keepalive] status', r.status);
    } catch (e) { log.warn('[keepalive]', e.message); }
  };
  setInterval(tick, c.interval * 60e3).unref();
  log.log(`[keepalive] Taipei ${c.win.start}:00-${c.win.end}:00 every ${c.interval} min (≤${c.maxHoursPerMonth} h/month)`);
  return c;
}

module.exports = { start, config, inWindow, parseHours, hoursPerDay, taipeiHour };
