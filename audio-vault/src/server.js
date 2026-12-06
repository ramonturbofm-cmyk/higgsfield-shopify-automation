require('dotenv').config();
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { createPool, migrate } = require('./db');
const { createApp } = require('./app');
const { startAutoImport } = require('./autoimport');
const { startLoudnessWorker } = require('./loudness');
const { startGenreWorker } = require('./nonstop');
const { startHashWorker } = require('./ingest');

// Starts the whole server: database migrations, the website/studio and the background
// workers. Used by `node src/server.js` (Docker) and by Audio OnAir Solo (in-process).
async function startServer({
  databaseUrl, storageDir, sessionSecret, publicUrl, port = 3000, host,
  maxUploadMb = 500, cacheMaxGb = 20, pickImportDir, importJobs,
  importDir, autoImportMinutes = 0, link = false, log = console.log,
}) {
  const pool = createPool(databaseUrl);
  await migrate(pool);
  storageDir = path.resolve(storageDir || './storage');
  const filesDir = path.join(storageDir, 'files');
  const cpus = os.cpus().length;

  const app = createApp({
    pool,
    storageDir,
    sessionSecret: sessionSecret || crypto.randomBytes(32).toString('hex'),
    publicUrl,
    maxUploadMb,
    // Disk space for "zuinige modus" MP3 versions (least recently used are removed).
    cacheMaxBytes: cacheMaxGb * 1e9,
    // "Map importeren" (Docker: /importmap) and how many files it handles at once.
    pickImportDir,
    importJobs: Math.min(4, Math.max(1, importJobs || Math.floor(cpus / 2) || 2)),
  });
  // A folder import that was running when the server stopped continues by itself.
  app.locals.folderImporter.kick();
  // Duplicates: once after the update, then every night (unless switched off).
  app.locals.startNightlyClean();
  // New music in the music folder is added automatically (Docker: /import).
  const autoImport = startAutoImport({
    afterRound: (r) => (r.added ? require('./duplicates').afterImport(pool, { filesDir, log: (l) => log(`[dubbel] ${l}`) }) : null),
    pool, filesDir, statusFile: path.join(storageDir, 'autoimport.json'),
    dir: importDir, minutes: autoImportMinutes,
    jobs: Math.min(6, Math.max(2, Math.floor(cpus / 2))),
    // "Muziek laten staan": play the music from importDir itself, without a copy.
    link,
  });
  // Measure the loudness of new (and not yet measured) tracks in the background.
  startLoudnessWorker({ pool, filesDir, log: (l) => log(`[volume] ${l}`) });
  startGenreWorker({ pool, filesDir, log: (l) => log(`[genres] ${l}`) });
  // Content hash of existing files, for "Dubbele nummers" and skipping duplicates.
  startHashWorker({ pool, filesDir, log: (l) => log(`[dubbel] ${l}`) });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(port, host, () => resolve(s));
    s.on('error', reject);
  });
  log(`Audio Vault draait op http://${host && host !== '0.0.0.0' && host !== '::' ? host : 'localhost'}:${server.address().port}`);
  return {
    app, pool, server, port: server.address().port,
    // Read the music folder now instead of waiting for the next round.
    importNow: () => (autoImport && autoImport.round ? autoImport.round() : Promise.resolve()),
    async stop() {
      if (autoImport && autoImport.stop) autoImport.stop();
      await new Promise((r) => server.close(() => r()));
      await pool.end().catch(() => {});
    },
  };
}

if (require.main === module) {
  if (!process.env.SESSION_SECRET) {
    console.warn('SESSION_SECRET is not set; using a random one (everyone is logged out on every restart).');
  }
  startServer({
    databaseUrl: process.env.DATABASE_URL,
    storageDir: process.env.STORAGE_DIR,
    sessionSecret: process.env.SESSION_SECRET,
    publicUrl: process.env.PUBLIC_URL,
    port: Number(process.env.PORT || 3000),
    maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 500),
    cacheMaxGb: Number(process.env.CACHE_MAX_GB || 20),
    pickImportDir: process.env.PICK_IMPORT_DIR,
    importJobs: Number(process.env.IMPORT_JOBS) || undefined,
    importDir: process.env.IMPORT_DIR,
    autoImportMinutes: Number(process.env.AUTO_IMPORT_MINUTES || 0),
    link: /^(1|true|ja)$/i.test(process.env.LINK_MUSIC || ''),
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { startServer };
