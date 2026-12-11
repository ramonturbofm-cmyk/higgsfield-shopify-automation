// "Dubbele nummers zoeken": groups tracks that are in the database more than once and
// removes the extra copies on request. Two ways to find them:
//   hash  – exactly the same file (content_hash)
//   meta  – same title + artist and a length within ±2 seconds (another rip, a WAV and
//           its MP3, ...)
// Removing never loses a reference: playlists, jingle buttons, hour clocks, the nonstop
// filter, reports and play history are pointed at the copy that stays.
const fs = require('fs');
const path = require('path');

const MAX_GROUPS = 2000;
const DURATION_SLACK = 2;
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const NORM_SQL = (col) => `btrim(regexp_replace(lower(${col}), '\\s+', ' ', 'g'))`;

const COLUMNS = `f.id, f.collection_id, f.title, f.artist, f.genre, f.original_name, f.storage_key, f.link_path, f.mime_type, f.size_bytes,
  f.duration_seconds, f.content_hash, f.cues_manual, f.intro_end, f.created_at, c.name AS collection_name`;
const LOSSLESS = /flac|wav|aiff/;
const kbps = (f) => (f.duration_seconds > 0 ? (Number(f.size_bytes) * 8) / Number(f.duration_seconds) / 1000 : 0);

function describe(f) {
  return {
    id: f.id, collection_id: f.collection_id, collection_name: f.collection_name, title: f.title, artist: f.artist,
    original_name: f.original_name, mime_type: f.mime_type, size_bytes: Number(f.size_bytes),
    duration_seconds: f.duration_seconds === null ? null : Number(f.duration_seconds),
    cues_manual: Boolean(f.cues_manual), has_intro: f.intro_end !== null, created_at: f.created_at,
    kbps: Math.round(kbps(f)) || null,
  };
}

// Which copy stays — the lowest quality always goes: lossless above compressed, then
// the highest bitrate, then the bigger file; only then the one with the most tags filled in (artist, genre, a real title
// instead of the file name), then hand-set cue points, then the oldest upload.
const tagCount = (f) => (f.artist ? 1 : 0) + (f.genre ? 1 : 0)
  + (norm(f.title) !== norm(path.basename(f.original_name || '', path.extname(f.original_name || ''))) ? 1 : 0);
function pickBest(files) {
  return [...files].sort((a, b) => (LOSSLESS.test(b.mime_type) - LOSSLESS.test(a.mime_type))
    || (Math.round(kbps(b) / 8) - Math.round(kbps(a) / 8)) // ~8 kbps steps: the same rip counts as equal
    || (Number(b.size_bytes) - Number(a.size_bytes)) // then the bigger file
    || (tagCount(b) - tagCount(a))
    || ((b.cues_manual ? 1 : 0) - (a.cues_manual ? 1 : 0))
    || (new Date(a.created_at) - new Date(b.created_at)) || (a.id - b.id))[0].id;
}

// sameCollection: only copies inside one collection count (the automatic clean-up:
// customers only see their own collections, so a copy elsewhere is no replacement).
// collectionId: only groups that touch that collection (right after an upload).
async function findGroups(pool, method, { limit = MAX_GROUPS, sameCollection = false, collectionId = null } = {}) {
  let groups = [];
  const col = sameCollection ? ', collection_id' : '';
  const params = [];
  const onlyCol = collectionId ? `AND f.collection_id = $${params.push(collectionId)}` : '';
  if (method === 'hash') {
    const { rows } = await pool.query(
      `SELECT ${COLUMNS} FROM audio_files f JOIN collections c ON c.id = f.collection_id
        WHERE (f.content_hash${col}) IN (SELECT content_hash${col} FROM audio_files WHERE content_hash IS NOT NULL GROUP BY content_hash${col} HAVING count(*) > 1)
          ${collectionId ? `AND f.content_hash IN (SELECT content_hash FROM audio_files f WHERE content_hash IS NOT NULL ${onlyCol})` : ''}
        ORDER BY f.content_hash${col ? ', f.collection_id' : ''}, f.id`, params);
    const byHash = new Map();
    for (const r of rows) {
      const key = sameCollection ? `${r.content_hash}/${r.collection_id}` : r.content_hash;
      (byHash.get(key) || byHash.set(key, []).get(key)).push(r);
    }
    groups = [...byHash.values()];
  } else {
    const { rows } = await pool.query(
      `WITH k AS (SELECT ${NORM_SQL('artist')} AS a, ${NORM_SQL('title')} AS t${col} FROM audio_files f
                   WHERE duration_seconds IS NOT NULL GROUP BY 1, 2${col} HAVING count(*) > 1)
       SELECT ${COLUMNS}, k.a, k.t FROM audio_files f JOIN collections c ON c.id = f.collection_id
         JOIN k ON k.a = ${NORM_SQL('f.artist')} AND k.t = ${NORM_SQL('f.title')}${col ? ' AND k.collection_id = f.collection_id' : ''}
        WHERE f.duration_seconds IS NOT NULL
          ${collectionId ? `AND (${NORM_SQL('f.artist')}, ${NORM_SQL('f.title')}) IN (SELECT ${NORM_SQL('f.artist')}, ${NORM_SQL('f.title')} FROM audio_files f WHERE TRUE ${onlyCol})` : ''}
        ORDER BY k.a, k.t${col ? ', f.collection_id' : ''}, f.duration_seconds, f.id`, params);
    // Within one title+artist: lengths within ±2 s of the group's first track belong together.
    let cur = null;
    for (const r of rows) {
      const d = Number(r.duration_seconds);
      if (cur && cur.a === r.a && cur.t === r.t && (!sameCollection || cur.c === r.collection_id) && d - cur.d0 <= DURATION_SLACK) cur.files.push(r);
      else { cur = { a: r.a, t: r.t, c: r.collection_id, d0: d, files: [r] }; groups.push(cur.files); }
    }
    groups = groups.filter((g) => g.length > 1);
  }
  const total = groups.length;
  const extra = groups.reduce((n, g) => n + g.length - 1, 0);
  return {
    method, total_groups: total, extra_copies: extra,
    extra_bytes: groups.reduce((n, g) => { const keep = pickBest(g); return n + g.filter((f) => f.id !== keep).reduce((m, f) => m + Number(f.size_bytes), 0); }, 0),
    groups: groups.slice(0, limit).map((files) => ({ keep: pickBest(files), files: files.map(describe) })),
  };
}

// True when `b` is really a duplicate of `a` (checked again on the server before deleting).
function sameTrack(a, b) {
  if (a.content_hash && a.content_hash === b.content_hash) return true;
  return norm(a.title) === norm(b.title) && norm(a.artist) === norm(b.artist)
    && a.duration_seconds !== null && b.duration_seconds !== null
    && Math.abs(Number(a.duration_seconds) - Number(b.duration_seconds)) <= DURATION_SLACK;
}

function replaceIds(list, map) {
  if (!Array.isArray(list)) return false;
  let changed = false;
  for (const item of list) {
    if (item && typeof item === 'object' && map.has(Number(item.id))) { item.id = map.get(Number(item.id)); changed = true; }
  }
  return changed;
}

/**
 * pairs: [{ keep, remove: [id, ...] }]. Returns { removed, files } where files are the
 * removed rows (so the caller can delete them from disk).
 */
async function removeDuplicates(pool, pairs, { method = 'hand', trigger = 'hand', userId = null } = {}) {
  const map = new Map(); // removed id -> kept id
  for (const p of Array.isArray(pairs) ? pairs : []) {
    const keep = Number(p && p.keep);
    for (const r of Array.isArray(p && p.remove) ? p.remove : []) {
      const id = Number(r);
      if (!Number.isInteger(id) || !Number.isInteger(keep) || id === keep) throw Object.assign(new Error('Ongeldige keuze'), { status: 400 });
      map.set(id, keep);
    }
  }
  if (!map.size) throw Object.assign(new Error('Niets gekozen om te verwijderen'), { status: 400 });
  for (const keep of new Set(map.values())) if (map.has(keep)) throw Object.assign(new Error('Een nummer kan niet tegelijk bewaard en verwijderd worden'), { status: 400 });

  const ids = [...new Set([...map.keys(), ...map.values()])];
  const { rows } = await pool.query('SELECT * FROM audio_files WHERE id = ANY($1)', [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [id, keep] of map) {
    if (!byId.has(keep)) throw Object.assign(new Error('Het nummer dat zou blijven bestaat niet meer; zoek opnieuw'), { status: 409 });
    if (!byId.has(id)) { map.delete(id); continue; } // already gone
    if (!sameTrack(byId.get(keep), byId.get(id))) throw Object.assign(new Error(`"${byId.get(id).title}" is geen kopie van het nummer dat blijft`), { status: 400 });
  }
  if (!map.size) return { removed: 0, files: [] };

  const removed = [...map.keys()];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Simple references: point them at the copy that stays.
    const caseSql = `CASE file_id ${removed.map((id) => `WHEN ${id} THEN ${map.get(id)}`).join(' ')} END`;
    for (const table of ['access_log', 'track_reports', 'station_now_playing']) {
      await client.query(`UPDATE ${table} SET file_id = ${caseSql} WHERE file_id = ANY($1)`, [removed]);
    }
    await client.query(`UPDATE import_items SET file_id = ${caseSql} WHERE file_id = ANY($1)`, [removed]);

    // Nonstop filter ("never this track"): one block per person for the kept copy.
    const { rows: blocks } = await client.query("SELECT id, user_id, value FROM nonstop_blocks WHERE kind = 'file' AND value = ANY($1)", [removed.map(String)]);
    for (const b of blocks) {
      await client.query('DELETE FROM nonstop_blocks WHERE id = $1', [b.id]);
      await client.query("INSERT INTO nonstop_blocks (user_id, kind, value) VALUES ($1, 'file', $2) ON CONFLICT DO NOTHING", [b.user_id, String(map.get(Number(b.value)))]);
    }

    // Hour clocks: fixed tracks ("vast").
    const { rows: clocks } = await client.query('SELECT id, slots FROM clocks FOR UPDATE');
    for (const c of clocks) {
      let changed = false;
      const slots = (c.slots || []).map((s) => {
        if (s && s.file_id && map.has(Number(s.file_id))) { changed = true; return { ...s, file_id: map.get(Number(s.file_id)) }; }
        return s;
      });
      if (changed) await client.query('UPDATE clocks SET slots = $1 WHERE id = $2', [JSON.stringify(slots), c.id]);
    }

    // Everyone's studio: playlist, jingle panel and favourites.
    const { rows: settings } = await client.query('SELECT user_id, data FROM user_settings FOR UPDATE');
    for (const s of settings) {
      const data = s.data || {};
      const a = replaceIds(data.playlist, map);
      const b = replaceIds(data.cart, map);
      let c = false;
      if (Array.isArray(data.favorites) && data.favorites.some((id) => map.has(Number(id)))) {
        data.favorites = [...new Set(data.favorites.map((id) => map.get(Number(id)) ?? id))];
        c = true;
      }
      if (a || b || c) await client.query('UPDATE user_settings SET data = $1, updated_at = now() WHERE user_id = $2', [data, s.user_id]);
    }

    // Exactly the same audio: cue points set by hand on a removed copy move to the one
    // that stays (when that one has none of its own).
    for (const [id, keep] of map) {
      const gone = byId.get(id); const kept = byId.get(keep);
      if (gone.content_hash && gone.content_hash === kept.content_hash && gone.cues_manual && !kept.cues_manual) {
        await client.query(
          `UPDATE audio_files k SET cue_in = g.cue_in, mix_out = g.mix_out, cue_out = g.cue_out, cues_manual = TRUE,
                  intro_end = coalesce(k.intro_end, g.intro_end), segue = k.segue OR g.segue
             FROM audio_files g WHERE k.id = $1 AND g.id = $2`, [keep, id]);
        kept.cues_manual = true;
      }
    }

    // Logbook: what was removed and which copy stayed.
    await client.query(
      `INSERT INTO dedupe_log (removed_id, kept_id, title, artist, original_name, storage_key, source_path, collection_name, size_bytes, method, trigger, user_id)
       SELECT f.id, k.kept, f.title, f.artist, f.original_name, f.storage_key, f.source_path, c.name, f.size_bytes, $3, $4, $5
         FROM audio_files f JOIN collections c ON c.id = f.collection_id
         JOIN unnest($1::int[], $2::int[]) AS k(removed, kept) ON k.removed = f.id`,
      [removed, removed.map((id) => map.get(id)), method, trigger, userId]);

    const { rows: gone } = await client.query('DELETE FROM audio_files WHERE id = ANY($1) RETURNING *', [removed]);
    await client.query('COMMIT');
    return { removed: gone.length, files: gone };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Removed copies first go to the recycle bin (STORAGE_DIR/prullenbak/<date>/) for
// TRASH_DAYS, so a wrong automatic choice can still be undone by hand.
const TRASH_DAYS = 30;
const trashDir = (filesDir) => path.join(path.dirname(filesDir), 'prullenbak');
function deleteStoredFiles(filesDir, files, transcoder) {
  const day = path.join(trashDir(filesDir), new Date().toISOString().slice(0, 10));
  for (const f of files) {
    if (f.link_path) { if (transcoder) transcoder.forget(f); continue; } // a linked original is never moved or deleted
    try {
      fs.mkdirSync(day, { recursive: true });
      fs.renameSync(path.join(filesDir, f.storage_key), path.join(day, f.storage_key));
    } catch { fs.rm(path.join(filesDir, f.storage_key), { force: true }, () => {}); }
    if (transcoder) transcoder.forget(f);
  }
}
function emptyTrash(filesDir, days = TRASH_DAYS) {
  const dir = trashDir(filesDir);
  const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  let n = 0;
  for (const d of (fs.existsSync(dir) ? fs.readdirSync(dir) : [])) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) { fs.rmSync(path.join(dir, d), { recursive: true, force: true }); n++; }
  }
  return n;
}

/**
 * "Alle dubbele verwijderen": every group of the given method, the best copy stays.
 * dryRun only counts. Runs in chunks so a library with thousands of copies never
 * holds one huge transaction.
 */
async function removeAll(pool, { method, dryRun = false, trigger = 'hand', userId = null, filesDir = null, transcoder = null, log = () => {}, sameCollection = false, collectionId = null }) {
  const found = await findGroups(pool, method, { limit: Infinity, sameCollection, collectionId });
  const plan = found.groups.map((g) => ({ keep: g.keep, remove: g.files.map((f) => f.id).filter((id) => id !== g.keep) }));
  if (dryRun) return { method, groups: plan.length, copies: found.extra_copies, bytes: found.extra_bytes };
  let removed = 0; let bytes = 0;
  const keptFor = new Map(plan.flatMap((p) => p.remove.map((id) => [id, p.keep])));
  for (let i = 0; i < plan.length; i += 200) {
    const r = await removeDuplicates(pool, plan.slice(i, i + 200), { method, trigger, userId });
    removed += r.removed;
    for (const f of r.files) {
      bytes += Number(f.size_bytes);
      log(`verwijderd #${f.id} ${f.artist ? `${f.artist} - ` : ''}${f.title} (${f.original_name}) → blijft #${keptFor.get(f.id)}`);
    }
    if (filesDir) deleteStoredFiles(filesDir, r.files, transcoder);
  }
  return { method, groups: plan.length, removed, bytes, removed_ids: [...keptFor.keys()] };
}

// Automatic clean-up after an import: off | hash (exactly the same file) | all
// (also same title + artist + length). Stored in app_settings.
// Default (never set): 'all' — duplicates are cleaned up automatically.
async function autoSetting(pool) {
  const { rows: [r] } = await pool.query("SELECT value FROM app_settings WHERE key = 'dedupe_after_import'");
  return r && ['off', 'hash', 'all'].includes(r.value) ? r.value : 'all';
}
async function setAutoSetting(pool, value) {
  if (!['off', 'hash', 'all'].includes(value)) throw Object.assign(new Error('Ongeldige keuze'), { status: 400 });
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('dedupe_after_import', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(value)]);
  return value;
}
// One automatic round (after an import, at night, after an upload): within each
// collection, the best copy stays. Summary saved for the admin screen.
async function autoClean(pool, { filesDir, transcoder = null, log = () => {}, trigger = 'automatisch', collectionId = null }) {
  const mode = await autoSetting(pool);
  if (mode === 'off') return null;
  const result = { removed: 0, bytes: 0, removed_ids: [] };
  for (const method of mode === 'all' ? ['hash', 'meta'] : ['hash']) {
    const r = await removeAll(pool, { method, trigger, filesDir, transcoder, log, sameCollection: true, collectionId });
    result.removed += r.removed; result.bytes += r.bytes; result.removed_ids.push(...r.removed_ids);
  }
  if (!collectionId) {
    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('dedupe_last_run', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ at: new Date().toISOString(), trigger, mode, removed: result.removed, bytes: result.bytes })]);
  }
  if (result.removed) log(`${trigger}: ${result.removed} dubbele kopieën verwijderd (${(result.bytes / 1e9).toFixed(2)} GB vrij).`);
  return result;
}
const afterImport = (pool, o) => autoClean(pool, { ...o, trigger: 'na import' });

async function lastRun(pool) {
  const { rows: [r] } = await pool.query("SELECT value FROM app_settings WHERE key = 'dedupe_last_run'");
  return r ? r.value : null;
}

// Once shortly after start-up when it never ran (the first start after the update),
// then every night around 04:00 (Dutch time). Also empties the recycle bin.
function startNightlyClean({ pool, filesDir, log = () => {}, hour = 4, firstDelayMs = 10 * 60 * 1000 }) {
  let running = false;
  const run = async (trigger) => {
    if (running) return;
    running = true;
    try {
      await autoClean(pool, { filesDir, log, trigger });
      const gone = emptyTrash(filesDir);
      if (gone) log(`Prullenbak: ${gone} dag(en) ouder dan ${TRASH_DAYS} dagen leeggemaakt.`);
    } catch (err) { log(`Automatisch opruimen: ${err.message}`); } finally { running = false; }
  };
  const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
  const nowHour = () => Number(new Date().toLocaleString('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', hour12: false }));
  const first = setTimeout(async () => { if (!(await lastRun(pool).catch(() => null))) run('eerste ronde na update'); }, firstDelayMs);
  const timer = setInterval(async () => {
    const last = await lastRun(pool).catch(() => null);
    const lastDay = last && new Date(last.at).toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });
    if (nowHour() === hour && lastDay !== today()) run('nachtelijke ronde');
  }, 10 * 60 * 1000);
  return { run, stop() { clearTimeout(first); clearInterval(timer); } };
}

async function readLog(pool, limit = 500) {
  const { rows } = await pool.query(
    `SELECT l.*, u.name AS user_name FROM dedupe_log l LEFT JOIN users u ON u.id = l.user_id ORDER BY l.created_at DESC, l.id DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({ ...r, size_bytes: Number(r.size_bytes) }));
}

module.exports = {
  findGroups, removeDuplicates, removeAll, deleteStoredFiles, emptyTrash, sameTrack, pickBest,
  autoSetting, setAutoSetting, autoClean, afterImport, lastRun, startNightlyClean, readLog, TRASH_DAYS,
};
