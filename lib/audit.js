'use strict';
// 管理操作稽核紀錄：誰、什麼時候、對什麼做了什麼（只記成功的寫入操作）。
// 不記密碼或 token；細節只保留白名單欄位。保留 180 天，每小時清理。
const fs = require('fs');
const path = require('path');

const AUDIT_RETENTION_MS = 180 * 864e5;
const DETAIL_KEYS = ['role', 'disabled', 'plan', 'seatLimit', 'name', 'code', 'displayName', 'kind', 'maxUses', 'expiresInHours',
  'status', 'open', 'saveCaptions', 'days', 'username', 'channelId', 'expiresAt'];

function pickDetail(body) {
  const out = {};
  if (!body || typeof body !== 'object') return out;
  for (const k of DETAIL_KEYS) {
    if (body[k] === undefined) continue;
    const v = body[k];
    out[k] = typeof v === 'string' ? v.slice(0, 60) : (typeof v === 'number' || typeof v === 'boolean' || v === null) ? v : undefined;
  }
  if (body.settings && typeof body.settings === 'object' && body.settings.saveCaptions !== undefined) out.saveCaptions = !!body.settings.saveCaptions;
  if (body.password || body.newPassword) out.passwordChanged = true; // 只記「有改」，不記內容
  return out;
}

class Audit {
  constructor(store) { this.store = store; }
  get kind() { return this.store.kind; }
  async init() {
    if (this.kind === 'postgres') {
      await this.store.pool.query(`
        CREATE TABLE IF NOT EXISTS ptt_audit (
          id TEXT PRIMARY KEY,
          ts BIGINT NOT NULL,
          org_id TEXT,
          actor_id TEXT,
          actor_name TEXT,
          actor_role TEXT,
          action TEXT NOT NULL,
          target TEXT,
          detail JSONB
        )`);
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_audit_org_ts ON ptt_audit (org_id, ts DESC)');
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_audit_ts ON ptt_audit (ts DESC)');
    } else {
      this.file = path.join(this.store.dataDir, 'audit.json');
      try { this.rows = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.rows = []; }
      if (!Array.isArray(this.rows)) this.rows = [];
    }
  }
  _save() { if (this.kind === 'postgres') return; const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.rows)); fs.renameSync(t, this.file); }
  async add(row) {
    const r = { id: row.id, ts: row.ts, orgId: row.orgId || null, actorId: row.actorId || null, actorName: String(row.actorName || '').slice(0, 40),
      actorRole: row.actorRole || null, action: String(row.action).slice(0, 80), target: row.target ? String(row.target).slice(0, 80) : null, detail: row.detail || {} };
    if (this.kind === 'postgres') {
      await this.store.pool.query('INSERT INTO ptt_audit (id, ts, org_id, actor_id, actor_name, actor_role, action, target, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [r.id, r.ts, r.orgId, r.actorId, r.actorName, r.actorRole, r.action, r.target, JSON.stringify(r.detail)]);
    } else { this.rows.push(r); if (this.rows.length > 20000) this.rows = this.rows.slice(-15000); this._save(); }
    return r;
  }
  async list({ orgId, limit = 200, since = 0 } = {}) {
    limit = Math.min(1000, Math.max(1, +limit || 200));
    if (this.kind === 'postgres') {
      const q = orgId === undefined
        ? await this.store.pool.query('SELECT * FROM ptt_audit WHERE ts > $1 ORDER BY ts DESC LIMIT $2', [since, limit])
        : await this.store.pool.query('SELECT * FROM ptt_audit WHERE org_id = $1 AND ts > $2 ORDER BY ts DESC LIMIT $3', [orgId, since, limit]);
      return q.rows.map((x) => ({ id: x.id, ts: +x.ts, orgId: x.org_id, actorId: x.actor_id, actorName: x.actor_name, actorRole: x.actor_role, action: x.action, target: x.target, detail: x.detail || {} }));
    }
    return this.rows.filter((x) => (orgId === undefined || x.orgId === orgId) && x.ts > since).sort((a, b) => b.ts - a.ts).slice(0, limit);
  }
  async cleanup() {
    const cut = Date.now() - AUDIT_RETENTION_MS;
    if (this.kind === 'postgres') { const r = await this.store.pool.query('DELETE FROM ptt_audit WHERE ts < $1', [cut]); return { removed: r.rowCount || 0 }; }
    const n = this.rows.length; this.rows = this.rows.filter((x) => x.ts >= cut); this._save(); return { removed: n - this.rows.length };
  }
}

// 把「方法＋路徑」轉成看得懂的動作名稱與對象 ID；不需要記錄的回傳 null
function describe(method, p) {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return null;
  let m;
  if ((m = p.match(/^\/api\/platform\/orgs\/?$/)) && method === 'POST') return { action: 'platform.org.create' };
  if ((m = p.match(/^\/api\/platform\/orgs\/([^/]+)\/?$/))) return { action: 'platform.org.' + (method === 'DELETE' ? 'delete' : 'update'), target: m[1], orgId: m[1] };
  if ((m = p.match(/^\/api\/platform\/orgs\/([^/]+)\/([a-z-]+)/))) return { action: 'platform.org.' + m[2], target: m[1], orgId: m[1] };
  if ((m = p.match(/^\/api\/platform\/reports\/([^/]+)/))) return { action: 'platform.report.' + (method === 'DELETE' ? 'delete' : 'update'), target: m[1] };
  if ((m = p.match(/^\/api\/platform\/([a-z-]+)/))) return { action: 'platform.' + m[1] + '.' + method.toLowerCase() };
  if ((m = p.match(/^\/api\/admin\/([a-z-]+)(?:\/([^/]+))?(?:\/([a-z-]+))?(?:\/([^/]+))?/))) {
    const verb = m[3] ? m[3] : ({ POST: m[2] ? 'action' : 'create', PATCH: 'update', PUT: 'update', DELETE: 'delete' }[method] || method.toLowerCase());
    return { action: 'admin.' + m[1] + '.' + verb + (m[3] && method === 'DELETE' ? '.delete' : ''), target: [m[2], m[4]].filter(Boolean).join('/') || null };
  }
  if (p === '/api/invites' && method === 'POST') return { action: 'invite.create' };
  if ((m = p.match(/^\/api\/invites\/([^/]+)\/revoke$/))) return { action: 'invite.revoke', target: m[1].slice(0, 4) + '…' };
  if (p === '/api/invites/revoke') return { action: 'invite.revoke' };
  if (p === '/api/me/delete') return { action: 'account.self_delete' };
  if (p === '/api/me/password') return { action: 'account.password_change' };
  return null;
}

module.exports = { Audit, describe, pickDetail, AUDIT_RETENTION_MS };
