// geelo-keepalive — Cloudflare Worker (free plan) that wakes the free Render Geelo server
// (ptt-prototype.onrender.com) during Taipei 01:00–06:00 only.
// Cron Trigger (UTC): "*/10 17-21 * * *" → 01:00, 01:10 … 05:50 Taipei (Taipei = UTC+8, no DST).
// The 05:50 ping keeps the server awake past 06:00 (Render sleeps after 15 min idle), so no 22:00 UTC run is needed.
// /api/health does not touch the database. No secrets in this code.
const URL = 'https://ptt-prototype.onrender.com/api/health?keepalive=cf';

async function ping() {
  for (let i = 1; i <= 2; i++) {
    try {
      const r = await fetch(URL, { signal: AbortSignal.timeout(75000), headers: { 'user-agent': 'geelo-keepalive-cf' } });
      console.log('try ' + i + ': HTTP ' + r.status);
      if (r.ok) return true;
    } catch (e) {
      console.log('try ' + i + ': ' + (e && e.message));
    }
  }
  return false;
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(ping());
  },
};
