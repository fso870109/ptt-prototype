// 文字與照片儲存（不存音訊）。有 Postgres 時用獨立資料表；本機 JSON 模式用 data/chat.json + data/photos/。
'use strict';
const fs = require('fs');
const path = require('path');

const PHOTO_MAX_BYTES = 220 * 1024;          // 略大於「約 200KB」以容許編碼誤差
const PHOTO_RETENTION_MS = 7 * 864e5;        // 7 天
const PHOTO_QUOTA_BYTES = 300 * 1024 * 1024; // 300 MB：全站上限（免費 Postgres 總容量 1GB）；滿了就拒收，不會刪別家公司的照片
// 每家公司各自的照片空間：超過時只刪「這家公司」最舊的照片，不會擠掉別家公司的
const PHOTO_ORG_QUOTA_BYTES = Math.max(1, +process.env.PHOTO_ORG_QUOTA_MB || 60) * 1024 * 1024;
// 文字訊息保留 90 天，且每個對話最多保留最新 1000 則（防灌爆、省資料庫空間）
const CHAT_RETENTION_MS = 90 * 864e5;
const CHAT_PER_CONV_MAX = 1000;
const TEXT_MAX = 2000;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/webp', 'image/png']);

function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

class Media {
  constructor(store) { this.store = store; }
  get kind() { return this.store.kind; }

  async init() {
    if (this.kind === 'postgres') {
      await this.store.pool.query(`
        CREATE TABLE IF NOT EXISTS ptt_chat (
          id TEXT PRIMARY KEY,
          conv TEXT NOT NULL,
          from_id TEXT NOT NULL,
          from_name TEXT NOT NULL,
          kind TEXT NOT NULL,
          body TEXT,
          photo_id TEXT,
          mime TEXT,
          ts BIGINT NOT NULL
        )`);
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_chat_conv_ts ON ptt_chat (conv, ts)');
      await this.store.pool.query(`
        CREATE TABLE IF NOT EXISTS ptt_photos (
          id TEXT PRIMARY KEY,
          conv TEXT NOT NULL,
          mime TEXT NOT NULL,
          bytes BYTEA NOT NULL,
          nbytes INT NOT NULL,
          ts BIGINT NOT NULL
        )`);
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_photos_ts ON ptt_photos (ts)');
      await this.store.pool.query('ALTER TABLE ptt_photos ADD COLUMN IF NOT EXISTS org_id TEXT');
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_photos_org_ts ON ptt_photos (org_id, ts)');
      await this.store.pool.query('CREATE INDEX IF NOT EXISTS ptt_chat_ts ON ptt_chat (ts)');
    } else {
      this.dir = path.join(this.store.dataDir, 'photos');
      this.chatFile = path.join(this.store.dataDir, 'chat.json');
      fs.mkdirSync(this.dir, { recursive: true });
      try { this.chat = JSON.parse(fs.readFileSync(this.chatFile, 'utf8')); } catch { this.chat = []; }
      if (!Array.isArray(this.chat)) this.chat = [];
    }
  }

  _saveChatFile() {
    if (this.kind === 'postgres') return;
    const tmp = this.chatFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.chat));
    fs.renameSync(tmp, this.chatFile);
  }

  _rowToMsg(r) {
    return { id: r.id, conv: r.conv, from: r.from_id, fromName: r.from_name, kind: r.kind, text: r.body || undefined, photoId: r.photo_id || undefined, mime: r.mime || undefined, ts: +r.ts };
  }

  async addMessage(msg) {
    if (this.kind === 'postgres') {
      await this.store.pool.query(
        'INSERT INTO ptt_chat (id, conv, from_id, from_name, kind, body, photo_id, mime, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [msg.id, msg.conv, msg.from, msg.fromName, msg.kind, msg.text || null, msg.photoId || null, msg.mime || null, msg.ts]
      );
    } else {
      this.chat.push(msg);
      if (this.chat.length > 20000) this.chat = this.chat.slice(-15000);
      this._saveChatFile();
    }
    return msg;
  }

  async listMessages(conv, { since = 0, limit = 100 } = {}) {
    limit = Math.min(200, Math.max(1, +limit || 100));
    if (this.kind === 'postgres') {
      // 第一次載入（since=0）要拿「最新」的 N 則；之後補漏則照時間往後拿
      const r = since > 0
        ? await this.store.pool.query('SELECT * FROM ptt_chat WHERE conv = $1 AND ts > $2 ORDER BY ts ASC LIMIT $3', [conv, since, limit])
        : await this.store.pool.query('SELECT * FROM (SELECT * FROM ptt_chat WHERE conv = $1 ORDER BY ts DESC LIMIT $2) t ORDER BY ts ASC', [conv, limit]);
      return r.rows.map(row => this._rowToMsg(row));
    }
    const all = this.chat.filter(m => m.conv === conv && m.ts > since);
    return (since > 0 ? all.slice(0, limit) : all.slice(-limit)).map(({ orgId, ...m }) => m);
  }

  async addPhoto({ id, conv, mime, buf, ts, orgId }) {
    if (this.kind === 'postgres') {
      await this.store.pool.query(
        'INSERT INTO ptt_photos (id, conv, mime, bytes, nbytes, ts, org_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, conv, mime, buf, buf.length, ts, orgId || null]
      );
    } else {
      fs.writeFileSync(path.join(this.dir, id), buf);
      // 中繼資料跟訊息走；檔名即 id（公司記在訊息的 orgId，只存在伺服器端）
    }
  }

  /** 各公司已用的照片空間 { orgId: bytes }，以及全站合計 */
  async photoUsage() {
    if (this.kind === 'postgres') {
      const r = await this.store.pool.query("SELECT COALESCE(org_id, '') AS org, COALESCE(SUM(nbytes),0)::bigint AS bytes, COUNT(*)::int AS n FROM ptt_photos GROUP BY 1");
      const byOrg = {}; let total = 0;
      for (const row of r.rows) { byOrg[row.org] = Number(row.bytes); total += Number(row.bytes); }
      return { byOrg, total };
    }
    const byOrg = {}; let total = 0;
    for (const m of this.chat) {
      if (m.kind !== 'photo' || !m.photoId) continue;
      let sz = 0; try { sz = fs.statSync(path.join(this.dir, m.photoId)).size; } catch { continue; }
      const k = m.orgId || ''; byOrg[k] = (byOrg[k] || 0) + sz; total += sz;
    }
    return { byOrg, total };
  }

  /** 刪掉某家公司最舊的照片（只刪到夠用為止），讓這家公司再放 needBytes 也不超過額度；回傳刪了幾張 */
  async evictOrgPhotos(orgId, needBytes = 0) {
    const org = orgId || '';
    const u = await this.photoUsage();
    let over = (u.byOrg[org] || 0) + needBytes - PHOTO_ORG_QUOTA_BYTES;
    if (over <= 0) return 0;
    let cand;
    if (this.kind === 'postgres') {
      const r = await this.store.pool.query("SELECT id, nbytes FROM ptt_photos WHERE COALESCE(org_id, '') = $1 ORDER BY ts ASC LIMIT 2000", [org]);
      cand = r.rows.map(x => ({ id: x.id, size: Number(x.nbytes) || 0 }));
    } else {
      cand = this.chat.filter(m => m.kind === 'photo' && m.photoId && (m.orgId || '') === org).sort((a, b) => a.ts - b.ts)
        .map(m => { let size = 0; try { size = fs.statSync(path.join(this.dir, m.photoId)).size; } catch {} return { id: m.photoId, size }; });
    }
    const ids = [];
    for (const c of cand) { if (over <= 0) break; ids.push(c.id); over -= c.size; }
    if (!ids.length) return 0;
    if (this.kind === 'postgres') {
      await this.store.pool.query('DELETE FROM ptt_photos WHERE id = ANY($1)', [ids]);
      await this.store.pool.query('DELETE FROM ptt_chat WHERE photo_id = ANY($1)', [ids]);
    } else {
      for (const pid of ids) { try { fs.unlinkSync(path.join(this.dir, pid)); } catch {} }
      const set = new Set(ids); this.chat = this.chat.filter(m => !(m.photoId && set.has(m.photoId)));
      this._saveChatFile();
    }
    return ids.length;
  }

  async getPhoto(id) {
    if (this.kind === 'postgres') {
      const r = await this.store.pool.query('SELECT conv, mime, bytes, nbytes, ts FROM ptt_photos WHERE id = $1', [id]);
      if (!r.rows[0]) return null;
      const row = r.rows[0];
      return { id, conv: row.conv, mime: row.mime, buf: row.bytes, size: row.nbytes, ts: +row.ts };
    }
    const file = path.join(this.dir, id);
    if (!fs.existsSync(file)) return null;
    const msg = this.chat.find(m => m.photoId === id);
    if (!msg) return null;
    const buf = fs.readFileSync(file);
    return { id, conv: msg.conv, mime: msg.mime || 'image/jpeg', buf, size: buf.length, ts: msg.ts };
  }

  async deleteConvs(convs) {
    if (!convs || !convs.length) return;
    const set = new Set(convs);
    if (this.kind === 'postgres') {
      await this.store.pool.query('DELETE FROM ptt_photos WHERE conv = ANY($1)', [convs]);
      await this.store.pool.query('DELETE FROM ptt_chat WHERE conv = ANY($1)', [convs]);
    } else {
      const gone = this.chat.filter(m => set.has(m.conv) && m.photoId);
      for (const m of gone) { try { fs.unlinkSync(path.join(this.dir, m.photoId)); } catch {} }
      this.chat = this.chat.filter(m => !set.has(m.conv));
      this._saveChatFile();
    }
  }
  async convsForUser(userId) {
    const isMine = (c) => c.startsWith('dm:') && c.slice(3).split(':').includes(userId);
    if (this.kind === 'postgres') {
      const r = await this.store.pool.query("SELECT DISTINCT conv FROM ptt_chat WHERE conv LIKE 'dm:%'");
      return r.rows.map(x => x.conv).filter(isMine);
    }
    return [...new Set(this.chat.map(m => m.conv).filter(isMine))];
  }

  async stats() {
    if (this.kind === 'postgres') {
      const p = await this.store.pool.query('SELECT COUNT(*)::int AS n, COALESCE(SUM(nbytes),0)::bigint AS bytes FROM ptt_photos');
      const c = await this.store.pool.query('SELECT COUNT(*)::int AS n FROM ptt_chat');
      return { photos: p.rows[0].n, photoBytes: Number(p.rows[0].bytes), messages: c.rows[0].n };
    }
    let photoBytes = 0, photos = 0;
    if (fs.existsSync(this.dir)) {
      for (const f of fs.readdirSync(this.dir)) {
        try { photoBytes += fs.statSync(path.join(this.dir, f)).size; photos++; } catch {}
      }
    }
    return { photos, photoBytes, messages: this.chat.length };
  }

  async getMessage(id) {
    if (!id) return null;
    if (this.kind === 'postgres') {
      const r = await this.store.pool.query('SELECT * FROM ptt_chat WHERE id = $1', [id]);
      return r.rows[0] ? this._rowToMsg(r.rows[0]) : null;
    }
    return this.chat.find((m) => m.id === id) || null;
  }
  async removeMessage(id) {
    const msg = await this.getMessage(id);
    if (!msg) return false;
    if (this.kind === 'postgres') {
      if (msg.photoId) await this.store.pool.query('DELETE FROM ptt_photos WHERE id = $1', [msg.photoId]);
      await this.store.pool.query('DELETE FROM ptt_chat WHERE id = $1', [id]);
    } else {
      if (msg.photoId) { try { fs.unlinkSync(path.join(this.dir, msg.photoId)); } catch {} }
      this.chat = this.chat.filter((m) => m.id !== id);
      this._saveChatFile();
    }
    return true;
  }
  async anonymizeFrom(userId) {
    if (this.kind === 'postgres') {
      await this.store.pool.query("UPDATE ptt_chat SET from_name = '已刪除的使用者', from_id = 'deleted' WHERE from_id = $1", [userId]);
    } else {
      for (const m of this.chat) {
        if (m.from === userId) { m.from = 'deleted'; m.fromName = '已刪除的使用者'; }
      }
      this._saveChatFile();
    }
  }

  async deleteByFrom(userId) {
    if (this.kind === 'postgres') {
      const photos = await this.store.pool.query('SELECT photo_id FROM ptt_chat WHERE from_id = $1 AND photo_id IS NOT NULL', [userId]);
      const ids = photos.rows.map(r => r.photo_id).filter(Boolean);
      if (ids.length) await this.store.pool.query('DELETE FROM ptt_photos WHERE id = ANY($1)', [ids]);
      await this.store.pool.query('DELETE FROM ptt_chat WHERE from_id = $1', [userId]);
    } else {
      const gone = this.chat.filter(m => m.from === userId && m.photoId);
      for (const m of gone) { try { fs.unlinkSync(path.join(this.dir, m.photoId)); } catch {} }
      this.chat = this.chat.filter(m => m.from !== userId);
      this._saveChatFile();
    }
  }
  async cleanup(opts = {}) {
    const cutoff = Date.now() - PHOTO_RETENTION_MS;
    let expired = 0, overflow = 0, textExpired = 0, textCapped = 0;
    const valid = opts.validUserIds && new Set(opts.validUserIds);
    if (this.kind === 'postgres') {
      const old = await this.store.pool.query('SELECT id FROM ptt_photos WHERE ts < $1', [cutoff]);
      if (old.rows.length) {
        const ids = old.rows.map(r => r.id);
        await this.store.pool.query('DELETE FROM ptt_photos WHERE id = ANY($1)', [ids]);
        await this.store.pool.query('DELETE FROM ptt_chat WHERE photo_id = ANY($1)', [ids]);
        expired = ids.length;
      }
      // 文字訊息：超過 90 天的刪掉；每個對話只留最新 1000 則
      const oldText = await this.store.pool.query('DELETE FROM ptt_chat WHERE ts < $1 AND photo_id IS NULL', [Date.now() - CHAT_RETENTION_MS]);
      textExpired = oldText.rowCount || 0;
      const capped = await this.store.pool.query(`DELETE FROM ptt_chat WHERE photo_id IS NULL AND id IN (
        SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY conv ORDER BY ts DESC) AS rn FROM ptt_chat WHERE photo_id IS NULL) t WHERE rn > $1)`, [CHAT_PER_CONV_MAX]);
      textCapped = capped.rowCount || 0;
    } else {
      const keep = [];
      for (const m of this.chat) {
        if (m.kind === 'photo' && m.ts < cutoff && m.photoId) {
          try { fs.unlinkSync(path.join(this.dir, m.photoId)); } catch {}
          expired++;
        } else keep.push(m);
      }
      const textCut = Date.now() - CHAT_RETENTION_MS;
      const before = keep.length;
      let kept = keep.filter(m => m.photoId || m.ts >= textCut);
      textExpired = before - kept.length;
      const perConv = new Map();
      for (let i = kept.length - 1; i >= 0; i--) { const m = kept[i]; if (m.photoId) continue; const n = (perConv.get(m.conv) || 0) + 1; perConv.set(m.conv, n); if (n > CHAT_PER_CONV_MAX) { kept[i] = null; textCapped++; } }
      this.chat = kept.filter(Boolean);
      this._saveChatFile();
    }
    if (valid) {
      if (this.kind === 'postgres') {
        const r = await this.store.pool.query('SELECT id, from_id, photo_id FROM ptt_chat');
        const bad = r.rows.filter(row => !valid.has(row.from_id));
        const pids = bad.map(row => row.photo_id).filter(Boolean);
        const mids = bad.map(row => row.id);
        if (pids.length) await this.store.pool.query('DELETE FROM ptt_photos WHERE id = ANY($1)', [pids]);
        if (mids.length) await this.store.pool.query('DELETE FROM ptt_chat WHERE id = ANY($1)', [mids]);
        expired += bad.length;
      } else {
        const bad = this.chat.filter(m => !valid.has(m.from));
        for (const m of bad) { if (m.photoId) try { fs.unlinkSync(path.join(this.dir, m.photoId)); } catch {} }
        if (bad.length) { this.chat = this.chat.filter(m => valid.has(m.from)); this._saveChatFile(); expired += bad.length; }
      }
    }
    // 每家公司超過自己的額度時，只刪這家公司最舊的照片
    const u = await this.photoUsage();
    for (const [org, bytes] of Object.entries(u.byOrg)) if (bytes > PHOTO_ORG_QUOTA_BYTES) overflow += await this.evictOrgPhotos(org, 0);
    return { expired, overflow, textExpired, textCapped, ...(await this.stats()) };
  }
}

module.exports = { Media, PHOTO_MAX_BYTES, PHOTO_RETENTION_MS, PHOTO_QUOTA_BYTES, PHOTO_ORG_QUOTA_BYTES, CHAT_RETENTION_MS, CHAT_PER_CONV_MAX, TEXT_MAX, ALLOWED_MIME, sniffMime };
