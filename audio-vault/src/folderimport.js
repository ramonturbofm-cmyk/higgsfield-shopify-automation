// "Map importeren": the owner/admin picks one or more folders in the import folder on
// the server PC (Docker: /importmap) and they are imported in the background. Each
// top-level folder becomes a collection with the same name (an existing collection with
// that name is reused). Every file is a row in import_items, so a job with tens of
// thousands of files survives a restart and simply continues where it was.
//
// Per file: already imported from this path → "known"; same content already in the
// database → "duplicate"; unreadable/damaged → "failed" (listed in the app);
// otherwise imported exactly like an upload (tags, FLAC, loudness and genre workers).
const fs = require('fs');
const path = require('path');
const { AUDIO_TYPES, ingestFile, hashFile, findDuplicate } = require('./ingest');

const IMPORT_LOCK = 72727; // shared with src/import.js: one import at a time
const BATCH = 200;
const FILE_TIMEOUT_MS = 20 * 60 * 1000;
const SKIP_NAME = (name) => name.startsWith('.') || name.startsWith('@') || name.startsWith('#'); // hidden, @eaDir, #recycle

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(msg)), ms).unref())]);

function createFolderImporter({ pool, filesDir, root, jobs = 2, log = () => {}, onDone = null }) {
  const live = { jobId: null, current: [], startedAt: null, doneSinceStart: 0 };
  let running = false;
  const inFlight = new Map(); // content hash -> promise that settles when that file is done, so two equal files are not both added

  const available = () => Boolean(root) && fs.existsSync(root) && fs.statSync(root).isDirectory();

  function listFolders() {
    if (!available()) return [];
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP_NAME(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'nl', { sensitivity: 'base' }));
  }

  // A folder name as a collection name: the same rules as "Nieuwe collectie".
  const collectionNameFor = (folder) => folder.replace(/[\\/]/g, '_').trim().slice(0, 120) || 'Import';

  async function start({ folders, userId }) {
    if (!available()) throw Object.assign(new Error('De importmap is niet gevonden op de server (zie de uitleg hieronder).'), { status: 400 });
    const existing = new Set(listFolders());
    const chosen = [...new Set((Array.isArray(folders) ? folders : []).map(String))];
    if (!chosen.length) throw Object.assign(new Error('Kies minstens één map'), { status: 400 });
    for (const f of chosen) if (!existing.has(f)) throw Object.assign(new Error(`Map niet gevonden: ${f}`), { status: 400 });
    const { rows: [active] } = await pool.query("SELECT id FROM import_jobs WHERE status IN ('scanning', 'running', 'paused')");
    if (active) throw Object.assign(new Error('Er loopt al een import. Wacht tot die klaar is, of stop hem eerst.'), { status: 409 });
    const { rows: [job] } = await pool.query('INSERT INTO import_jobs (folders, created_by) VALUES ($1, $2) RETURNING *', [chosen, userId || null]);
    kick();
    return job;
  }

  async function setStatus(id, status, from) {
    const { rows } = await pool.query(
      `UPDATE import_jobs SET status = $1, finished_at = CASE WHEN $1 IN ('done', 'cancelled', 'error') THEN now() ELSE NULL END
        WHERE id = $2 AND status = ANY($3) RETURNING *`, [status, id, from]);
    if (!rows.length) throw Object.assign(new Error('Dat kan nu niet bij deze import'), { status: 409 });
    if (status === 'running' || status === 'scanning') kick();
    return rows[0];
  }
  const pause = (id) => setStatus(id, 'paused', ['scanning', 'running']);
  const resume = async (id) => {
    const { rows: [n] } = await pool.query('SELECT count(*)::int AS n FROM import_items WHERE job_id = $1', [id]);
    return setStatus(id, n.n ? 'running' : 'scanning', ['paused']);
  };
  const cancel = (id) => setStatus(id, 'cancelled', ['scanning', 'running', 'paused']);
  async function retryFailed(id) {
    const { rows: [active] } = await pool.query("SELECT id FROM import_jobs WHERE status IN ('scanning', 'running', 'paused') AND id <> $1", [id]);
    if (active) throw Object.assign(new Error('Er loopt al een andere import'), { status: 409 });
    const { rowCount } = await pool.query("UPDATE import_items SET status = 'pending', error = NULL WHERE job_id = $1 AND status = 'failed'", [id]);
    await pool.query("UPDATE import_jobs SET status = 'running', finished_at = NULL WHERE id = $1", [id]);
    kick();
    return rowCount;
  }

  async function counts(id) {
    const { rows } = await pool.query('SELECT status, count(*)::int AS n FROM import_items WHERE job_id = $1 GROUP BY status', [id]);
    const c = { pending: 0, added: 0, duplicate: 0, known: 0, failed: 0 };
    for (const r of rows) c[r.status] = r.n;
    c.total = c.pending + c.added + c.duplicate + c.known + c.failed;
    c.processed = c.total - c.pending;
    return c;
  }

  async function describe(job) {
    const c = await counts(job.id);
    const isLive = live.jobId === job.id && job.status === 'running';
    const minutes = isLive && live.startedAt ? (Date.now() - live.startedAt) / 60000 : 0;
    const perMinute = minutes > 0.5 ? live.doneSinceStart / minutes : null;
    return {
      ...job, counts: c,
      current: isLive ? live.current.map((p) => path.relative(root, p)) : [],
      per_minute: perMinute ? Math.round(perMinute) : null,
      eta_minutes: perMinute && c.pending ? Math.round(c.pending / perMinute) : null,
      scanned: job.status === 'scanning' ? c.total : undefined,
    };
  }

  async function status(id) {
    const { rows: [job] } = await pool.query('SELECT * FROM import_jobs WHERE id = $1', [id]);
    return job ? describe(job) : null;
  }

  async function recent() {
    const { rows } = await pool.query('SELECT * FROM import_jobs ORDER BY id DESC LIMIT 10');
    return Promise.all(rows.map(describe));
  }

  async function items(id, which = 'failed', limit = 2000) {
    const { rows } = await pool.query(
      `SELECT i.path, i.error, i.file_id, f.title, f.artist FROM import_items i LEFT JOIN audio_files f ON f.id = i.file_id
        WHERE i.job_id = $1 AND i.status = $2 ORDER BY i.id LIMIT $3`, [id, which, limit]);
    return rows.map((r) => ({ path: path.relative(root, r.path), error: r.error, file_id: r.file_id, title: r.title, artist: r.artist }));
  }

  // ---------- the background runner ----------

  function kick() {
    if (running) return;
    running = true;
    run().catch((err) => log(`Map importeren: ${err.message}`)).finally(() => { running = false; });
  }

  const jobStatus = async (id) => (await pool.query('SELECT status FROM import_jobs WHERE id = $1', [id])).rows[0]?.status;

  async function run() {
    for (;;) {
      const { rows: [job] } = await pool.query("SELECT * FROM import_jobs WHERE status IN ('scanning', 'running') ORDER BY id LIMIT 1");
      if (!job) return;
      try {
        if (job.status === 'scanning') await scan(job);
        else await processJob(job);
      } catch (err) {
        log(`Import ${job.id} gestopt: ${err.message}`);
        await pool.query("UPDATE import_jobs SET status = 'error', message = $1, finished_at = now() WHERE id = $2", [err.message.slice(0, 500), job.id]);
      }
    }
  }

  // Lists every audio file in the chosen folders (recursively) into import_items.
  async function scan(job) {
    if (!available()) throw new Error('De importmap is niet (meer) bereikbaar');
    await pool.query('DELETE FROM import_items WHERE job_id = $1', [job.id]); // a scan that was cut off starts over
    let ignored = 0;
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      await pool.query(
        'INSERT INTO import_items (job_id, path, collection_id) SELECT $1, p, c FROM unnest($2::text[], $3::int[]) AS t(p, c)',
        [job.id, batch.map((b) => b.path), batch.map((b) => b.collectionId)]);
      batch = [];
      if ((await jobStatus(job.id)) !== 'scanning') throw Object.assign(new Error('gestopt'), { stopped: true });
    };
    try {
      for (const folder of job.folders) {
        const { rows: [col] } = await pool.query(
          'INSERT INTO collections (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id', [collectionNameFor(folder)]);
        const stack = [path.join(root, folder)];
        while (stack.length) {
          const dir = stack.pop();
          let handle;
          try { handle = await fs.promises.opendir(dir); } catch (err) { log(`Map overgeslagen (${dir}): ${err.message}`); continue; }
          for await (const entry of handle) {
            if (SKIP_NAME(entry.name)) continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.isFile()) {
              if (AUDIO_TYPES[path.extname(entry.name).toLowerCase()]) {
                batch.push({ path: full, collectionId: col.id });
                if (batch.length >= 1000) await flush();
              } else ignored++; // photos, playlists, text files, ...
            }
          }
        }
      }
      await flush();
    } catch (err) {
      if (err.stopped) return;
      throw err;
    }
    await pool.query("UPDATE import_jobs SET status = 'running', ignored = $1 WHERE id = $2 AND status = 'scanning'", [ignored, job.id]);
  }

  async function processJob(job) {
    // Wait for the automatic import (or a command-line import) to finish its round.
    const lock = await pool.connect();
    try {
      for (;;) {
        const { rows: [{ ok }] } = await lock.query('SELECT pg_try_advisory_lock($1) AS ok', [IMPORT_LOCK]);
        if (ok) break;
        if ((await jobStatus(job.id)) !== 'running') return;
        await sleep(15000);
      }
      try {
        fs.mkdirSync(filesDir, { recursive: true });
        live.jobId = job.id; live.startedAt = Date.now(); live.doneSinceStart = 0; live.current = [];
        for (;;) {
          if ((await jobStatus(job.id)) !== 'running') return;
          const { rows: todo } = await pool.query(
            "SELECT id, path, collection_id FROM import_items WHERE job_id = $1 AND status = 'pending' ORDER BY id LIMIT $2", [job.id, BATCH]);
          if (!todo.length) break;
          let next = 0;
          const worker = async () => {
            while (next < todo.length) {
              const item = todo[next++];
              live.current.push(item.path);
              try { await withTimeout(importOne(item, job), FILE_TIMEOUT_MS, 'duurde te lang (meer dan 20 minuten)').catch((err) => markFailed(item, err)); }
              finally { live.current = live.current.filter((p) => p !== item.path); live.doneSinceStart++; }
            }
          };
          await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
        }
        await pool.query("UPDATE import_jobs SET status = 'done', finished_at = now() WHERE id = $1 AND status = 'running'", [job.id]);
        const c = await counts(job.id);
        log(`Import ${job.id} klaar: ${c.added} toegevoegd, ${c.duplicate} dubbel, ${c.known} al aanwezig, ${c.failed} mislukt.`);
        if (onDone && c.added) await onDone(job).catch((err) => log(`Opruimen na import: ${err.message}`));
      } finally {
        live.jobId = null; live.current = [];
        await lock.query('SELECT pg_advisory_unlock($1)', [IMPORT_LOCK]).catch(() => {});
      }
    } finally {
      lock.release();
    }
  }

  async function markFailed(item, err) {
    const message = String(err && err.message || err).split('\n')[0].trim().slice(0, 300) || 'onbekende fout';
    await pool.query("UPDATE import_items SET status = 'failed', error = $1 WHERE id = $2", [message, item.id]);
  }

  async function importOne(item, job) {
    const { rows: [known] } = await pool.query('SELECT id FROM audio_files WHERE source_path = $1', [item.path]);
    if (known) {
      await pool.query("UPDATE import_items SET status = 'known', file_id = $1 WHERE id = $2", [known.id, item.id]);
      return;
    }
    let st;
    try { st = fs.statSync(item.path); } catch { throw new Error('Bestand bestaat niet meer'); }
    if (!st.size) throw new Error('Leeg bestand (0 bytes)');
    const hash = await hashFile(item.path);
    // An equal file elsewhere in this same import: wait for it, then it counts as a duplicate.
    while (inFlight.has(hash)) await inFlight.get(hash);
    let release;
    inFlight.set(hash, new Promise((r) => { release = r; }));
    try {
      const dup = await findDuplicate(pool, hash);
      if (dup) {
        await pool.query("UPDATE import_items SET status = 'duplicate', file_id = $1 WHERE id = $2", [dup.id, item.id]);
        return;
      }
      const row = await ingestFile({
        pool, filesDir, source: item.path, move: false, originalName: path.basename(item.path), collectionId: item.collection_id,
        userId: job.created_by, sourcePath: item.path, contentHash: hash, strict: true,
      });
      await pool.query("UPDATE import_items SET status = 'added', file_id = $1 WHERE id = $2", [row.id, item.id]);
    } catch (err) {
      if (err.code === '23505') { // imported from this path in the meantime (automatic import)
        await pool.query("UPDATE import_items SET status = 'known' WHERE id = $1", [item.id]);
        return;
      }
      throw err;
    } finally {
      inFlight.delete(hash);
      release();
    }
  }

  return { root, available, listFolders, start, pause, resume, cancel, retryFailed, status, recent, items, kick, isRunning: () => running };
}

module.exports = { createFolderImporter };
