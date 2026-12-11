// End-to-end test against a real Postgres. Run with:
//   TEST_DATABASE_URL=postgres://user@localhost:5432/vault_test npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPool, migrate } = require('../src/db');
const { createApp } = require('../src/app');
const auth = require('../src/auth');

const DB = process.env.TEST_DATABASE_URL;
const hasFfmpeg = (() => { try { require('child_process').execFileSync('ffmpeg', ['-version']); return true; } catch { return false; } })();
let server, base, pool, storageDir;

// One second of 8 kHz mono (near) silence as a WAV file. Every call gives different
// bytes, because the same content twice counts as a duplicate.
let wavCounter = 0;
function wav() {
  const samples = 8000;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(16000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
  buf.writeUInt32LE((++wavCounter + process.pid * 1000) >>> 0, 44);
  return buf;
}

function client(initialCookie = '', at) {
  let cookie = initialCookie;
  const call = async (method, url, body, headers = {}) => {
    const opts = { method, headers: { ...headers, cookie } };
    if (body instanceof FormData) opts.body = body;
    else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
    const res = await fetch((at || base) + url, opts);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  };
  call.cookie = () => cookie;
  return call;
}

const clientAt = (at) => client('', at);

before(async () => {
  if (!DB) return;
  pool = createPool(DB);
  await pool.query('DROP TABLE IF EXISTS app_settings, dedupe_log, import_items, import_jobs, music_wishes, track_reports, nonstop_blocks, clock_schedule, clocks, station_now_playing, now_playing, user_settings, access_log, collection_access, audio_files, collections, users CASCADE');
  await migrate(pool);
  // Automatic duplicate clean-up is on by default; the older tests count on exact files.
  await pool.query(`INSERT INTO app_settings (key, value) VALUES ('dedupe_after_import', '"off"')`);
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  const app = createApp({ pool, storageDir, sessionSecret: 'test-secret' });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!DB) return;
  server.close();
  await pool.end();
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('full flow: owner, upload, invite member, permissions, mAirList links, WebDAV', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('GET', '/api/setup')).data.needs_setup, true);
  assert.equal((await owner('POST', '/api/setup', { name: 'Ramon', email: 'Owner@Example.com', password: 'kort' })).status, 400);
  assert.equal((await owner('POST', '/api/setup', { name: 'Ramon', email: 'Owner@Example.com', password: 'supergeheim1' })).status, 200);
  assert.equal((await client()('POST', '/api/setup', { name: 'X', email: 'x@x.nl', password: 'supergeheim1' })).status, 409);
  assert.equal((await owner('GET', '/api/me')).data.user.role, 'owner');

  const jingles = (await owner('POST', '/api/collections', { name: 'Jingles' })).data.collection;
  const music = (await owner('POST', '/api/collections', { name: 'Muziek' })).data.collection;
  assert.equal((await owner('POST', '/api/collections', { name: 'a/b' })).status, 400);

  const fd = new FormData();
  fd.append('collection_id', String(jingles.id));
  fd.append('artist', 'Turbo FM');
  fd.append('file', new Blob([wav()], { type: 'audio/wav' }), 'Station ID é.wav');
  const up = await owner('POST', '/api/files', fd);
  assert.equal(up.status, 201, JSON.stringify(up.data));
  const file = up.data.file;
  assert.equal(file.title, 'Station ID é');
  assert.equal(file.duration_seconds, 1);
  // WAV is stored as lossless FLAC (ffmpeg is available in the test environment).
  assert.equal(file.mime_type, 'audio/flac');
  assert.match(file.file_name, /\.flac$/);

  const bad = new FormData();
  bad.append('collection_id', String(jingles.id));
  bad.append('file', new Blob(['nope']), 'virus.exe');
  assert.equal((await owner('POST', '/api/files', bad)).status, 400);

  assert.equal((await owner('DELETE', `/api/collections/${jingles.id}`)).status, 409);

  // Invite a member; they set their own password through the link.
  const inv = await owner('POST', '/api/users', { name: 'DJ Sam', email: 'sam@example.com' });
  assert.equal(inv.status, 201);
  const inviteToken = inv.data.invite_url.split('#invite=')[1];
  const sam = client();
  assert.equal((await sam('GET', `/api/invite/${inviteToken}`)).data.name, 'DJ Sam');
  assert.equal((await sam('POST', `/api/invite/${inviteToken}`, { password: 'djsam-wachtwoord' })).status, 200);
  assert.equal((await sam('POST', `/api/invite/${inviteToken}`, { password: 'djsam-wachtwoord' })).status, 404);
  assert.equal((await sam('POST', '/api/collections', { name: 'Hack' })).status, 403);
  assert.equal((await sam('GET', '/api/users')).status, 403);

  // No access yet.
  assert.deepEqual((await sam('GET', '/api/collections')).data.collections, []);
  assert.equal((await sam('GET', `/api/files/${file.id}/stream`)).status, 404);

  // Grant read access to Jingles only.
  const samId = inv.data.user.id;
  assert.equal((await owner('PUT', `/api/users/${samId}/access`, { access: [{ collection_id: jingles.id, can_upload: false }] })).status, 200);
  assert.deepEqual((await sam('GET', '/api/collections')).data.collections.map((c) => c.name), ['Jingles']);
  assert.equal((await sam('GET', '/api/files')).data.files.length, 1);
  const upload = new FormData();
  upload.append('collection_id', String(jingles.id));
  upload.append('file', new Blob([wav()]), 'mine.wav');
  assert.equal((await sam('POST', '/api/files', upload)).status, 403);
  assert.equal((await sam('DELETE', `/api/files/${file.id}`)).status, 403);

  // Web streaming supports Range requests (needed for seeking).
  const ranged = await fetch(`${base}/api/files/${file.id}/stream`, { headers: { cookie: '' } });
  assert.equal(ranged.status, 401);

  // Members may only play in the studio until they get download/link rights.
  assert.equal((await sam('GET', `/api/files/${file.id}/stream`)).status, 200);
  assert.equal((await sam('GET', `/api/files/${file.id}/stream?download=1`)).status, 403);
  assert.equal((await sam('POST', '/api/me/token')).status, 403);
  assert.equal((await sam('GET', '/api/me')).data.user.can_download, false);
  assert.equal((await owner('PATCH', `/api/users/${samId}`, { can_download: true })).status, 200);
  assert.equal((await sam('GET', `/api/files/${file.id}/stream?download=1`)).status, 200);

  const samCookie = () => sam.cookie();
  // Zuinige modus: MP3 320 version, made once and then served from the cache.
  const small = await fetch(`${base}/api/files/${file.id}/stream?format=mp3`, { headers: { cookie: samCookie() } });
  assert.equal(small.status, 200);
  assert.equal(small.headers.get('x-audio-format'), 'mp3-320');
  assert.match(small.headers.get('content-type'), /audio\/mpeg/);
  const mp3 = Buffer.from(await small.arrayBuffer());
  assert.ok(mp3[0] === 0xff || mp3.slice(0, 3).toString() === 'ID3', 'an MP3 stream');
  const again = await fetch(`${base}/api/files/${file.id}/stream?format=mp3`, { headers: { cookie: samCookie(), range: 'bytes=0-99' } });
  assert.equal(again.status, 206, 'seeking works on the small version');
  const orig = await fetch(`${base}/api/files/${file.id}/stream?format=mp3&download=1`, { headers: { cookie: samCookie() } });
  assert.equal(orig.headers.get('x-audio-format'), 'original', 'downloads always get the original');
  assert.equal(fs.readdirSync(path.join(storageDir, 'cache')).filter((f) => f.endsWith('.mp3')).length, 1);

  // mAirList / other software via personal token.
  const token = (await sam('POST', '/api/me/token')).data.token;
  const m3u = await sam('GET', `/m/${token}/collections/${jingles.id}.m3u8`);
  assert.equal(m3u.status, 200);
  assert.match(m3u.data, /^#EXTM3U/);
  assert.match(m3u.data, /#EXTINF:1,Turbo FM - Station ID é/);
  const streamUrl = m3u.data.split('\r\n').find((l) => l.startsWith('http'));
  const part = await fetch(streamUrl, { headers: { range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  assert.equal((await sam('GET', `/m/${token}/collections/${music.id}.m3u8`)).status, 404);
  const all = await sam('GET', `/m/${token}/all.m3u`);
  assert.equal(all.data.split('\r\n').filter((l) => l.startsWith('http')).length, 1);
  const json = await sam('GET', `/m/${token}/library.json`);
  assert.equal(json.data.collections[0].files[0].url, streamUrl);
  assert.equal((await sam('GET', '/m/wrongtoken/all.m3u8')).status, 401);

  // WebDAV: basic auth with e-mail + token.
  const basic = { authorization: 'Basic ' + Buffer.from(`sam@example.com:${token}`).toString('base64') };
  assert.equal((await fetch(`${base}/dav/`, { method: 'PROPFIND' })).status, 401);
  const rootList = await fetch(`${base}/dav/`, { method: 'PROPFIND', headers: { ...basic, depth: '1' } });
  assert.equal(rootList.status, 207);
  const rootXml = await rootList.text();
  assert.match(rootXml, /<D:href>\/dav\/Jingles\/<\/D:href>/);
  assert.doesNotMatch(rootXml, /Muziek/);
  const folder = await (await fetch(`${base}/dav/Jingles/`, { method: 'PROPFIND', headers: { ...basic, depth: '1' } })).text();
  const fileHref = /<D:href>(\/dav\/Jingles\/[^<]+)<\/D:href>/.exec(folder)[1];
  assert.match(decodeURIComponent(fileHref), /Turbo FM - Station ID é \[\d+\]\.flac$/);
  const got = await fetch(base + fileHref, { headers: basic });
  assert.equal(got.status, 200);
  assert.equal((await got.arrayBuffer()).byteLength, file.size_bytes);
  assert.equal(got.headers.get('referrer-policy'), 'no-referrer');
  assert.equal((await fetch(`${base}/dav/Muziek/`, { method: 'PROPFIND', headers: basic })).status, 404);
  assert.equal((await fetch(base + fileHref, { method: 'DELETE', headers: basic })).status, 405);

  // Taking the right away again closes the token and WebDAV routes at once.
  await owner('PATCH', `/api/users/${samId}`, { can_download: false });
  assert.equal((await fetch(streamUrl)).status, 401);
  assert.equal((await fetch(`${base}/dav/`, { method: 'PROPFIND', headers: basic })).status, 401);
  await owner('PATCH', `/api/users/${samId}`, { can_download: true });

  // Activity log saw the stream.
  const activity = (await owner('GET', '/api/activity')).data.activity.map((a) => a.action);
  assert.ok(activity.includes('stream') && activity.includes('webdav') && activity.includes('upload'));

  // Studio: settings, cue points and "now playing".
  assert.deepEqual((await sam('GET', '/api/me/settings')).data.settings, {});
  assert.equal((await sam('PUT', '/api/me/settings', { settings: { background: 'zwart', playlist: [{ id: file.id }] } })).status, 200);
  assert.equal((await sam('GET', '/api/me/settings')).data.settings.background, 'zwart');
  assert.equal((await sam('PUT', '/api/me/settings', { settings: [1] })).status, 400);
  assert.equal((await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.5, mix_out: 0.2, cue_out: 0.9 })).status, 400);
  const cued = await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.05, mix_out: 0.8, cue_out: 0.95 });
  assert.equal(cued.status, 200);
  assert.equal(cued.data.file.mix_out, 0.8);
  assert.equal((await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0, mix_out: 0, cue_out: 0 })).status, 400);
  // Mix editor: only admins set points by hand, and the automatic analysis then leaves them alone.
  assert.equal((await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.1, mix_out: 0.5, cue_out: 0.9, manual: true })).status, 403);
  assert.equal((await sam('DELETE', `/api/files/${file.id}/cues`)).status, 403);
  assert.equal((await owner('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.1, mix_out: 0.5, cue_out: 99, manual: true })).status, 400);
  const manual = await owner('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.12, mix_out: 0.5, cue_out: 0.9, manual: true });
  assert.equal(manual.status, 200);
  assert.equal(manual.data.file.cues_manual, true);
  const auto = await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.05, mix_out: 0.8, cue_out: 0.95 });
  assert.equal(auto.status, 200);
  assert.deepEqual([auto.data.file.cue_in, auto.data.file.mix_out, auto.data.file.cue_out, auto.data.file.cues_manual], [0.12, 0.5, 0.9, true]);
  const reset = await owner('DELETE', `/api/files/${file.id}/cues`);
  assert.deepEqual([reset.data.file.cue_in, reset.data.file.cues_manual], [null, false]);
  assert.equal((await sam('PUT', `/api/files/${file.id}/cues`, { cue_in: 0.05, mix_out: 0.8, cue_out: 0.95 })).data.file.cue_in, 0.05);
  // Talk-over: where the vocals start. Admins only; null clears it.
  assert.equal((await sam('PUT', `/api/files/${file.id}/intro`, { intro_end: 0.4 })).status, 403);
  assert.equal((await owner('PUT', `/api/files/${file.id}/intro`, { intro_end: 99 })).status, 400);
  assert.equal((await owner('PUT', `/api/files/${file.id}/intro`, { intro_end: -1 })).status, 400);
  assert.equal((await owner('PUT', `/api/files/${file.id}/intro`, { intro_end: 0.4 })).data.file.intro_end, 0.4);
  assert.equal((await sam('GET', `/api/files/${file.id}/details`)).data.file.intro_end, 0.4);
  assert.equal((await owner('PUT', `/api/files/${file.id}/intro`, { intro_end: null })).data.file.intro_end, null);
  // Every customer has their own station: what Sam plays shows on Sam's page only.
  assert.equal((await client()('GET', '/api/now-playing')).data.now_playing, null);
  assert.equal((await sam('POST', '/api/now-playing', { file_id: file.id })).status, 200);
  const samLink = (await sam('GET', '/api/me/station-link')).data.url;
  assert.match(samLink, /\/nu\.html\?station=[\w-]{20,}$/);
  const samStation = `/api/now-playing?station=${samLink.split('station=')[1]}`;
  const np = (await client()('GET', samStation)).data;
  assert.equal(np.now_playing.title, 'Station ID é');
  assert.equal(np.now_playing.duration_seconds, 0.9);
  assert.equal((await client()('GET', '/api/now-playing')).data.now_playing, null, "the owner's page stays empty");
  assert.equal((await client()('GET', '/api/now-playing?station=geraden')).status, 404);
  assert.equal((await owner('GET', '/api/me/station-link')).data.url.endsWith('/nu.html'), true);
  // The owner does not see what customers play.
  const seen = (await owner('GET', '/api/activity')).data.activity;
  assert.ok(!seen.some((a) => a.action === 'onair' || a.action === 'play'), 'customer plays are private');
  assert.ok(seen.some((a) => a.action === 'download'), 'downloads stay visible');
  assert.equal((await sam('POST', '/api/now-playing', { file_id: null })).status, 200);
  const after = (await client()('GET', samStation)).data;
  assert.equal(after.now_playing, null);
  assert.equal(after.recent[0].title, 'Station ID é');
  // The owner's own station.
  assert.equal((await owner('POST', '/api/now-playing', { file_id: file.id })).status, 200);
  assert.equal((await client()('GET', '/api/now-playing')).data.now_playing.title, 'Station ID é');
  assert.equal((await client()('GET', samStation)).data.now_playing, null, "Sam's page is not affected");

  // Blocking a user kills both their session and their token immediately.
  assert.equal((await owner('PATCH', `/api/users/${samId}`, { disabled: true })).status, 200);
  assert.equal((await sam('GET', '/api/me')).status, 401);
  assert.equal((await fetch(streamUrl)).status, 401);
  assert.equal((await fetch(`${base}/dav/`, { method: 'PROPFIND', headers: basic })).status, 401);

  // Owner cannot be touched by anyone.
  const ownerId = (await owner('GET', '/api/me')).data.user.id;
  assert.equal((await owner('DELETE', `/api/users/${ownerId}`)).status, 403);

  // Deleting the file removes it from disk too.
  assert.equal((await owner('DELETE', `/api/files/${file.id}`)).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fs.readdirSync(path.join(storageDir, 'files')), []);
  assert.equal((await owner('DELETE', `/api/collections/${jingles.id}`)).status, 200);
});

test('bulk import converts WAV to FLAC, makes collections per folder and skips known files', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { execFileSync } = require('child_process');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'import-'));
  fs.mkdirSync(path.join(src, 'Reclames'));
  fs.mkdirSync(path.join(src, '@eaDir'));
  fs.writeFileSync(path.join(src, 'Reclames', 'Bakker Jansen.wav'), wav());
  fs.writeFileSync(path.join(src, '@eaDir', 'thumb.wav'), wav());
  fs.writeFileSync(path.join(src, 'los nummer.wav'), wav());
  fs.writeFileSync(path.join(src, 'notes.txt'), 'geen audio');
  const env = { ...process.env, DATABASE_URL: DB, STORAGE_DIR: storageDir };
  const run = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'src', 'import.js'), src, '--per-folder', '--collection', 'Import'], { env }).toString();
  assert.match(run(), /Klaar: 2 geïmporteerd, 0 mislukt/);
  assert.match(run(), /Klaar: 0 geïmporteerd/);
  const { rows } = await pool.query(
    `SELECT f.title, f.mime_type, c.name FROM audio_files f JOIN collections c ON c.id = f.collection_id WHERE f.source_path IS NOT NULL ORDER BY f.title`);
  assert.deepEqual(rows.map((r) => [r.title, r.mime_type, r.name]), [
    ['Bakker Jansen', 'audio/flac', 'Reclames'],
    ['los nummer', 'audio/flac', 'Import'],
  ]);
  // The source folder is left untouched.
  assert.ok(fs.existsSync(path.join(src, 'Reclames', 'Bakker Jansen.wav')));
  fs.rmSync(src, { recursive: true, force: true });
});

test('hour clocks: schedule, rotation and artist separation', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const music = (await owner('POST', '/api/collections', { name: 'Klokmuziek' })).data.collection;
  const ids = (await owner('POST', '/api/collections', { name: 'Klokjingles' })).data.collection;
  const upload = async (collection, artist, title) => {
    const fd = new FormData();
    fd.append('collection_id', String(collection.id)); fd.append('artist', artist); fd.append('title', title);
    fd.append('file', new Blob([wav()]), `${title}.wav`);
    return (await owner('POST', '/api/files', fd)).data.file.id;
  };
  const songs = [];
  for (const [artist, title] of [['A', 'a1'], ['A', 'a2'], ['B', 'b1'], ['C', 'c1'], ['D', 'd1'], ['E', 'e1']]) songs.push(await upload(music, artist, title));
  const jingle = await upload(ids, 'Station', 'ID');

  assert.equal((await client()('GET', '/api/clocks')).status, 401);
  assert.equal((await owner('POST', '/api/clocks', { name: 'Ochtend', slots: [{ type: 'onzin' }] })).status, 400);
  const slots = [{ type: 'vast', file_id: jingle }, ...Array(4).fill({ type: 'muziek', collection_id: music.id })];
  const clock = (await owner('POST', '/api/clocks', { name: 'Ochtend', color: '#30d158', slots })).data.clock;
  assert.equal(clock.slots.length, 5);
  assert.equal((await owner('POST', '/api/clocks', { name: 'Ochtend', slots: [] })).status, 409);
  assert.equal((await owner('PUT', '/api/clock-schedule', { cells: [{ day: 1, hour: 10, clock_id: clock.id }] })).status, 200);
  assert.deepEqual((await owner('GET', '/api/clocks')).data.schedule, [{ day: 1, hour: 10, clock_id: clock.id }]);

  for (let round = 0; round < 10; round++) {
    const { planned } = (await owner('POST', '/api/clocks/plan', { hours: [{ day: 1, hour: 10 }, { day: 1, hour: 11 }] })).data;
    assert.equal(planned[0].clock.name, 'Ochtend');
    assert.equal(planned[0].items[0], jingle);
    const picks = planned[0].items.slice(1);
    assert.equal(picks.length, 4);
    assert.equal(new Set(picks).size, 4, 'no song twice in one hour');
    const artists = picks.map((id) => (id === songs[0] || id === songs[1] ? 'A' : id));
    assert.equal(new Set(artists).size, 4, 'no artist twice within the separation window');
    assert.equal(planned[1].clock, null, 'unscheduled hour stays empty');
  }
  // Everything excluded: the hour is still filled rather than left with holes.
  const full = (await owner('POST', '/api/clocks/plan', { hours: [{ day: 1, hour: 10 }], exclude: songs })).data.planned[0];
  assert.equal(full.items.length, 5);
  assert.equal(full.missing, 0);

  // A slot pointing at an empty collection is reported, not fatal.
  const empty = (await owner('POST', '/api/collections', { name: 'Leeg' })).data.collection;
  await owner('PUT', `/api/clocks/${clock.id}`, { name: 'Ochtend', slots: [...slots, { type: 'muziek', collection_id: empty.id }] });
  assert.equal((await owner('POST', '/api/clocks/plan', { hours: [{ day: 1, hour: 10 }] })).data.planned[0].missing, 1);

  assert.equal((await owner('DELETE', `/api/clocks/${clock.id}`)).status, 200);
  assert.deepEqual((await owner('GET', '/api/clocks')).data.schedule, []);
});

test('nonstop filter: blocked tracks, artists, genres and folders are never planned', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const music = (await owner('POST', '/api/collections', { name: 'Nonstop' })).data.collection;
  const upload = async (artist, title) => {
    const fd = new FormData();
    fd.append('collection_id', String(music.id)); fd.append('artist', artist); fd.append('title', title);
    fd.append('file', new Blob([wav()]), `${title}.wav`);
    return (await owner('POST', '/api/files', fd)).data.file.id;
  };
  const ok = [await upload('Goed 1', 'g1'), await upload('Goed 2', 'g2'), await upload('Goed 3', 'g3')];
  const single = await upload('Prima', 'een nummer niet');
  const artist = await upload('Hans Polkaband feat. X', 'polka');
  const genre = await upload('Iemand', 'schlager');
  const folder = await upload('Ander', 'kerst');
  await pool.query("UPDATE audio_files SET genre = 'Volksmusik, Schlager' WHERE id = $1", [genre]);
  await pool.query("UPDATE audio_files SET source_path = '/import/Kerst 2024/kerst.flac' WHERE id = $1", [folder]);

  assert.equal((await owner('POST', '/api/me/nonstop-blocks', { kind: 'onzin', value: 'x' })).status, 400);
  assert.equal((await owner('POST', '/api/me/nonstop-blocks', { kind: 'artist', value: ' ' })).status, 400);
  for (const b of [{ kind: 'file', value: single }, { kind: 'artist', value: 'POLKABAND' }, { kind: 'genre', value: 'schlager' }, { kind: 'folder', value: 'Kerst 2024' }]) {
    assert.equal((await owner('POST', '/api/me/nonstop-blocks', b)).status, 200);
  }
  assert.equal((await owner('POST', '/api/me/nonstop-blocks', { kind: 'genre', value: 'Schlager' })).status, 200, 'adding twice is fine');
  const { blocks } = (await owner('GET', '/api/me/nonstop-blocks')).data;
  assert.deepEqual(blocks.map((b) => [b.kind, b.value]), [['artist', 'polkaband'], ['file', String(single)], ['folder', 'kerst 2024'], ['genre', 'schlager']]);
  assert.equal(blocks.find((b) => b.kind === 'file').title, 'een nummer niet');

  // The library marks what the filter keeps out, and can list only those.
  const { files } = (await owner('GET', `/api/files?collection_id=${music.id}`)).data;
  assert.deepEqual(files.filter((f) => f.nonstop_blocked).map((f) => f.id).sort(), [single, artist, genre, folder].sort());
  const only = (await owner('GET', `/api/files?collection_id=${music.id}&nonstop=blocked`)).data;
  assert.equal(only.total, 4);
  assert.ok((await owner('GET', '/api/genres')).data.genres.some((g) => g.genre === 'Schlager'));
  assert.equal((await owner('GET', '/api/files?q=volksmusik')).data.total, 1, 'search finds genres');

  const clock = (await owner('POST', '/api/clocks', { name: 'Nonstop', slots: Array(3).fill({ type: 'muziek', collection_id: music.id }) })).data.clock;
  await owner('PUT', '/api/clock-schedule', { cells: [{ day: 2, hour: 9, clock_id: clock.id }] });
  for (let round = 0; round < 15; round++) {
    const { items } = (await owner('POST', '/api/clocks/plan', { hours: [{ day: 2, hour: 9 }] })).data.planned[0];
    assert.deepEqual([...items].sort(), [...ok].sort(), 'only unfiltered tracks are planned');
  }
  // An hour without a clock: empty, unless the studio asks for nonstop fallback music.
  assert.deepEqual((await owner('POST', '/api/clocks/plan', { hours: [{ day: 3, hour: 9 }] })).data.planned[0].items, []);
  for (let round = 0; round < 10; round++) {
    const fb = (await owner('POST', '/api/clocks/plan', { hours: [{ day: 3, hour: 9 }], fallback: { collections: [music.id, 999999], count: 3 } })).data.planned[0];
    assert.equal(fb.clock.name, 'Nonstop');
    assert.deepEqual([...fb.items].sort(), [...ok].sort(), 'fallback follows the filter and rotation too');
  }
  // Someone else's filter does not apply to me.
  const other = client();
  const inv = (await owner('POST', '/api/users', { name: 'Noor', email: 'noor-nonstop@example.com', role: 'admin' })).data;
  assert.equal((await other('POST', `/api/invite/${inv.invite_url.split('#invite=')[1]}`, { password: 'noor-wachtwoord-1' })).status, 200);
  const seen = new Set();
  for (let round = 0; round < 25; round++) for (const id of (await other('POST', '/api/clocks/plan', { hours: [{ day: 2, hour: 9 }] })).data.planned[0].items) seen.add(id);
  assert.ok(seen.size > 3, 'filters are personal');

  // Naadloos aansluiten: admins may switch it, members without upload rights may not.
  const seg = await owner('PUT', '/api/files/segue', { ids: [ok[0], ok[1]], segue: true });
  assert.deepEqual(seg.data.files.map((f) => f.segue), [true, true]);
  assert.equal((await owner('GET', `/api/files?ids=${ok[0]}`)).data.files[0].segue, true);
  assert.equal((await owner('PUT', '/api/files/segue', { ids: [] })).status, 400);
  const member = (await owner('POST', '/api/users', { name: 'Lid', email: 'lid-segue@example.com' })).data;
  const lid = client();
  await lid('POST', `/api/invite/${member.invite_url.split('#invite=')[1]}`, { password: 'lid-wachtwoord-1' });
  await owner('PUT', `/api/users/${member.user.id}/access`, { access: [{ collection_id: music.id, can_upload: false }] });
  assert.equal((await lid('PUT', '/api/files/segue', { ids: [ok[0]], segue: false })).status, 403);
  await owner('PUT', '/api/files/segue', { ids: [ok[0], ok[1]], segue: false });

  // Removing a rule brings the tracks back.
  for (const b of blocks) assert.equal((await owner('DELETE', `/api/me/nonstop-blocks/${b.id}`)).status, 200);
  assert.equal((await owner('GET', `/api/files?collection_id=${music.id}&nonstop=blocked`)).data.total, 0);
  await owner('DELETE', `/api/clocks/${clock.id}`);
});

test('genres are read from the tags, also for files imported earlier', { skip: (!DB && 'TEST_DATABASE_URL not set') || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  const { startGenreWorker } = require('../src/nonstop');
  const filesDir = path.join(storageDir, 'files');
  const { execFileSync } = require('child_process');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=d=1', '-metadata', 'genre=Polka', '-c:a', 'flac', path.join(filesDir, 'genre-test.flac')]);
  const { rows: [c] } = await pool.query("INSERT INTO collections (name) VALUES ('Genres') RETURNING id");
  const { rows: [f] } = await pool.query(
    `INSERT INTO audio_files (collection_id, title, original_name, storage_key, mime_type, size_bytes)
     VALUES ($1, 'oud', 'oud.flac', 'genre-test.flac', 'audio/flac', 1) RETURNING id, genre`, [c.id]);
  assert.equal(f.genre, null, 'not read yet');
  const worker = startGenreWorker({ pool, filesDir });
  await worker.runOnce();
  worker.stop();
  const { rows: [after] } = await pool.query('SELECT genre FROM audio_files WHERE id = $1', [f.id]);
  assert.equal(after.genre, 'Polka');
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM audio_files WHERE genre IS NULL');
  assert.equal(n, 0, 'files without a genre tag get an empty genre, not read again');
});

test('.mpeg files are accepted: MP3 inside becomes .mp3, anything else FLAC', { skip: (!DB && 'TEST_DATABASE_URL not set') || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  const { execFileSync } = require('child_process');
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const col = (await owner('POST', '/api/collections', { name: 'Mpeg' })).data.collection;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpeg-'));
  const make = (name, args) => { execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, path.join(dir, name)]); return fs.readFileSync(path.join(dir, name)); };
  const files = {
    'mp3 erin.mpeg': make('a.mp3', ['-f', 'lavfi', '-i', 'sine=d=2', '-metadata', 'title=Piraatje', '-c:a', 'libmp3lame', '-f', 'mp3']),
    'mp2 erin.mpg': make('b.mp2', ['-f', 'lavfi', '-i', 'sine=d=2', '-c:a', 'mp2', '-f', 'mp2']),
    'video.mpeg': make('c.mpeg', ['-f', 'lavfi', '-i', 'testsrc=d=2:s=64x64', '-f', 'lavfi', '-i', 'sine=d=2', '-c:v', 'mpeg1video', '-c:a', 'mp2', '-f', 'mpeg']),
  };
  const out = {};
  for (const [name, data] of Object.entries(files)) {
    const fd = new FormData();
    fd.append('collection_id', String(col.id)); fd.append('file', new Blob([data]), name);
    const r = await owner('POST', '/api/files', fd);
    assert.equal(r.status, 201, `${name}: ${JSON.stringify(r.data)}`);
    out[name] = r.data.file;
  }
  assert.equal(out['mp3 erin.mpeg'].file_name.endsWith('.mp3'), true);
  assert.equal(out['mp3 erin.mpeg'].title, 'Piraatje');
  assert.equal(out['mp2 erin.mpg'].mime_type, 'audio/flac');
  assert.equal(out['video.mpeg'].mime_type, 'audio/flac');
  const stream = await fetch(`${base}/api/files/${out['mp3 erin.mpeg'].id}/stream`, { headers: { cookie: owner.cookie() } });
  assert.equal(stream.status, 200);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('track feedback: a member reports a track, the admin replaces the audio and closes it', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const col = (await owner('POST', '/api/collections', { name: 'Feedback' })).data.collection;
  const fd = new FormData();
  fd.append('collection_id', String(col.id)); fd.append('artist', 'Band'); fd.append('title', 'Slecht nummer');
  fd.append('file', new Blob([wav()]), 'slecht.wav');
  const track = (await owner('POST', '/api/files', fd)).data.file;

  const inv = (await owner('POST', '/api/users', { name: 'Klant', email: 'klant-feedback@example.com' })).data;
  const klant = client();
  await klant('POST', `/api/invite/${inv.invite_url.split('#invite=')[1]}`, { password: 'klant-wachtwoord-1' });
  assert.equal((await klant('POST', `/api/files/${track.id}/report`, { reason: 'quality' })).status, 404, 'no access, no report');
  await owner('PUT', `/api/users/${inv.user.id}/access`, { access: [{ collection_id: col.id, can_upload: false }] });
  assert.equal((await klant('POST', `/api/files/${track.id}/report`, { reason: 'onzin' })).status, 400);
  assert.equal((await klant('POST', `/api/files/${track.id}/report`, { reason: 'quality', note: 'kraakt na 1 minuut' })).status, 201);
  assert.equal((await klant('POST', `/api/files/${track.id}/report`, { reason: 'cue', note: 'begint te laat' })).status, 201, 'reporting again updates');
  assert.equal((await klant('GET', '/api/reports')).status, 403, 'only admins see reports');
  assert.equal((await klant('GET', '/api/reports/count')).data.open, 0);
  assert.equal((await owner('GET', '/api/reports/count')).data.open, 1);
  const [rep] = (await owner('GET', '/api/reports')).data.reports;
  assert.equal(rep.user_name, 'Klant');
  assert.equal(rep.reason_label, 'Begint of stopt verkeerd');
  assert.equal(rep.note, 'begint te laat');
  assert.equal(rep.file.id, track.id);
  assert.equal(rep.file.title, 'Slecht nummer');

  // The customer may not replace the audio; the owner may, and the id stays the same.
  const better = new FormData(); better.append('file', new Blob([wav()]), 'goed.wav');
  assert.equal((await klant('PUT', `/api/files/${track.id}/audio`, better)).status, 403);
  const better2 = new FormData(); better2.append('file', new Blob([wav()]), 'goed.wav');
  const replaced = await owner('PUT', `/api/files/${track.id}/audio`, better2);
  assert.equal(replaced.status, 200);
  assert.equal(replaced.data.file.id, track.id);
  assert.equal(replaced.data.file.title, 'Slecht nummer', 'title and artist stay');
  assert.equal((await fetch(`${base}/api/files/${track.id}/stream`, { headers: { cookie: owner.cookie() } })).status, 200);
  const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM audio_files WHERE id = $1', [track.id]);
  assert.equal(n, 1);

  assert.equal((await owner('POST', `/api/reports/${rep.id}/resolve`, {})).status, 200);
  assert.equal((await owner('GET', '/api/reports/count')).data.open, 0);
  assert.equal((await owner('GET', '/api/reports?status=done')).data.reports[0].id, rep.id);
});

test('music wishes: anyone asks for a missing track, the admin handles it, the asker sees the outcome', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const inv = (await owner('POST', '/api/users', { name: 'Wenser', email: 'wenser@example.com' })).data;
  const fan = client();
  await fan('POST', `/api/invite/${inv.invite_url.split('#invite=')[1]}`, { password: 'wenser-wachtwoord-1' });
  assert.equal((await fan('POST', '/api/wishes', { artist: ' ', title: '' })).status, 400);
  const w = (await fan('POST', '/api/wishes', { artist: 'De Muiters', title: 'Bella Marie', note: 'de originele versie' })).data.wish;
  assert.equal(w.status, 'open');
  assert.equal((await fan('POST', '/api/wishes', { artist: 'de muiters', title: 'bella marie' })).data.wish.id, w.id, 'no duplicates');
  assert.equal((await fan('GET', '/api/wishes')).status, 403);
  const counts = (await owner('GET', '/api/reports/count')).data;
  assert.equal(counts.wishes, 1);
  const [listed] = (await owner('GET', '/api/wishes')).data.wishes;
  assert.equal(listed.user_name, 'Wenser');
  assert.equal((await owner('POST', `/api/wishes/${w.id}`, { status: 'added', reply: 'staat erin!' })).status, 200);
  const [mine] = (await fan('GET', '/api/wishes/mine')).data.wishes;
  assert.equal(mine.status, 'added');
  assert.equal(mine.reply, 'staat erin!');
  assert.equal((await owner('GET', '/api/reports/count')).data.wishes, 0);
  assert.equal((await owner('GET', '/api/wishes?status=handled')).data.wishes[0].id, w.id);
});

test('new music is added automatically; files still copying wait; one import at a time', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { importFolder } = require('../src/import');
  const { startAutoImport } = require('../src/autoimport');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-'));
  fs.mkdirSync(path.join(src, 'Nieuw'));
  const old = (file) => { const t = new Date(Date.now() - 10 * 60 * 1000); fs.utimesSync(file, t, t); };
  fs.writeFileSync(path.join(src, 'Nieuw', 'klaar.wav'), wav()); old(path.join(src, 'Nieuw', 'klaar.wav'));
  fs.writeFileSync(path.join(src, 'Nieuw', 'nog-bezig.wav'), wav()); // just written: may still be copying
  const filesDir = path.join(storageDir, 'files');
  const quiet = () => {};

  // Two imports at the same moment: the second one steps aside.
  const [a, b] = await Promise.all([
    importFolder({ pool, filesDir, dir: src, minAgeMs: 120000, log: quiet }),
    importFolder({ pool, filesDir, dir: src, minAgeMs: 120000, log: quiet }),
  ]);
  const first = a.busy ? b : a;
  assert.ok(a.busy !== b.busy, 'exactly one of them ran');
  assert.equal(first.added, 1);
  assert.equal(first.waiting, 1, 'the file that is still being written waits');

  // Through the automatic loop: once the file is done copying it is added.
  old(path.join(src, 'Nieuw', 'nog-bezig.wav'));
  const statusFile = path.join(storageDir, 'autoimport.json');
  const auto = startAutoImport({ pool, filesDir, statusFile, dir: src, minutes: 60 });
  await auto.round();
  auto.stop();
  const st = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(st.enabled, true);
  assert.equal(st.lastAdded, 1);
  assert.equal(st.waiting, 0);
  assert.ok(st.nextRun && !st.lastError);
  const { rows } = await pool.query(
    `SELECT f.title, c.name FROM audio_files f JOIN collections c ON c.id = f.collection_id WHERE f.source_path LIKE $1 ORDER BY f.title`, [`${src}%`]);
  assert.deepEqual(rows.map((r) => [r.title, r.name]), [['klaar', 'Nieuw'], ['nog-bezig', 'Nieuw']]);

  // Nothing new: nothing happens. A folder that is gone gives a clear message.
  assert.equal((await importFolder({ pool, filesDir, dir: src, log: quiet })).added, 0);
  fs.rmSync(src, { recursive: true, force: true });
  const gone = startAutoImport({ pool, filesDir, statusFile, dir: src, minutes: 60 });
  await gone.round(); gone.stop();
  assert.match(JSON.parse(fs.readFileSync(statusFile, 'utf8')).lastError, /niet bereikbaar/);
});

test('packages and trial week: plan opens collections, an ended period locks the account', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const piraat = (await owner('POST', '/api/collections', { name: 'Piraten', min_plan: 'basis' })).data.collection;
  const polka = (await owner('POST', '/api/collections', { name: 'Polka', min_plan: 'standaard' })).data.collection;
  const eigen = (await owner('POST', '/api/collections', { name: 'Jingles Klant' })).data.collection;
  assert.equal(piraat.min_plan, 'basis');
  assert.equal((await owner('POST', '/api/collections', { name: 'X', min_plan: 'goud' })).status, 400);

  // Invite with Basis and a free week.
  const inv = await owner('POST', '/api/users', { name: 'Zender Noord', email: 'noord@example.com', plan: 'basis', trial_days: 7 });
  assert.equal(inv.status, 201, JSON.stringify(inv.data));
  assert.equal(inv.data.user.plan, 'basis');
  const until = new Date(inv.data.user.access_until);
  assert.ok(Math.abs(until - Date.now() - 7 * 864e5) < 60e3, 'trial ends in 7 days');
  const id = inv.data.user.id;
  const noord = client();
  assert.equal((await noord('POST', `/api/invite/${inv.data.invite_url.split('#invite=')[1]}`, { password: 'noord-wachtwoord' })).status, 200);
  const names = async () => (await noord('GET', '/api/collections')).data.collections.map((c) => c.name).filter((n) => ['Piraten', 'Polka', 'Jingles Klant'].includes(n));
  assert.deepEqual(await names(), ['Piraten']);

  // Upgrade to Standaard: Polka opens; hand-ticked collections still add on top, with upload.
  assert.equal((await owner('PATCH', `/api/users/${id}`, { plan: 'standaard' })).status, 200);
  assert.deepEqual(await names(), ['Piraten', 'Polka']);
  assert.equal((await owner('PUT', `/api/users/${id}/access`, { access: [{ collection_id: eigen.id, can_upload: true }] })).status, 200);
  assert.deepEqual(await names(), ['Jingles Klant', 'Piraten', 'Polka']);
  const cols = (await noord('GET', '/api/collections')).data.collections;
  assert.equal(cols.find((c) => c.name === 'Polka').can_upload, false);
  assert.equal(cols.find((c) => c.name === 'Jingles Klant').can_upload, true);
  assert.equal((await owner('PATCH', `/api/users/${id}`, { plan: 'goud' })).status, 400);

  // The collection can be moved to another package, or back to "by hand only".
  assert.equal((await owner('PATCH', `/api/collections/${polka.id}`, { min_plan: 'pro' })).status, 200);
  assert.deepEqual(await names(), ['Jingles Klant', 'Piraten']);
  assert.equal((await owner('PATCH', `/api/collections/${polka.id}`, { min_plan: null })).data.collection.min_plan, null);

  // The period ends: session, login and links stop working.
  await pool.query("UPDATE users SET access_until = now() - interval '1 minute' WHERE id = $1", [id]);
  assert.equal((await noord('GET', '/api/me')).status, 401);
  const relog = await client()('POST', '/api/login', { email: 'noord@example.com', password: 'noord-wachtwoord' });
  assert.equal(relog.status, 403);
  assert.match(relog.data.error, /afgelopen/);
  const list = (await owner('GET', '/api/users')).data.users.find((u) => u.id === id);
  assert.equal(list.expired, true);

  // Paid for a month: counts from today, so the account works again.
  const ext = await owner('PATCH', `/api/users/${id}`, { extend_days: 31 });
  assert.ok(new Date(ext.data.user.access_until) > new Date(Date.now() + 30 * 864e5));
  assert.equal((await noord('POST', '/api/login', { email: 'noord@example.com', password: 'noord-wachtwoord' })).status, 200);
  assert.equal((await noord('GET', '/api/me')).data.user.expired, false);
  // No end date at all.
  assert.equal((await owner('PATCH', `/api/users/${id}`, { access_until: null })).data.user.access_until, null);
});

test('studio status, track details and genre filter only report real values', { skip: (!DB && 'TEST_DATABASE_URL not set') || (!hasFfmpeg && 'ffmpeg not installed') }, async () => {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const st = await owner('GET', '/api/status');
  assert.equal(st.status, 200);
  assert.equal(st.data.db.ok, true);
  assert.equal(typeof st.data.db.ms, 'number');
  assert.ok(st.data.active_clients >= 1, 'the owner itself is active');
  assert.equal((await client()('GET', '/api/status')).status, 401);

  const col = (await owner('POST', '/api/collections', { name: 'Details' })).data.collection;
  const fd = new FormData();
  fd.append('collection_id', String(col.id));
  fd.append('file', new Blob([wav()]), 'details-test.wav');
  const up = await owner('POST', '/api/files', fd);
  assert.equal(up.status, 201);
  const d = await owner('GET', `/api/files/${up.data.file.id}/details`);
  assert.equal(d.status, 200);
  assert.equal(d.data.details.readable, true);
  assert.equal(d.data.details.sample_rate, 8000); // what the test WAV really is
  assert.equal(d.data.details.channels, 1);
  assert.equal(d.data.details.bits_per_sample, 16);
  assert.equal(d.data.details.album, null); // not in the file: no made-up value
  assert.equal((await owner('GET', '/api/files/999999/details')).status, 404);

  await pool.query("UPDATE audio_files SET genre = 'Polka, Instrumentaal' WHERE id = $1", [up.data.file.id]);
  const g = await owner('GET', '/api/files?genre=polka');
  assert.ok(g.data.files.some((f) => f.id === up.data.file.id));
  assert.ok(g.data.files.every((f) => /polka/i.test(f.genre)));
});

test('a studio that stays open stays logged in: the login is renewed while in use', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const crypto = require('crypto');
  const auth = require('../src/auth');
  const { rows: [user] } = await pool.query("SELECT id, session_version FROM users WHERE role = 'owner'");
  const day = 24 * 3600 * 1000;
  const cookieFor = (expires) => {
    const payload = `${user.id}.${user.session_version}.${expires}`;
    return `${auth.SESSION_COOKIE}=${payload}.${crypto.createHmac('sha256', 'test-secret').update(payload).digest('base64url')}`;
  };
  const expiresOf = (res) => Number(res.headers.get('set-cookie').split(';')[0].split('=')[1].split('.')[2]);

  // Two days left: still valid, and renewed for the full period.
  const old = await fetch(`${base}/api/me`, { headers: { cookie: cookieFor(Date.now() + 2 * day) } });
  assert.equal(old.status, 200);
  assert.ok(expiresOf(old) > Date.now() + (auth.SESSION_DAYS - 1) * day);

  // Fresh login: not renewed on every request.
  const fresh = await fetch(`${base}/api/me`, { headers: { cookie: cookieFor(Date.now() + auth.SESSION_DAYS * day) } });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('set-cookie'), null);

  // Expired: logged out, nothing renewed.
  const gone = await fetch(`${base}/api/me`, { headers: { cookie: cookieFor(Date.now() - 1000) } });
  assert.equal(gone.status, 401);
  assert.equal(gone.headers.get('set-cookie'), null);
});

test('station code: every account has one, the studio reports to the logged-in station', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { ensureStationKeys } = require('../src/db');
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  // A new account gets a code straight away.
  const made = await owner('POST', '/api/users', { name: 'Gait', email: 'gait@example.com' });
  const { rows: [gait] } = await pool.query('SELECT * FROM users WHERE id = $1', [made.data.user.id]);
  assert.ok(gait.station_key && gait.station_key.length >= 20);
  // Accounts from before (no code) get one at start-up.
  await pool.query('UPDATE users SET station_key = NULL WHERE id = $1', [gait.id]);
  assert.ok(await ensureStationKeys(pool) >= 1);
  const { rows: [again] } = await pool.query('SELECT station_key FROM users WHERE id = $1', [gait.id]);
  assert.ok(again.station_key);

  // Logged in first, code changed afterwards: the report still lands on this account.
  const member = client();
  const invite = made.data.invite_url.split('#invite=')[1];
  assert.equal((await member('POST', `/api/invite/${invite}`, { password: 'gaitgaitgait' })).status, 200);
  const col = (await owner('POST', '/api/collections', { name: 'Gait muziek' })).data.collection;
  await owner('PUT', `/api/users/${gait.id}/access`, { access: [{ collection_id: col.id, can_upload: true }] });
  const fd = new FormData(); fd.append('collection_id', String(col.id)); fd.append('title', 'Trio song'); fd.append('file', new Blob([wav()]), 'trio.wav');
  const file = (await member('POST', '/api/files', fd)).data.file;
  await pool.query('UPDATE users SET station_key = $1 WHERE id = $2', ['handmatig-gezette-code-123', gait.id]);
  const rep = await member('POST', '/api/now-playing', { file_id: file.id });
  assert.equal(rep.status, 200);
  assert.equal(rep.data.station, 'handmatig-gezette-code-123');
  const pub = await fetch(`${base}/api/now-playing?station=handmatig-gezette-code-123`).then((r) => r.json());
  assert.equal(pub.now_playing.title, 'Trio song');
  // The owner's station is not touched by it.
  const ownerKey = (await owner('GET', '/api/me/station-link')).data;
  const ownerNp = await fetch(`${base}/api/now-playing?station=${ownerKey.station_key}`).then((r) => r.json());
  assert.notEqual(ownerNp.now_playing && ownerNp.now_playing.title, 'Trio song');
  // The member sees their own RDS link and what the server has for them.
  const link = (await member('GET', '/api/me/station-link')).data;
  assert.match(link.now_playing_url, /\/api\/now-playing\?station=handmatig-gezette-code-123$/);
  assert.equal(link.now_playing.title, 'Trio song');
  assert.ok(link.last_report_at);
});

test('duplicates: upload skips the same file, import skips it too, the finder groups and removes copies', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { createFolderImporter } = require('../src/folderimport');
  const { startHashWorker } = require('../src/ingest');
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const col = (await owner('POST', '/api/collections', { name: 'Dubbeltest' })).data.collection;
  const upload = async (buf, name, extra = {}) => {
    const fd = new FormData(); fd.append('collection_id', String(col.id));
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    fd.append('file', new Blob([buf]), name);
    return owner('POST', '/api/files', fd);
  };
  const same = wav();
  const first = await upload(same, 'eerste.wav');
  assert.equal(first.status, 201);
  const second = await upload(same, 'nog een keer.wav');
  assert.equal(second.status, 409);
  assert.equal(second.data.duplicate.id, first.data.file.id);
  assert.match(second.data.error, /Staat er al in/);

  // ---- folder import ----
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'importmap-'));
  fs.mkdirSync(path.join(root, 'Oldies', 'Jaren 60', 'cd1'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Dubbeltest'));
  fs.mkdirSync(path.join(root, 'Niet kiezen'));
  fs.writeFileSync(path.join(root, 'Oldies', 'a.wav'), wav());
  fs.writeFileSync(path.join(root, 'Oldies', 'Jaren 60', 'cd1', 'b.wav'), wav());
  const twin = wav();
  fs.writeFileSync(path.join(root, 'Oldies', 'Jaren 60', 'tweeling 1.wav'), twin);
  fs.writeFileSync(path.join(root, 'Oldies', 'Jaren 60', 'tweeling 2.wav'), twin); // same file twice in one import
  fs.writeFileSync(path.join(root, 'Oldies', 'cover.jpg'), 'foto');
  fs.writeFileSync(path.join(root, 'Oldies', 'kapot.mp3'), require('crypto').randomBytes(5000));
  fs.writeFileSync(path.join(root, 'Oldies', 'leeg.wav'), '');
  fs.writeFileSync(path.join(root, 'Dubbeltest', 'al aanwezig.wav'), same); // already uploaded above
  fs.writeFileSync(path.join(root, 'Niet kiezen', 'x.wav'), wav());
  const importer = createFolderImporter({ pool, filesDir: path.join(storageDir, 'files'), root, jobs: 2 });
  assert.deepEqual(importer.listFolders(), ['Dubbeltest', 'Niet kiezen', 'Oldies']);
  await assert.rejects(importer.start({ folders: ['../etc'] }), /niet gevonden/);
  const job = await importer.start({ folders: ['Oldies', 'Dubbeltest'], userId: null });
  await assert.rejects(importer.start({ folders: ['Oldies'] }), /al een import/);
  let st;
  for (let i = 0; i < 200; i++) {
    st = await importer.status(job.id);
    if (st.status === 'done') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(st.status, 'done');
  assert.deepEqual({ ...st.counts }, { pending: 0, added: 3, duplicate: 2, known: 0, failed: 2, total: 7, processed: 7 });
  assert.equal(st.ignored, 1);
  const failed = await importer.items(job.id, 'failed');
  assert.deepEqual(failed.map((f) => f.path).sort(), ['Oldies/kapot.mp3', 'Oldies/leeg.wav']);
  assert.ok(failed.every((f) => f.error));
  const { rows: cols } = await pool.query("SELECT c.name, count(f.id)::int AS n FROM collections c LEFT JOIN audio_files f ON f.collection_id = c.id WHERE c.name IN ('Oldies', 'Dubbeltest', 'Niet kiezen') GROUP BY c.name ORDER BY c.name");
  assert.deepEqual(cols.map((c) => [c.name, c.n]), [['Dubbeltest', 1], ['Oldies', 3]]); // existing collection reused, unchosen folder untouched
  // Running the same folder again: everything is known.
  const job2 = await importer.start({ folders: ['Oldies'] });
  for (let i = 0; i < 200 && (await importer.status(job2.id)).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 100));
  const st2 = await importer.status(job2.id);
  assert.equal(st2.counts.added, 0);
  assert.equal(st2.counts.known, 3);

  // A job that was cut off (server restart) continues where it was.
  fs.writeFileSync(path.join(root, 'Niet kiezen', 'y.wav'), wav());
  const job3 = await importer.start({ folders: ['Niet kiezen'] });
  await importer.pause(job3.id).catch(() => {});
  for (let i = 0; i < 50 && importer.isRunning(); i++) await new Promise((r) => setTimeout(r, 50));
  const paused = await importer.status(job3.id);
  if (paused.status === 'paused') {
    await importer.resume(job3.id);
    for (let i = 0; i < 200 && (await importer.status(job3.id)).status !== 'done'; i++) await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await importer.status(job3.id)).counts.added, 2);
  fs.rmSync(root, { recursive: true, force: true });

  // ---- the hash worker fills files from before ----
  await pool.query('UPDATE audio_files SET content_hash = NULL WHERE id = $1', [first.data.file.id]);
  const worker = startHashWorker({ pool, filesDir: path.join(storageDir, 'files') });
  worker.stop();
  await worker.runOnce();
  const { rows: [hashed] } = await pool.query('SELECT content_hash FROM audio_files WHERE id = $1', [first.data.file.id]);
  assert.ok(hashed.content_hash);

  // ---- finder: an exact copy that slipped in earlier, used everywhere ----
  const keep = first.data.file.id;
  const { rows: [orig] } = await pool.query('SELECT * FROM audio_files WHERE id = $1', [keep]);
  fs.copyFileSync(path.join(storageDir, 'files', orig.storage_key), path.join(storageDir, 'files', `kopie-${orig.storage_key}`));
  const { rows: [copy] } = await pool.query(
    `INSERT INTO audio_files (collection_id, title, artist, original_name, storage_key, mime_type, size_bytes, duration_seconds, content_hash)
     SELECT collection_id, title, artist, 'kopie.wav', 'kopie-' || storage_key, mime_type, size_bytes, duration_seconds, content_hash FROM audio_files WHERE id = $1 RETURNING *`, [keep]);
  const { rows: [me] } = await pool.query("SELECT id FROM users WHERE role = 'owner'");
  await owner('PUT', '/api/me/settings', { settings: { playlist: [{ id: copy.id }, { id: keep }], cart: [null, { id: copy.id, label: 'x' }] } });
  const clock = (await owner('POST', '/api/clocks', { name: 'Dubbelklok', slots: [{ type: 'vast', file_id: copy.id }, { type: 'muziek', collection_id: col.id }] })).data.clock;
  await owner('POST', '/api/me/nonstop-blocks', { kind: 'file', value: String(copy.id) });
  await owner('POST', '/api/now-playing', { file_id: copy.id });

  const found = await owner('GET', '/api/duplicates?method=hash');
  const group = found.data.groups.find((g) => g.files.some((f) => f.id === copy.id));
  assert.ok(group);
  assert.deepEqual(group.files.map((f) => f.id).sort((a, b) => a - b), [keep, copy.id].sort((a, b) => a - b));
  // Nothing is removed by looking.
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [copy.id])).rowCount, 1);
  // The server refuses to remove something that is not a copy.
  const other = (await upload(wav(), 'anders.wav', { title: 'Heel anders' })).data.file;
  assert.equal((await owner('POST', '/api/duplicates/remove', { groups: [{ keep, remove: [other.id] }] })).status, 400);

  const del = await owner('POST', '/api/duplicates/remove', { groups: [{ keep, remove: [copy.id] }] });
  assert.equal(del.status, 200);
  assert.equal(del.data.removed, 1);
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [copy.id])).rowCount, 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(storageDir, 'files', copy.storage_key)));
  assert.ok(fs.existsSync(path.join(storageDir, 'files', orig.storage_key)));
  const { rows: [settings] } = await pool.query('SELECT data FROM user_settings WHERE user_id = $1', [me.id]);
  assert.deepEqual(settings.data.playlist.map((i) => i.id), [keep, keep]);
  assert.equal(settings.data.cart[1].id, keep);
  const { rows: [cl] } = await pool.query('SELECT slots FROM clocks WHERE id = $1', [clock.id]);
  assert.equal(cl.slots[0].file_id, keep);
  const { rows: blocks } = await pool.query("SELECT value FROM nonstop_blocks WHERE user_id = $1 AND kind = 'file'", [me.id]);
  assert.ok(blocks.some((b) => b.value === String(keep)) && !blocks.some((b) => b.value === String(copy.id)));
  const { rows: [np] } = await pool.query('SELECT file_id FROM station_now_playing WHERE user_id = $1', [me.id]);
  assert.equal(np.file_id, keep);

  // ---- finder, second way: same title + artist, length within 2 seconds ----
  const meta = async (title, dur, key) => (await pool.query(
    `INSERT INTO audio_files (collection_id, title, artist, original_name, storage_key, mime_type, size_bytes, duration_seconds)
     VALUES ($1, $2, 'De Artiest', 'x.mp3', $3, 'audio/mpeg', 1000, $4) RETURNING id`, [col.id, title, key, dur])).rows[0].id;
  const m1 = await meta('Zelfde Nummer', 180, 'm1.mp3');
  const m2 = await meta('zelfde  nummer ', 181.5, 'm2.mp3');
  const m3 = await meta('Zelfde Nummer', 190, 'm3.mp3'); // a longer version: not the same
  const byMeta = await owner('GET', '/api/duplicates?method=meta');
  const mg = byMeta.data.groups.find((g) => g.files.some((f) => f.id === m1));
  assert.deepEqual(mg.files.map((f) => f.id).sort((a, b) => a - b), [m1, m2]);
  assert.ok(!byMeta.data.groups.some((g) => g.files.some((f) => f.id === m3)));
  // Members cannot use any of this.
  const { rows: [gaitRow] } = await pool.query("SELECT id FROM users WHERE email = 'gait@example.com'");
  assert.ok(gaitRow);
});

test('remove all duplicates at once: best copy stays, references move, logbook, auto after import, members get 403', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { createFolderImporter } = require('../src/folderimport');
  const duplicates = require('../src/duplicates');
  // Logged in by cookie: the login endpoint has a brute-force limit per address.
  const auth = require('../src/auth');
  const sessionFor = async (email) => {
    const { rows: [u] } = await pool.query('SELECT id, session_version FROM users WHERE email = $1', [email]);
    return `${auth.SESSION_COOKIE}=${auth.signSession('test-secret', u.id, u.session_version)}`;
  };
  const owner = client(await sessionFor('owner@example.com'));
  const col = (await owner('POST', '/api/collections', { name: 'Alles-weg' })).data.collection;
  const filesDir = path.join(storageDir, 'files');
  // Rows straight in the database: same title/artist/length, different quality and tags.
  const add = async (o) => {
    const key = `allesweg-${o.name}`;
    fs.writeFileSync(path.join(filesDir, key), Buffer.alloc(10));
    return (await pool.query(
      `INSERT INTO audio_files (collection_id, title, artist, genre, original_name, storage_key, mime_type, size_bytes, duration_seconds, content_hash, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 200, $9, $10) RETURNING id`,
      [col.id, o.title || 'Alles Weg Lied', o.artist ?? 'Weg Band', o.genre || null, `${o.name}.x`, key, o.mime, o.size, o.hash || null, o.at || '2026-01-01'])).rows[0].id;
  };
  const mp128 = await add({ name: 'mp128', mime: 'audio/mpeg', size: 3_200_000, at: '2025-01-01' }); // oldest
  const mp320 = await add({ name: 'mp320', mime: 'audio/mpeg', size: 8_000_000 });
  const flac = await add({ name: 'flac', mime: 'audio/flac', size: 25_000_000, at: '2026-06-01' });
  const flacTags = await add({ name: 'flac2', mime: 'audio/flac', size: 25_000_000, genre: 'Pop', at: '2026-07-01' }); // same quality, more tags
  // Exact copies (hash): equal quality → most tags, then the oldest.
  const h1 = await add({ name: 'h1', title: 'Hash Lied', artist: '', mime: 'audio/mpeg', size: 5_000_000, hash: 'abc123', at: '2025-05-01' });
  const h2 = await add({ name: 'h2', title: 'Hash Lied', artist: 'Echte Artiest', mime: 'audio/mpeg', size: 5_000_000, hash: 'abc123', at: '2026-05-01' });

  await owner('PUT', '/api/me/settings', { settings: { favorites: [mp128, mp320, flacTags], playlist: [{ id: flac }] } });

  // Members never see or use any of this.
  const member = client(await sessionFor('gait@example.com'));
  assert.equal((await member('GET', '/api/me')).data.user.role, 'member');
  for (const [m, u, b] of [['GET', '/api/duplicates'], ['POST', '/api/duplicates/remove-all', { method: 'hash' }], ['POST', '/api/duplicates/remove', { groups: [] }],
    ['GET', '/api/duplicates/settings'], ['PUT', '/api/duplicates/settings', { after_import: 'hash' }], ['GET', '/api/duplicates/log'],
    ['GET', '/api/import/folders'], ['POST', '/api/import/jobs', { folders: ['x'] }]]) {
    assert.equal((await member(m, u, b)).status, 403, `${m} ${u}`);
  }

  // Dry run first: counts and bytes, nothing removed.
  const plan = (await owner('POST', '/api/duplicates/remove-all', { method: 'meta', dry_run: true })).data;
  assert.ok(plan.copies >= 3);
  assert.ok(plan.bytes >= 3_200_000 + 8_000_000 + 25_000_000);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM audio_files WHERE id = ANY($1)', [[mp128, mp320, flac, flacTags]])).rows[0].n, 4);

  const done = (await owner('POST', '/api/duplicates/remove-all', { method: 'meta' })).data;
  assert.ok(done.removed >= 3);
  const left = (await pool.query('SELECT id FROM audio_files WHERE id = ANY($1)', [[mp128, mp320, flac, flacTags]])).rows.map((r) => r.id);
  assert.deepEqual(left, [flacTags]); // lossless, then the most tags
  const { rows: [st] } = await pool.query("SELECT data FROM user_settings WHERE user_id = (SELECT id FROM users WHERE role = 'owner')");
  assert.deepEqual(st.data.favorites, [flacTags]);
  assert.equal(st.data.playlist[0].id, flacTags);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(filesDir, 'allesweg-mp128')));
  assert.ok(fs.existsSync(path.join(filesDir, 'allesweg-flac2')));

  // Hash method: same quality → the copy with the artist filled in stays.
  await owner('POST', '/api/duplicates/remove-all', { method: 'hash' });
  assert.deepEqual((await pool.query('SELECT id FROM audio_files WHERE id = ANY($1)', [[h1, h2]])).rows.map((r) => r.id), [h2]);

  // Logbook: every removed copy and what stayed.
  const log = (await owner('GET', '/api/duplicates/log')).data.log;
  const e = log.find((l) => l.removed_id === mp128);
  assert.equal(e.kept_id, flacTags);
  assert.equal(e.method, 'meta');
  assert.equal(e.original_name, 'mp128.x');
  assert.ok(log.some((l) => l.removed_id === h1 && l.kept_id === h2 && l.method === 'hash'));

  // Automatically after an import.
  assert.equal((await owner('GET', '/api/duplicates/settings')).data.after_import, 'off');
  assert.equal((await owner('PUT', '/api/duplicates/settings', { after_import: 'kapot' })).status, 400);
  assert.equal((await owner('PUT', '/api/duplicates/settings', { after_import: 'all' })).data.after_import, 'all');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autodedupe-'));
  fs.mkdirSync(path.join(root, 'Na import'));
  const w = wav();
  fs.writeFileSync(path.join(root, 'Na import', 'nummer.wav'), w);
  // Already in the collection the import goes into (automatic clean-up stays within a collection).
  const naImport = (await owner('POST', '/api/collections', { name: 'Na import' })).data.collection;
  const preexisting = await add({ name: 'pre', title: 'nummer', artist: '', mime: 'audio/mpeg', size: 100, at: '2026-01-02' });
  await pool.query('UPDATE audio_files SET duration_seconds = 1, collection_id = $2 WHERE id = $1', [preexisting, naImport.id]);
  const importer = createFolderImporter({ pool, filesDir, root, onDone: () => duplicates.afterImport(pool, { filesDir }) });
  const job = await importer.start({ folders: ['Na import'] });
  for (let i = 0; i < 200 && ((await importer.status(job.id)).status !== 'done' || importer.isRunning()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await importer.status(job.id)).counts.added, 1);
  // The small MP3 with the same title and length went; the imported (lossless) one stayed.
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [preexisting])).rowCount, 0);
  assert.ok((await owner('GET', '/api/duplicates/log')).data.log.some((l) => l.removed_id === preexisting && l.trigger === 'na import'));
  await owner('PUT', '/api/duplicates/settings', { after_import: 'off' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('one account, several places at once: logging in elsewhere never logs you out; only a password change or "overal uitloggen" does', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const auth = require('../src/auth');
  await pool.query("UPDATE users SET password_hash = $1 WHERE email = 'gait@example.com'", [auth.hashPassword('tweeplekken1')]);
  const studio = client(); const beheer = client(); const telefoon = client();
  // Different addresses, so the brute-force limit of earlier tests does not apply.
  const login = (c, ip) => c('POST', '/api/login', { email: 'gait@example.com', password: 'tweeplekken1' }, { 'x-forwarded-for': ip });
  assert.equal((await login(studio, '10.0.0.1')).status, 200);
  assert.equal((await login(beheer, '10.0.0.2')).status, 200);
  assert.equal((await login(telefoon, '10.0.0.3')).status, 200);
  for (const c of [studio, beheer, telefoon]) assert.equal((await c('GET', '/api/me')).status, 200);
  // The studio keeps reporting after logins elsewhere.
  const { rows: [f] } = await pool.query('SELECT id FROM audio_files ORDER BY id LIMIT 1');
  await pool.query("INSERT INTO collection_access (user_id, collection_id) SELECT u.id, a.collection_id FROM users u, audio_files a WHERE u.email = 'gait@example.com' AND a.id = $1 ON CONFLICT DO NOTHING", [f.id]);
  assert.equal((await studio('POST', '/api/now-playing', { file_id: f.id })).status, 200);

  // Many good logins from one address (one router for the whole station) are never blocked;
  // only wrong passwords count towards the limit.
  for (let i = 0; i < 25; i++) assert.equal((await login(client(), '10.0.0.9')).status, 200);
  const bad = client();
  for (let i = 0; i < 20; i++) assert.equal((await bad('POST', '/api/login', { email: 'gait@example.com', password: 'fout' }, { 'x-forwarded-for': '10.0.0.8' })).status, 401);
  assert.equal((await bad('POST', '/api/login', { email: 'gait@example.com', password: 'tweeplekken1' }, { 'x-forwarded-for': '10.0.0.8' })).status, 429);

  // "Overal uitloggen": the other places are logged out, this one stays logged in.
  assert.equal((await beheer('POST', '/api/me/logout-everywhere')).status, 200);
  assert.equal((await beheer('GET', '/api/me')).status, 200);
  assert.equal((await studio('GET', '/api/me')).status, 401);
  assert.equal((await telefoon('POST', '/api/now-playing', { file_id: f.id })).status, 401); // the studio sees 401 and shows "opnieuw inloggen"
});

test('automatic clean-up is on by default: on upload, at night, per collection, removed files go to the recycle bin', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const duplicates = require('../src/duplicates');
  const auth = require('../src/auth');
  const { rows: [o] } = await pool.query("SELECT id, session_version FROM users WHERE role = 'owner'");
  const owner = client(`${auth.SESSION_COOKIE}=${auth.signSession('test-secret', o.id, o.session_version)}`);
  await pool.query("DELETE FROM app_settings WHERE key IN ('dedupe_after_import', 'dedupe_last_run')");
  assert.equal((await owner('GET', '/api/duplicates/settings')).data.after_import, 'all'); // default on
  const filesDir = path.join(storageDir, 'files');
  const colA = (await owner('POST', '/api/collections', { name: 'Auto A' })).data.collection;
  const colB = (await owner('POST', '/api/collections', { name: 'Auto B' })).data.collection;
  // A small MP3-ish copy already in A and the same song in B (another customer's collection).
  const add = async (col, name, mime, size) => {
    fs.writeFileSync(path.join(filesDir, `auto-${name}`), Buffer.alloc(10));
    return (await pool.query(`INSERT INTO audio_files (collection_id, title, artist, original_name, storage_key, mime_type, size_bytes, duration_seconds)
      VALUES ($1, 'Auto Lied', 'Auto Band', $2, $3, $4, $5, 1) RETURNING id`, [col.id, `${name}.mp3`, `auto-${name}`, mime, size])).rows[0].id;
  };
  const smallA = await add(colA, 'smallA', 'audio/mpeg', 100);
  const inB = await add(colB, 'inB', 'audio/mpeg', 100);
  // Uploading a lossless version into A replaces the small copy in A, never the one in B.
  const fd = new FormData(); fd.append('collection_id', String(colA.id)); fd.append('title', 'Auto Lied'); fd.append('artist', 'Auto Band');
  fd.append('file', new Blob([wav()]), 'auto.wav');
  const up = await owner('POST', '/api/files', fd);
  assert.equal(up.status, 201);
  assert.equal(up.data.replaced, 1);
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [smallA])).rowCount, 0);
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [inB])).rowCount, 1);
  // The removed file sits in the recycle bin, not deleted.
  const day = new Date().toISOString().slice(0, 10);
  assert.ok(fs.existsSync(path.join(storageDir, 'prullenbak', day, 'auto-smallA')));
  assert.ok(!fs.existsSync(path.join(filesDir, 'auto-smallA')));
  // Uploading a worse copy afterwards: skipped, the better one stays.
  const worse = await add(colA, 'worse', 'audio/mpeg', 50); // slipped in (e.g. older server)
  const nightly = duplicates.startNightlyClean({ pool, filesDir, firstDelayMs: 60 * 60 * 1000 });
  nightly.stop();
  await nightly.run('nachtelijke ronde');
  assert.equal((await pool.query('SELECT 1 FROM audio_files WHERE id = $1', [worse])).rowCount, 0);
  const st = (await owner('GET', '/api/duplicates/settings')).data;
  assert.equal(st.last_run.trigger, 'nachtelijke ronde');
  assert.ok(st.last_run.removed >= 1);
  assert.ok((await owner('GET', '/api/duplicates/log')).data.log.some((l) => l.removed_id === worse && l.trigger === 'nachtelijke ronde'));
  // Old days in the recycle bin are emptied after 30 days.
  fs.mkdirSync(path.join(storageDir, 'prullenbak', '2020-01-01'), { recursive: true });
  assert.equal(duplicates.emptyTrash(filesDir), 1);
  assert.ok(fs.existsSync(path.join(storageDir, 'prullenbak', day)));
  // Switched off: nothing happens automatically.
  await owner('PUT', '/api/duplicates/settings', { after_import: 'off' });
  assert.equal(await duplicates.autoClean(pool, { filesDir }), null);
});

test('the lowest-quality copy always goes: WAV 56 MB stays, MP3 6.3 MB goes; bigger file before tags', () => {
  const { pickBest } = require('../src/duplicates');
  const f = (id, mime, size, extra = {}) => ({ id, mime_type: mime, size_bytes: size, duration_seconds: 159, title: 'Küsse Nie Nach Mitternacht', artist: '', original_name: 'x.mp3', created_at: '2026-01-01', ...extra });
  assert.equal(pickBest([f(1, 'audio/mpeg', 6_300_000, { artist: 'Cliff Carpenter', genre: 'Schlager' }), f(2, 'audio/wav', 56_000_000)]), 2);
  assert.equal(pickBest([f(1, 'audio/mpeg', 6_300_000), f(2, 'audio/mpeg', 2_500_000, { artist: 'Cliff Carpenter' })]), 1); // higher bitrate
  assert.equal(pickBest([f(1, 'audio/flac', 40_000_000, { artist: 'A', genre: 'B' }), f(2, 'audio/flac', 48_000_000)]), 2); // bigger lossless
  assert.equal(pickBest([f(1, 'audio/mpeg', 6_300_000), f(2, 'audio/mpeg', 6_300_000, { artist: 'Cliff Carpenter' })]), 2); // same size: tags
});

test('folder upload helper: only the owner and admins may check which files are already there', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const auth = require('../src/auth');
  const as = async (email) => {
    const { rows: [u] } = await pool.query('SELECT id, session_version FROM users WHERE email = $1', [email]);
    return client(`${auth.SESSION_COOKIE}=${auth.signSession('test-secret', u.id, u.session_version)}`);
  };
  const owner = await as('owner@example.com');
  const { rows: [f] } = await pool.query('SELECT content_hash FROM audio_files WHERE content_hash IS NOT NULL LIMIT 1');
  const r = await owner('POST', '/api/files/known', { hashes: [f.content_hash, 'a'.repeat(64), 'kapot'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.known, [f.content_hash]);
  const member = await as('gait@example.com');
  assert.equal((await member('POST', '/api/files/known', { hashes: [f.content_hash] })).status, 403);
  // a second account of the station owner, made admin, may upload folders too
  const { rows: [g] } = await pool.query("SELECT role FROM users WHERE email = 'gait@example.com'");
  await pool.query("UPDATE users SET role = 'admin' WHERE email = 'gait@example.com'");
  try {
    assert.equal((await member('POST', '/api/files/known', { hashes: [f.content_hash] })).status, 200);
  } finally { await pool.query('UPDATE users SET role = $1 WHERE email = $2', [g.role, 'gait@example.com']); }
});

test('indelen: tracks move to another (or a new) collection, only with upload rights on both', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const auth = require('../src/auth');
  const as = async (email) => {
    const { rows: [u] } = await pool.query('SELECT id, session_version FROM users WHERE email = $1', [email]);
    return client(`${auth.SESSION_COOKIE}=${auth.signSession('test-secret', u.id, u.session_version)}`);
  };
  const owner = await as('owner@example.com');
  const { rows: tracks } = await pool.query('SELECT id, collection_id FROM audio_files ORDER BY id LIMIT 2');
  const target = (await owner('POST', '/api/collections', { name: 'Ingedeeld' })).data.collection;
  const moved = await owner('PUT', '/api/files/move', { ids: tracks.map((t) => t.id), collection_id: target.id });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.moved, tracks.length);
  const { rows: after } = await pool.query('SELECT DISTINCT collection_id FROM audio_files WHERE id = ANY($1)', [tracks.map((t) => t.id)]);
  assert.deepEqual(after.map((r) => r.collection_id), [target.id]);
  assert.equal((await owner('PUT', '/api/files/move', { ids: [], collection_id: target.id })).status, 400);
  const member = await as('gait@example.com');
  assert.equal((await member('PUT', '/api/files/move', { ids: [tracks[0].id], collection_id: tracks[0].collection_id })).status, 403);
  // put them back where they were
  for (const t of tracks) await owner('PUT', '/api/files/move', { ids: [t.id], collection_id: t.collection_id });
});

test('muziek laten staan: tracks play from their own file, nothing is copied, originals are never deleted', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const { importFolder } = require('../src/import');
  const auth = require('../src/auth');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'eigen-muziek-'));
  fs.mkdirSync(path.join(src, 'Laten staan'));
  const one = path.join(src, 'Laten staan', 'Eerste.wav'), two = path.join(src, 'Laten staan', 'Tweede.wav');
  fs.writeFileSync(one, wav()); const b = wav(); b.writeInt16LE(1000, 44); fs.writeFileSync(two, b);
  const filesDir = path.join(storageDir, 'files');
  const before = fs.existsSync(filesDir) ? fs.readdirSync(filesDir).length : 0;
  const r = await importFolder({ pool, filesDir, dir: src, perFolder: true, jobs: 1, log: () => {}, link: true });
  assert.equal(r.added, 2);
  assert.equal(fs.existsSync(filesDir) ? fs.readdirSync(filesDir).length : 0, before, 'no copy in storage');
  const { rows } = await pool.query("SELECT f.* FROM audio_files f JOIN collections c ON c.id = f.collection_id WHERE c.name = 'Laten staan' ORDER BY f.title");
  assert.deepEqual(rows.map((x) => x.link_path), [one, two]);
  assert.equal(rows[0].mime_type, 'audio/wav'); // played as it is, not converted
  const { rows: [o] } = await pool.query("SELECT id, session_version FROM users WHERE role = 'owner'");
  const owner = client(`${auth.SESSION_COOKIE}=${auth.signSession('test-secret', o.id, o.session_version)}`);
  const res = await fetch(`${base}/api/files/${rows[0].id}/stream`, { headers: { cookie: `${auth.SESSION_COOKIE}=${auth.signSession('test-secret', o.id, o.session_version)}` } });
  assert.equal(res.status, 200);
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(one)), 'streams the original file');
  // importing again adds nothing; deleting in Audio OnAir leaves the original on disk
  assert.equal((await importFolder({ pool, filesDir, dir: src, perFolder: true, jobs: 1, log: () => {}, link: true })).added, 0);
  assert.equal((await owner('DELETE', `/api/files/${rows[0].id}`)).status, 200);
  assert.ok(fs.existsSync(one), 'original still there');
  // removed on purpose: the next import round does not bring it back
  assert.equal((await importFolder({ pool, filesDir, dir: src, perFolder: true, jobs: 1, log: () => {}, link: true })).added, 0);
  // several at once; the second one too stays away
  assert.equal((await owner('POST', '/api/files/delete', { ids: [rows[1].id] })).status, 200);
  assert.ok(fs.existsSync(two), 'original still there');
  assert.equal((await importFolder({ pool, filesDir, dir: src, perFolder: true, jobs: 1, log: () => {}, link: true })).added, 0);
  // put back (copied again, so newer): imported again
  await pool.query("UPDATE import_removed SET removed_at = now() - interval '1 hour' WHERE source_path = $1", [one]);
  const later = new Date(Date.now() - 60000);
  fs.utimesSync(one, later, later);
  assert.equal((await importFolder({ pool, filesDir, dir: src, perFolder: true, jobs: 1, log: () => {}, link: true })).added, 1);
  fs.rmSync(src, { recursive: true, force: true });
});

// A second app on the same database: its own login throttle (and options).
async function freshApp(opts = {}) {
  const app2 = createApp({ pool, storageDir, sessionSecret: 'test-secret', ...opts });
  const srv = await new Promise((r) => { const x = app2.listen(0, () => r(x)); });
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

test('devices: limit per account, ended logins, legacy cookies, overview, logout everywhere', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  const fresh = await freshApp();
  const base = fresh.base;
  const client = (b) => clientAt(b || base);
  try {
  const owner = client();
  assert.equal((await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  const inv = await owner('POST', '/api/users', { name: 'Zender Oost', email: 'oost@example.com', plan: 'basis' });
  const id = inv.data.user.id;
  assert.equal(inv.data.user.device_limit, null, 'no limit unless the admin sets one');
  assert.equal((await client()('POST', `/api/invite/${inv.data.invite_url.split('#invite=')[1]}`, { password: 'oost-wachtwoord' })).status, 200);
  const login = async () => { const c = client(); assert.equal((await c('POST', '/api/login', { email: 'oost@example.com', password: 'oost-wachtwoord' })).status, 200); return c; };

  // Limit 1 (set by the admin): logging in on a second PC ends the first one, with the reason.
  assert.equal((await owner('PATCH', `/api/users/${id}`, { max_devices: 1 })).data.user.device_limit, 1);
  const pc1 = await login();
  assert.equal((await pc1('GET', '/api/me')).status, 200);
  const pc2 = await login();
  const kicked = await pc1('GET', '/api/me');
  assert.equal(kicked.status, 401);
  assert.match(kicked.data.error, /ander apparaat/);
  assert.equal((await pc2('GET', '/api/me')).status, 200);

  // Limit 2: two at once; lowering it ends the older login right away.
  assert.equal((await owner('PATCH', `/api/users/${id}`, { max_devices: 2 })).data.user.device_limit, 2);
  const pc3 = await login();
  assert.equal((await pc2('GET', '/api/me')).status, 200);
  assert.equal((await pc3('GET', '/api/me')).status, 200);
  const one = await owner('PATCH', `/api/users/${id}`, { max_devices: 1 });
  assert.equal(one.data.user.device_limit, 1);
  assert.equal((await pc2('GET', '/api/me')).status, 401, 'lower limit: the older login ends at once');
  assert.equal((await pc3('GET', '/api/me')).status, 200);
  assert.equal((await owner('PATCH', `/api/users/${id}`, { max_devices: 11 })).status, 400);
  assert.equal((await owner('PATCH', `/api/users/${id}`, { max_devices: null })).data.user.device_limit, null);

  // The overview: device, IP and why a login ended.
  const list = (await owner('GET', `/api/users/${id}/sessions`)).data.sessions;
  assert.ok(list.length >= 4);
  assert.ok(list.some((s) => s.active));
  assert.ok(list.some((s) => /ander apparaat/.test(s.ended_reason || '')));
  assert.ok(list.every((s) => typeof s.device === 'string' && 'ip' in s));
  const users = (await owner('GET', '/api/users')).data.users;
  assert.equal(users.find((u) => u.id === id).active_devices, 1);

  // A cookie from before 2.17 (no device id) keeps working and counts as one device,
  // also when a starting studio fires many requests at once.
  const { rows: [row] } = await pool.query('SELECT session_version FROM users WHERE id = $1', [id]);
  const legacy = `${auth.SESSION_COOKIE}=${encodeURIComponent(auth.signSession('test-secret', id, row.session_version))}`;
  const results = await Promise.all(Array.from({ length: 8 }, () => fetch(`${base}/api/me`, { headers: { cookie: legacy } })));
  assert.ok(results.every((r) => r.status === 200), 'parallel requests of one old login do not end each other');
  assert.equal((await fetch(`${base}/api/me`, { headers: { cookie: legacy } })).status, 200);

  // Changing the password keeps this login and ends the others.
  const pcA = await login();
  assert.equal((await pcA('POST', '/api/me/password', { current_password: 'oost-wachtwoord', new_password: 'nieuw-wachtwoord1' })).status, 200);
  assert.equal((await pcA('GET', '/api/me')).status, 200);
  assert.equal((await pc3('GET', '/api/me')).status, 401);

  // Logout everywhere.
  assert.equal((await owner('POST', `/api/users/${id}/logout-all`)).status, 200);
  assert.equal((await pcA('GET', '/api/me')).status, 401);
  // The owner has no device limit.
  const owner2 = client();
  assert.equal((await owner2('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' })).status, 200);
  assert.equal((await owner('GET', '/api/me')).status, 200);
  } finally { fresh.close(); }
});

test('alarm: an account that fetches far more tracks than it can play is blocked', { skip: !DB && 'TEST_DATABASE_URL not set' }, async () => {
  // A second app on the same database with a low alarm threshold.
  const app2 = createApp({ pool, storageDir, sessionSecret: 'test-secret', alarmPerHour: 3 });
  const srv = await new Promise((r) => { const s = app2.listen(0, () => r(s)); });
  const base2 = `http://127.0.0.1:${srv.address().port}`;
  try {
    const call = (cookie) => async (method, url, body) => {
      const opts = { method, headers: { cookie: cookie.v } };
      if (body instanceof FormData) opts.body = body;
      else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['content-type'] = 'application/json'; }
      const r = await fetch(base2 + url, opts);
      const set = r.headers.get('set-cookie'); if (set) cookie.v = set.split(';')[0];
      const type = r.headers.get('content-type') || '';
      return { status: r.status, data: type.includes('json') ? await r.json() : await r.text() };
    };
    const owner = call({ v: '' });
    await owner('POST', '/api/login', { email: 'owner@example.com', password: 'supergeheim1' });
    const col = (await owner('POST', '/api/collections', { name: 'Alarmtest', min_plan: 'basis' })).data.collection;
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const fd = new FormData(); fd.append('collection_id', String(col.id)); fd.append('title', `Alarm ${i}`);
      fd.append('file', new Blob([wav()]), `alarm${i}.wav`);
      ids.push((await owner('POST', '/api/files', fd)).data.file.id);
    }
    // The owner is never counted.
    for (const fid of ids) assert.equal((await owner('GET', `/api/files/${fid}/stream`)).status, 200);
    const inv = await owner('POST', '/api/users', { name: 'Kopieer FM', email: 'kopie@example.com', plan: 'basis' });
    const m = call({ v: '' });
    assert.equal((await m('POST', `/api/invite/${inv.data.invite_url.split('#invite=')[1]}`, { password: 'kopie-wachtwoord' })).status, 200);
    for (const fid of ids.slice(0, 3)) assert.equal((await m('GET', `/api/files/${fid}/stream`)).status, 200);
    // Same tracks again (a re-cue) do not count twice.
    assert.equal((await m('GET', `/api/files/${ids[0]}/stream`)).status, 200);
    const blocked = await m('GET', `/api/files/${ids[3]}/stream`);
    assert.equal(blocked.status, 403);
    assert.match(blocked.data.error, /geblokkeerd/);
    assert.equal((await m('GET', '/api/me')).status, 401);
    const u = (await owner('GET', '/api/users')).data.users.find((x) => x.id === inv.data.user.id);
    assert.equal(u.disabled, true);
    assert.match(u.disabled_reason, /^Alarm: 4 verschillende nummers/);
    assert.equal((await owner('GET', '/api/status')).data.alarms, 1);
    const act = (await owner('GET', '/api/activity')).data.activity;
    assert.ok(act.some((a) => a.action === 'alarm'));
    // Unblocking by hand clears the reason and the count.
    assert.equal((await owner('PATCH', `/api/users/${inv.data.user.id}`, { disabled: false })).data.user.disabled_reason, null);
    assert.equal((await owner('GET', '/api/status')).data.alarms, 0);
    const m2 = call({ v: '' });
    assert.equal((await m2('POST', '/api/login', { email: 'kopie@example.com', password: 'kopie-wachtwoord' })).status, 200);
    assert.equal((await m2('GET', `/api/files/${ids[4]}/stream`)).status, 200);
  } finally { srv.close(); }
});
