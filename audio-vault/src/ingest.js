// Turns an audio file on disk into a row in audio_files: reads the tags, converts
// uncompressed audio (WAV/AIFF) to lossless FLAC when ffmpeg is available, and
// stores the result under STORAGE_DIR/files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const mm = require('music-metadata');

const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.aac': 'audio/aac',
  '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/opus', '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff', '.wma': 'audio/x-ms-wma', '.mp2': 'audio/mpeg',
  '.mpeg': 'audio/mpeg', '.mpg': 'audio/mpeg', '.mpga': 'audio/mpeg',
};
// Files named .mpeg/.mpg/.mpga are usually plain MP3s: stored as .mp3 (stream copied,
// no quality loss); anything else inside (MP2, or a video file) is stored as FLAC.
const MPEG_CONTAINERS = new Set(['.mpeg', '.mpg', '.mpga']);
const LOSSLESS_UNCOMPRESSED = new Set(['.wav', '.aif', '.aiff']);

let ffmpegChecked = null;
function hasFfmpeg() {
  if (!ffmpegChecked) {
    ffmpegChecked = new Promise((resolve) => execFile('ffmpeg', ['-version'], (err) => resolve(!err)));
  }
  return ffmpegChecked;
}

// Float and 32-bit WAVs cannot be stored bit-exact in FLAC; those stay as they are.
function notFlacExact(file) {
  return new Promise((resolve) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_fmt,bits_per_sample', '-of', 'csv=p=0', file],
    (err, stdout) => {
      const [fmt, bits] = String(stdout).trim().split(',');
      resolve(Boolean(err) || /^(flt|dbl)/.test(fmt || '') || Number(bits) > 24);
    }));
}

function audioCodec(file) {
  return new Promise((resolve) => execFile('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file],
    (err, stdout) => resolve(err ? '' : String(stdout).trim())));
}
function copyToMp3(input, output) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-v', 'error', '-y', '-i', input, '-map', '0:a:0', '-map_metadata', '0', '-vn', '-c:a', 'copy', '-f', 'mp3', output],
      { timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
  });
}

function toFlac(input, output) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-v', 'error', '-y', '-i', input, '-map', '0:a:0', '-map_metadata', '0', '-c:a', 'flac', '-compression_level', '5', output],
      { timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
  });
}

const convertEnabled = () => process.env.CONVERT_TO_FLAC !== 'false';

// SHA-256 of a file's bytes, read as a stream (also fine for very large WAVs).
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file, { highWaterMark: 1024 * 1024 })
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// The track already in the database with exactly the same content, or null. With
// `collectionIds` only those collections count (a member only sees their own).
async function findDuplicate(pool, contentHash, collectionIds = null) {
  if (!contentHash) return null;
  const { rows } = await pool.query(
    `SELECT f.*, c.name AS collection_name FROM audio_files f JOIN collections c ON c.id = f.collection_id
      WHERE f.content_hash = $1 ${collectionIds ? 'AND f.collection_id = ANY($2)' : ''} ORDER BY f.id LIMIT 1`,
    collectionIds ? [contentHash, collectionIds] : [contentHash]);
  return rows[0] || null;
}

/**
 * @param {object} o
 * @param {string} o.source        path of the incoming file
 * @param {boolean} o.move         true: source may be moved/deleted (upload temp file); false: leave it alone (import)
 * @param {string} o.originalName  name shown to people / used for the extension
 */
// Puts an audio file in place under filesDir (converted to FLAC/MP3 where that loses
// nothing) and returns where it went, its stored extension and its tags.
async function storeAudio({ filesDir, source, move, originalName, strict = false }) {
  const ext = path.extname(originalName).toLowerCase();
  if (!AUDIO_TYPES[ext]) throw Object.assign(new Error(`Geen ondersteund audioformaat: ${originalName}`), { status: 400 });

  let meta = {};
  let readable = true;
  try { meta = await mm.parseFile(source, { duration: true, skipCovers: true }); } catch { readable = false; /* unreadable tags are fine */ }
  // Folder import: a file that cannot be read as audio at all is skipped and listed.
  if (strict) {
    const size = fs.statSync(source).size;
    if (!size) throw new Error('Leeg bestand (0 bytes)');
    if (!readable || !(meta.format && meta.format.duration > 0)) throw new Error('Beschadigd of geen leesbare audio');
  }

  let storedExt = ext;
  const id = crypto.randomUUID();
  let target = path.join(filesDir, `${id}${ext}`);
  if (LOSSLESS_UNCOMPRESSED.has(ext) && convertEnabled() && (await hasFfmpeg()) && !(await notFlacExact(source))) {
    const flac = path.join(filesDir, `${id}.flac`);
    try {
      await toFlac(source, flac);
      storedExt = '.flac';
      target = flac;
      if (move) fs.rmSync(source, { force: true });
    } catch (err) {
      // e.g. 32-bit float WAV: keep the original rather than losing anything.
      fs.rmSync(flac, { force: true });
      console.warn(`FLAC-conversie mislukt voor ${originalName}, origineel bewaard: ${err.message.trim()}`);
    }
  }
  if (MPEG_CONTAINERS.has(ext) && (await hasFfmpeg())) {
    const mp3 = (await audioCodec(source)) === 'mp3';
    const out = path.join(filesDir, `${id}${mp3 ? '.mp3' : '.flac'}`);
    try {
      await (mp3 ? copyToMp3(source, out) : toFlac(source, out));
      storedExt = mp3 ? '.mp3' : '.flac';
      target = out;
      if (move) fs.rmSync(source, { force: true });
    } catch (err) {
      fs.rmSync(out, { force: true });
      console.warn(`Omzetten mislukt voor ${originalName}, origineel bewaard: ${err.message.trim()}`);
    }
  }
  if (storedExt === ext) {
    if (move) fs.renameSync(source, target); else fs.copyFileSync(source, target);
  }

  return { target, storedExt, meta };
}

// link: "muziek laten staan" - no copy and no conversion: the track plays straight from
// `source`, which must then be an absolute path that stays where it is.
async function linkAudio({ source, originalName, strict }) {
  const ext = path.extname(originalName).toLowerCase();
  if (!AUDIO_TYPES[ext]) throw Object.assign(new Error(`Geen ondersteund audioformaat: ${originalName}`), { status: 400 });
  let meta = {}; let readable = true;
  try { meta = await mm.parseFile(source, { duration: true, skipCovers: true }); } catch { readable = false; }
  if (strict) {
    if (!fs.statSync(source).size) throw new Error('Leeg bestand (0 bytes)');
    if (!readable || !(meta.format && meta.format.duration > 0)) throw new Error('Beschadigd of geen leesbare audio');
  }
  // storage_key stays unique and keeps the extension (file names, MP3 cache); nothing is stored there.
  return { target: path.resolve(source), storedExt: ext, meta, key: `link-${crypto.randomUUID()}${ext}` };
}

async function ingestFile({ pool, filesDir, source, move, originalName, collectionId, userId, overrides = {}, sourcePath = null, contentHash = null, strict = false, link = false }) {
  if (link && move) throw new Error('Een gekoppeld bestand kan niet worden verplaatst');
  // Hash of the file as it came in (before any conversion), for duplicate checks.
  const hash = contentHash || await hashFile(source);
  const stored = link ? await linkAudio({ source, originalName, strict }) : await storeAudio({ filesDir, source, move, originalName, strict });
  const { target, storedExt, meta } = stored;
  const ext = path.extname(originalName).toLowerCase();
  const common = meta.common || {};
  const title = String(overrides.title || common.title || path.basename(originalName, ext)).trim().slice(0, 300);
  const artist = String(overrides.artist || common.artist || '').trim().slice(0, 300);
  const tags = String(overrides.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const genre = [...new Set(common.genre || [])].map((g) => String(g).trim()).filter(Boolean).join(', ').slice(0, 200);
  try {
    const { rows } = await pool.query(
      `INSERT INTO audio_files (collection_id, title, artist, original_name, storage_key, mime_type, size_bytes,
                                duration_seconds, tags, uploaded_by, source_path, genre, content_hash, link_path)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
      [collectionId, title, artist, originalName, link ? stored.key : path.basename(target), AUDIO_TYPES[storedExt], fs.statSync(target).size,
        meta.format && meta.format.duration ? meta.format.duration : null, tags, userId, sourcePath, genre, hash, link ? target : null]);
    return rows[0];
  } catch (err) {
    if (!link) fs.rmSync(target, { force: true });
    throw err;
  }
}

// Swap the audio of an existing track for a better version (wrong file, bad quality):
// same id, so playlists, jingle buttons and clocks keep pointing at it. Title and
// artist stay; cue points, loudness and genre are measured again.
async function replaceAudio({ pool, filesDir, file, source, move, originalName }) {
  const hash = await hashFile(source);
  const { target, storedExt, meta } = await storeAudio({ filesDir, source, move, originalName });
  try {
    const { rows } = await pool.query(
      `UPDATE audio_files SET storage_key = $1, mime_type = $2, size_bytes = $3, duration_seconds = $4, original_name = $5,
              content_hash = $7, hash_failed = FALSE, link_path = NULL,
              cue_in = NULL, mix_out = NULL, cue_out = NULL, cues_manual = FALSE, intro_end = NULL, loudness_lufs = NULL, true_peak_db = NULL,
              loudness_checked = FALSE, genre = NULL WHERE id = $6 RETURNING *`,
      [path.basename(target), AUDIO_TYPES[storedExt], fs.statSync(target).size,
        meta.format && meta.format.duration ? meta.format.duration : null, originalName, file.id, hash]);
    if (!file.link_path) fs.rmSync(path.join(filesDir, file.storage_key), { force: true }); // a linked original stays
    return rows[0];
  } catch (err) {
    fs.rmSync(target, { force: true });
    throw err;
  }
}

// Fills content_hash for files stored before 2.19, gradually in the background. A WAV
// that was converted to FLAC is hashed from its original (when it is still there),
// so importing that WAV again is recognised as a duplicate.
function startHashWorker({ pool, filesDir, batch = 50, idleMs = 5 * 60 * 1000, log = () => {} }) {
  let stopped = false;
  let timer = null;
  async function loop() {
    if (stopped) return;
    let worked = 0;
    try {
      const { rows } = await pool.query(
        'SELECT id, storage_key, original_name, source_path, link_path FROM audio_files WHERE content_hash IS NULL AND NOT hash_failed ORDER BY id LIMIT $1', [batch]);
      for (const row of rows) {
        if (stopped) return;
        const converted = path.extname(row.storage_key).toLowerCase() !== path.extname(row.original_name).toLowerCase();
        const candidates = row.link_path ? [row.link_path]
          : converted && row.source_path ? [row.source_path, path.join(filesDir, row.storage_key)] : [path.join(filesDir, row.storage_key)];
        let hash = null;
        for (const f of candidates) {
          try { hash = await hashFile(f); break; } catch { /* try the next one */ }
        }
        if (hash) await pool.query('UPDATE audio_files SET content_hash = $1 WHERE id = $2', [hash, row.id]);
        else {
          await pool.query('UPDATE audio_files SET hash_failed = TRUE WHERE id = $1', [row.id]);
          log(`Bestand niet leesbaar voor dubbel-controle: ${row.storage_key}`);
        }
        worked++;
      }
    } catch (err) {
      log(`Dubbel-controle: ${err.message}`);
    }
    if (!stopped) timer = setTimeout(loop, worked ? 50 : idleMs);
  }
  timer = setTimeout(loop, 8000);
  return { stop() { stopped = true; clearTimeout(timer); }, runOnce: async () => { clearTimeout(timer); const s = stopped; stopped = false; await loop(); clearTimeout(timer); stopped = s; } };
}

module.exports = { AUDIO_TYPES, ingestFile, replaceAudio, hasFfmpeg, hashFile, findDuplicate, startHashWorker };
