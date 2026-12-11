// Audio OnAir Turbo Solo: database (embedded PostgreSQL) and server in one process,
// no Docker. Used by the Solo app (main.js) and by the tests.
//
//   const solo = await startSolo({ dataDir, musicDir, serverDir, log });
//   ... solo.port, solo.url ...
//   await solo.stop();
//
// dataDir holds everything of this installation: db\ (the database), storage\ (MP3
// cache, uploads), solo.json (passwords). The music itself stays in musicDir:
// Solo plays it from there ("muziek laten staan") and never copies or changes it.
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');

const DB_NAME = 'onair';
const DB_USER = 'onair';

function readConfig(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
function writeConfig(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// A free TCP port, preferring `wanted` (so the address stays the same between starts).
function freePort(wanted, host = '127.0.0.1') {
  const tryPort = (p) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(p, host, () => { const got = s.address().port; s.close(() => resolve(got)); });
  });
  return tryPort(wanted).then((p) => p || tryPort(0));
}

function canListen(host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(0, host, () => s.close(() => resolve(true)));
  });
}

async function startSolo({
  dataDir, musicDir = '', serverDir = path.join(__dirname, '..'), port = 3000, lan = false,
  autoImportMinutes = 10, log = console.log, EmbeddedPostgres = null,
}) {
  // embedded-postgres is an ES module: load it with import().
  if (!EmbeddedPostgres) EmbeddedPostgres = (await import('embedded-postgres')).default;
  dataDir = path.resolve(dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const cfgFile = path.join(dataDir, 'solo.json');
  const cfg = readConfig(cfgFile);
  if (!cfg.dbPassword) cfg.dbPassword = crypto.randomBytes(18).toString('hex');
  if (!cfg.sessionSecret) cfg.sessionSecret = crypto.randomBytes(32).toString('hex');
  writeConfig(cfgFile, cfg);

  // ---- database ----
  const dbDir = path.join(dataDir, 'db');
  const fresh = !fs.existsSync(path.join(dbDir, 'PG_VERSION'));
  const dbPort = await freePort(cfg.dbPort || 54329);
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir, user: DB_USER, password: cfg.dbPassword, port: dbPort,
    persistent: true, onLog: () => {}, onError: (e) => log(`[database] ${String(e).trim()}`),
  });
  if (fresh) { log('Database aanmaken (eenmalig)…'); await pg.initialise(); }
  // A database that was not shut down cleanly (power cut) leaves a pid file behind.
  const pid = path.join(dbDir, 'postmaster.pid');
  if (fs.existsSync(pid)) {
    try { fs.rmSync(pid, { force: true }); log('Database was niet netjes afgesloten; wordt hersteld.'); } catch { /* in use: start will say so */ }
  }
  await pg.start();
  if (fresh) await pg.createDatabase(DB_NAME);
  if (cfg.dbPort !== dbPort) { cfg.dbPort = dbPort; writeConfig(cfgFile, cfg); }

  // ---- server ----
  const { startServer } = require(path.join(serverDir, 'src', 'server.js'));
  // In the network: '::' listens on IPv4 and IPv6 together, so other computers can also
  // reach Solo over IPv6 (e.g. when a second router separates the IPv4 networks).
  // Without IPv6 on this pc, IPv4 only.
  const host = !lan ? '127.0.0.1' : (await canListen('::')) ? '::' : '0.0.0.0';
  const webPort = await freePort(port, host);
  let server;
  try {
    server = await startServer({
      databaseUrl: `postgres://${DB_USER}:${cfg.dbPassword}@127.0.0.1:${dbPort}/${DB_NAME}`,
      storageDir: path.join(dataDir, 'storage'),
      sessionSecret: cfg.sessionSecret,
      port: webPort, host,
      importDir: musicDir || undefined,
      autoImportMinutes: musicDir ? autoImportMinutes : 0,
      link: true, // Solo never copies the music
      log,
    });
  } catch (err) {
    await pg.stop().catch(() => {});
    throw err;
  }
  return {
    port: server.port,
    url: `http://localhost:${server.port}`,
    importNow: server.importNow,
    async stop() {
      await server.stop().catch(() => {});
      await pg.stop().catch(() => {});
    },
  };
}

module.exports = { startSolo, readConfig, writeConfig, freePort };
