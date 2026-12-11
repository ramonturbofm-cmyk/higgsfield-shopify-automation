// Run: node solo/test-solo.js <repo>   (as a normal user: PostgreSQL refuses to run as root/administrator)
// Solo end to end on Linux: fresh database, server, music folder read in place, restart.
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert');
const REPO = process.argv[2];
const { startSolo } = require(path.join(REPO, 'solo', 'core.js'));
let EmbeddedPostgres;
function wav(v) { const n = 8000; const b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / v) * 8000), 44 + i * 2); return b; }
(async () => {
  EmbeddedPostgres = (await import(require('url').pathToFileURL(path.join(REPO, 'solo', 'node_modules', 'embedded-postgres', 'dist', 'index.js')).href)).default;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-'));
  const data = path.join(base, 'data'), music = path.join(base, 'Muziek');
  fs.mkdirSync(path.join(music, 'Polka'), { recursive: true });
  for (const [i, n] of ['Kristelwals', 'Citherwals'].entries()) { const f = path.join(music, 'Polka', `Frits Stein - ${n}.wav`); fs.writeFileSync(f, wav(3 + i)); const old = new Date(Date.now() - 3600e3); fs.utimesSync(f, old, old); }
  const log = () => {};
  let solo = await startSolo({ dataDir: data, musicDir: music, serverDir: REPO, port: 3123, log, EmbeddedPostgres });
  console.log('OK gestart op', solo.url);
  let cookie = '';
  const api = async (m, u, b) => { const o = { method: m, headers: { cookie } }; if (b) { o.body = JSON.stringify(b); o.headers['content-type'] = 'application/json'; } const r = await fetch(solo.url + u, o); const c = r.headers.get('set-cookie'); if (c) cookie = c.split(';')[0]; return { status: r.status, data: await r.json().catch(() => null) }; };
  assert.equal((await api('GET', '/api/setup')).data.needs_setup, true); console.log('OK nieuwe database vraagt om eigenaarsaccount');
  assert.equal((await api('POST', '/api/setup', { name: 'Jan', email: 'jan@example.com', password: 'supergeheim1' })).status, 200);
  await solo.importNow();
  const files = (await api('GET', '/api/files?limit=10')).data.files;
  assert.equal(files.length, 2); console.log('OK muziekmap ingelezen:', files.map((f) => f.title).join(', '));
  assert.equal(fs.readdirSync(path.join(data, 'storage', 'files')).length, 0); console.log('OK niets gekopieerd');
  const s = await fetch(`${solo.url}/api/files/${files[0].id}/stream`, { headers: { cookie } });
  assert.equal(s.status, 200); console.log('OK afspelen', (await s.arrayBuffer()).byteLength, 'bytes');
  await solo.stop(); console.log('OK gestopt');
  solo = await startSolo({ dataDir: data, musicDir: music, serverDir: REPO, port: 3123, log, EmbeddedPostgres });
  cookie = '';
  assert.equal((await api('POST', '/api/login', { email: 'jan@example.com', password: 'supergeheim1' })).status, 200);
  assert.equal((await api('GET', '/api/files?limit=10')).data.files.length, 2); console.log('OK na herstart alles er nog, inloggen werkt');
  await solo.stop();
  fs.rmSync(base, { recursive: true, force: true });
  console.log('ALLES OK');
  process.exit(0);
})().catch((e) => { console.error('FOUT', e); process.exit(1); });
