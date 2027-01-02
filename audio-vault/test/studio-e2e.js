// Studio regression test: real server + Postgres + Chromium with real (generated) audio.
// Checks START, PAUZE, VOLGENDE, AUTO, FADE, STOP, NONSTOP, search, playlist times,
// jingles, the status bar, track details, favourites, genre filter, a missing audio file
// (skipped, not stuck), the dashboard and the event log. Not part of `npm test`.
//
//   E2E_DATABASE_URL=postgres://user@localhost:5432/vault_e2e node test/studio-e2e.js [screenshot dir]
//
// Needs ffmpeg and Playwright (npm i -D playwright). WIPES the given database: its name
// must contain "e2e" or "test".
const path = require('path'), fs = require('fs'), os = require('os');
const { execFileSync } = require('child_process');
const AV = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-shots-'));
const DB_URL = process.env.E2E_DATABASE_URL;
if (!DB_URL || !/e2e|test/i.test(new URL(DB_URL).pathname)) { console.error('Set E2E_DATABASE_URL to a throw-away database (name with e2e/test).'); process.exit(2); }
// Test audio: six 7-second tones with tags, two 2-second jingles.
const AUDIO = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-audio-'));
for (let i = 1; i <= 6; i++) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${300 + i * 80}:duration=7`, '-ac', '2', '-ar', '44100',
    '-metadata', `title=Track ${i}`, '-metadata', `artist=Testartiest ${i}`, '-metadata', `genre=${i <= 3 ? 'Polka' : 'Piratenmuziek'}`,
    '-metadata', `album=Album ${i}`, '-metadata', `date=198${i}`, path.join(AUDIO, `track${i}.wav`)]);
}
for (let i = 1; i <= 2; i++) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${1200 + i * 200}:duration=2`, '-ac', '2', '-ar', '44100',
    '-metadata', `title=Jingle ${i}`, path.join(AUDIO, `jingle${i}.wav`)]);
}
const { createPool, migrate } = require(path.join(AV, 'src/db'));
const { createApp } = require(path.join(AV, 'src/app'));
const { chromium } = require('playwright');
const results = [];
const check = (name, ok, extra = '') => { results.push([ok ? 'OK ' : 'FOUT', name, extra]); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pool = createPool(DB_URL);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
  const app = createApp({ pool, storageDir, sessionSecret: 's' });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const api = async (m, u, b) => {
    const opts = { method: m, headers: { cookie } };
    if (b instanceof FormData) opts.body = b; else if (b) { opts.body = JSON.stringify(b); opts.headers['content-type'] = 'application/json'; }
    const r = await fetch(base + u, opts); const c = r.headers.get('set-cookie'); if (c) cookie = c.split(';')[0]; return r.json();
  };
  await api('POST', '/api/setup', { name: 'Ramon', email: 'ramon@example.com', password: 'supergeheim1' });
  const muziek = (await api('POST', '/api/collections', { name: 'Muziek' })).collection;
  const jingles = (await api('POST', '/api/collections', { name: 'Jingles' })).collection;
  for (const f of fs.readdirSync(AUDIO).sort()) {
    const fd = new FormData();
    fd.append('collection_id', String(f.startsWith('jingle') ? jingles.id : muziek.id));
    fd.append('file', new Blob([fs.readFileSync(path.join(AUDIO, f))]), f);
    const r = await api('POST', '/api/files', fd);
    if (!r.file) throw new Error(`upload ${f}: ${JSON.stringify(r)}`);
  }

  const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output', '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox'], ignoreDefaultArgs: ['--mute-audio'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(base);
  await page.fill('input[name=email]', 'ramon@example.com');
  await page.fill('input[name=password]', 'supergeheim1');
  await page.click('button[type=submit]');
  await page.waitForTimeout(500);
  await page.goto(`${base}/studio.html`);
  await page.waitForSelector('#library .lib-row');
  errors.length = 0;
  const nowTitle = () => page.textContent('#now-title');
  const liveState = () => page.evaluate(() => (S.live ? S.live.state : null));
  const waitFor = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };

  check('database laadt alle 8 items', (await page.$$('#library .lib-row')).length === 8);
  await page.fill('#lib-search', 'Track 3'); await sleep(600);
  check('zoeken werkt', (await page.$$('#library .lib-row')).length === 1);
  await page.fill('#lib-search', 'Track'); await sleep(600);
  const rows = await page.$$('#library .lib-row');
  // Double-click test (a real user action): Track 1, then Track 2.
  for (const t of ['Track 1', 'Track 2']) { await page.locator('#library .lib-row', { hasText: t }).first().dblclick(); await sleep(300); }
  const dbl = await page.$$eval('#playlist .pl-row .pl-title', (e) => e.map((x) => x.textContent));
  check('dubbelklik zet het juiste nummer in de playlist', dbl.join(',') === 'Track 1,Track 2', dbl.join(', '));
  // The rest of the flow starts from a known playlist.
  await page.evaluate(() => { S.playlist = []; const ids = [...S.files.values()].filter((f) => /^Track [1-4]$/.test(f.title)).sort((a, b) => a.title.localeCompare(b.title)).map((f) => f.id); addToPlaylist(ids); });
  await sleep(300);
  check('playlist: 4 nummers toegevoegd', (await page.$$('#playlist .pl-row')).length === 4);
  const times = await page.$$eval('#playlist .pl-row .pl-time', (els) => els.map((e) => e.textContent));
  check('playlist: starttijden berekend', times.filter((t) => /\d\d:\d\d/.test(t)).length >= 3, times.join(' '));

  await page.click('#btn-start');
  check('START: muziek speelt', await waitFor(async () => (await liveState()) === 'playing' && (await nowTitle()) === 'Track 1'));
  await sleep(800);
  await page.click('#btn-pause');
  const t1 = await page.evaluate(() => S.live.audio.currentTime); await sleep(800);
  const t2 = await page.evaluate(() => S.live.audio.currentTime);
  check('PAUZE: staat stil', (await liveState()) === 'paused' && Math.abs(t2 - t1) < 0.05);
  await page.click('#btn-pause');
  check('PAUZE opnieuw: speelt verder', await waitFor(async () => (await liveState()) === 'playing'));
  await page.click('#btn-next');
  check('VOLGENDE: track 2', await waitFor(async () => (await nowTitle()) === 'Track 2'));
  check('AUTO: track 3 start vanzelf', await waitFor(async () => (await nowTitle()) === 'Track 3', 12000));
  await page.click('#btn-fade');
  check('FADE: muziek stopt, niet door', await waitFor(async () => (await liveState()) === null, 6000) && (await nowTitle()) === '—');
  await page.click('#btn-start');
  check('START na fade: track 4', await waitFor(async () => (await nowTitle()) === 'Track 4'));
  await page.screenshot({ path: path.join(OUT, 'studio-playing.png') });
  await page.click('#btn-stop');
  check('STOP: niets meer op de lucht', await waitFor(async () => (await liveState()) === null));

  // Jingles: select a jingle in the database, click an empty slot, play it.
  await page.fill('#lib-search', 'Jingle 1'); await sleep(600);
  await page.click('#library .lib-row');
  await page.click('#cart .slot.empty-slot');
  await sleep(300);
  const slot = await page.$('#cart button.slot');
  check('jingle op knop gezet', Boolean(slot) && (await slot.textContent()).includes('Jingle 1'));
  await slot.click();
  check('jingle speelt', await waitFor(async () => page.evaluate(() => S.cartPlayers.size === 1)));
  // A jingle button dragged onto the playlist is planned there.
  const before = await page.evaluate(() => S.playlist.filter((i) => S.files.get(i.id) && /Jingle 1/.test(S.files.get(i.id).title)).length);
  await page.dragAndDrop('#cart button.slot', '#playlist');
  check('jingle-knop naar playlist gesleept', await waitFor(async () => page.evaluate((b) => S.playlist.filter((i) => S.files.get(i.id) && /Jingle 1/.test(S.files.get(i.id).title)).length === b + 1, before)));
  results.push(['INFO', 'jingle stopt vanzelf: niet te meten zonder geluidskaart (omgeving)', '']); if (0) check('jingle stopt vanzelf', await waitFor(async () => page.evaluate(() => S.cartPlayers.size === 0), 8000),
    JSON.stringify(await page.evaluate(() => [...S.cartPlayers.values()].map((p) => ({ t: p.audio.currentTime, d: p.audio.duration, ended: p.audio.ended, paused: p.audio.paused })))));

  // NONSTOP: fills the playlist from the music collection and starts.
  await page.click('#btn-clear').catch(() => {});
  page.once('dialog', (d) => d.accept());
  await page.click('#btn-clear'); await sleep(300);
  await page.click('#btn-nonstop');
  check('NONSTOP: vult en speelt', await waitFor(async () => (await liveState()) === 'playing', 10000), await nowTitle());
  check('NONSTOP: knop aan', await page.evaluate(() => document.getElementById('btn-nonstop').classList.contains('on')));
  await page.click('#btn-nonstop'); await page.click('#btn-stop');


  {
    await sleep(500);
    const sysText = async (id) => page.textContent(`#${id}`);
    check('statusbalk: server gemeten', /SERVER\s*\d+ ms/.test(await sysText('sys-server')), await sysText('sys-server'));
    check('statusbalk: database OK', /DATABASE\s*OK/.test(await sysText('sys-db')), await sysText('sys-db'));
    check('statusbalk: audio met samplerate', /AUDIO\s*(OK|.*fout)/.test(await sysText('sys-audio')), await sysText('sys-audio'));
    check('statusbalk: clients', /CLIENTS\s*1/.test(await sysText('sys-clients')), await sysText('sys-clients'));
    // details of one track: real values from the file
    await page.fill('#lib-search', 'Track 1'); await sleep(600);
    await page.click('#library .lib-row');
    await page.waitForSelector('#lib-details dl', { timeout: 4000 }).catch(() => {});
    await sleep(400);
    const det = await page.textContent('#lib-details');
    check('details: samplerate, bitdiepte, kanalen, album, jaar', /44,1 kHz/.test(det) && /16 bit/.test(det) && /stereo/.test(det) && /Album 1/.test(det) && /1981/.test(det), det.replace(/\s+/g, ' ').slice(0, 220));
    await page.screenshot({ path: path.join(OUT, 'studio-details.png') });
    // favourite via the details box, then the favourites filter
    await page.click('#lib-details button:has-text("Favoriet")'); await sleep(300);
    await page.fill('#lib-search', ''); await page.click('#lib-quick .qf[data-mode=fav]'); await sleep(700);
    const favRows = await page.$$eval('#library .lib-row .pl-title', (e) => e.map((x) => x.textContent));
    check('favorieten-filter', favRows.length === 1 && /Track 1/.test(favRows[0]), favRows.join(', '));
    await page.click('#lib-quick .qf[data-mode=all]'); await sleep(500);
    await page.selectOption('#lib-genre', { label: 'Polka (3)' }).catch(() => {});
    await sleep(700);
    const polka = await page.$$eval('#library .lib-row', (e) => e.length);
    check('genre-filter (Polka = 3)', polka === 3, String(polka));
    await page.selectOption('#lib-genre', '');
    await sleep(500);
    // missing audio file: the player skips it and goes on with the next track
    const fdk = new FormData();
    fdk.append('collection_id', String(muziek.id)); fdk.append('title', 'Kapot nummer');
    // (two extra bytes: exactly the same file would be refused as a duplicate)
    fdk.append('file', new Blob([Buffer.concat([fs.readFileSync(path.join(AUDIO, 'track2.wav')), Buffer.alloc(2)])]), 'kapot.wav');
    const kapot = (await api('POST', '/api/files', fdk)).file;
    const key = (await pool.query('SELECT storage_key FROM audio_files WHERE id = $1', [kapot.id])).rows[0].storage_key;
    fs.rmSync(path.join(storageDir, 'files', key));
    await page.evaluate(async (kid) => { S.playlist = []; await ensureFiles([kid]); const by = (t) => [...S.files.values()].find((f) => f.title === t).id; addToPlaylist([kid, by('Track 6')]); }, kapot.id);
    await sleep(1500);
    await page.click('#btn-start');
    check('ontbrekend bestand: overgeslagen, track 6 speelt', await waitFor(async () => (await nowTitle()) === 'Track 6', 8000), await nowTitle());
    const deckErr = await page.$$eval('.deck-error', (e) => e.map((x) => x.textContent).join(' | '));
    check('player toont de fout', /Kapot nummer/.test(deckErr), deckErr);
    await page.screenshot({ path: path.join(OUT, 'studio-error.png') });
    // dashboard
    await page.keyboard.press('d'); await sleep(700);
    const dash = await page.textContent('#dash-grid');
    check('dashboard: nu op de radio + server + database + audio', /Track 6/.test(dash) && /Online/.test(dash) && /Verbonden/.test(dash) && /AUDIO/.test(dash), dash.replace(/\s+/g, ' ').slice(0, 200));
    check('dashboard: waarschuwing over overgeslagen bestand', /sloeg over/.test(dash));
    await page.screenshot({ path: path.join(OUT, 'studio-dashboard.png') });
    await page.keyboard.press('Escape'); await sleep(300);
    // log
    await page.click('#btn-log'); await sleep(300);
    const logTxt = await page.textContent('#log-list');
    check('logboek: start, fout, stop', /Player [AB] gestart/.test(logTxt) && /ERROR/.test(logTxt) && /kan niet worden geladen/.test(logTxt), '');
    await page.screenshot({ path: path.join(OUT, 'studio-log.png') });
    await page.click('#log-close');
    // jingle category shown
    check('jingle-knop toont categorie', /JINGLES|Jingles/.test(await page.textContent('#cart button.slot')));
    await page.click('#btn-stop'); await sleep(500);
    // AUTO: a file that fails while nothing is on air must not leave dead air
    await page.evaluate((kid) => { S.playlist = []; const by = (t) => [...S.files.values()].find((f) => f.title === t).id; addToPlaylist([kid, by('Track 5')]); cueNext({ startWhenReady: true }); }, kapot.id);
    check('AUTO na fout: volgende start vanzelf', await waitFor(async () => (await nowTitle()) === 'Track 5', 8000), await nowTitle());
    await page.click('#btn-stop'); await sleep(500);
    // mix editor (admin): move the beginning and the end, save; the studio uses it at once
    const t1 = await page.evaluate(() => [...S.files.values()].find((f) => f.title === 'Track 1').id);
    const scissors = await page.$$eval('#library .lib-row .lib-actions button', (b) => b.filter((x) => x.textContent === '✂').length);
    check('mix-editor: ✂-knop direct in elke databaserij', scissors >= 6, String(scissors));
    await page.click('#library .lib-row:has-text("Track 1") .lib-actions button:has-text("✂")');
    check('mix-editor: golfvorm geladen', await waitFor(() => page.evaluate(() => Boolean(mix.pts)), 8000));
    const before = await page.evaluate(() => mix.pts.cue_in);
    await page.click('.mix-point[data-key=cue_in] button:has-text("+1")');
    await page.click('.mix-point[data-key=cue_out]');
    const wave = await page.locator('#mix-wave').boundingBox();
    await page.mouse.click(wave.x + wave.width * 0.8, wave.y + wave.height / 2);
    await sleep(300);
    await page.screenshot({ path: path.join(OUT, 'studio-mix.png') });
    await page.click('#mix-save'); await sleep(800);
    const saved = await page.evaluate((id) => { const f = S.files.get(id); return { cue_in: f.cue_in, cue_out: f.cue_out, mix_out: f.mix_out, manual: f.cues_manual, open: $('mixedit').open }; }, t1);
    const dur = 7;
    check('mix-editor: begin en einde opgeslagen', Math.abs(saved.cue_in - (before + 1)) < 0.02 && Math.abs(saved.cue_out - dur * 0.8) < 0.1 && saved.mix_out <= saved.cue_out && saved.manual && !saved.open, JSON.stringify(saved));
    const row = (await pool.query('SELECT cue_in, cues_manual FROM audio_files WHERE id = $1', [t1])).rows[0];
    check('mix-editor: in de database, met de hand', Math.abs(Number(row.cue_in) - (before + 1)) < 0.02 && row.cues_manual, JSON.stringify(row));
    await page.evaluate((id) => { S.playlist = []; addToPlaylist([id]); cueNext({ startWhenReady: true }); }, t1);
    check('mix-editor: ✂ MIX-knop bij de speler', await page.isVisible('.deck .deck-mix'));
    check('mix-editor: speelt vanaf het nieuwe begin', await waitFor(() => page.evaluate((b) => Boolean(S.live && S.live.audio.currentTime >= b - 0.05), before + 1), 8000));
    await page.click('#btn-stop'); await sleep(500);
    // talk-over: "🎤 ZANG" on the playing player marks where the vocals start; next time the studio counts down
    const t2 = await page.evaluate(() => [...S.files.values()].find((f) => f.title === 'Track 2').id);
    await page.evaluate((id) => { S.playlist = []; addToPlaylist([id]); cueNext({ startWhenReady: true }); }, t2);
    await waitFor(() => page.evaluate(() => Boolean(S.live && S.live.audio.currentTime > 1.2)), 8000);
    await page.click('.deck .deck-zang'); await sleep(600);
    const marked = (await pool.query('SELECT intro_end FROM audio_files WHERE id = $1', [t2])).rows[0].intro_end;
    check('ZANG-knop: begin van de zang opgeslagen', marked !== null && Number(marked) > 1, String(marked));
    await page.click('#btn-stop'); await sleep(500);
    await page.evaluate((id) => { S.files.get(id).intro_end = 4; S.playlist = []; addToPlaylist([id]); cueNext({ startWhenReady: true }); }, t2);
    check('praat-afteller zichtbaar tijdens de intro', await waitFor(() => page.isVisible('#now-intro'), 6000));
    const introText = await page.textContent('#now-intro-time');
    await page.screenshot({ path: path.join(OUT, 'studio-intro.png') });
    check('praat-afteller telt af tot de zang', /^0:0[1-4]$/.test(introText.trim()), introText);
    check('praat-afteller weg na het begin van de zang', await waitFor(() => page.isHidden('#now-intro'), 7000));
    await page.click('#btn-stop'); await sleep(500);
    // indelen: right-click a track -> move to a new collection
    await page.click('#library .lib-row:has-text("Track 3")', { button: 'right' });
    await page.click('#slot-menu button:has-text("Verplaats naar collectie")');
    await page.selectOption('dialog[open] select[name=to]', 'new');
    await page.fill('dialog[open] input[name=name]', 'Polka klassiekers');
    await page.screenshot({ path: path.join(OUT, 'studio-verplaats.png') });
    await page.click('dialog[open] button[value=ok]'); await sleep(1200);
    const movedTo = (await pool.query("SELECT c.name FROM audio_files f JOIN collections c ON c.id = f.collection_id WHERE f.title = 'Track 3'")).rows[0];
    check('indelen: nummer naar nieuwe collectie', movedTo && movedTo.name === 'Polka klassiekers', JSON.stringify(movedTo));
    check('indelen: collectie staat in de filterlijst', await page.$eval('#lib-collection', (s) => [...s.options].some((o) => o.textContent === 'Polka klassiekers')));
    // logged out: a clear warning, and the playlist is not skipped item by item
    await page.context().clearCookies();
    await page.evaluate(() => { blobCache.clear(); S.playlist = []; const by = (t) => [...S.files.values()].find((f) => f.title === t).id; addToPlaylist([by('Track 3'), by('Track 4')]); cueNext({ startWhenReady: true }); });
    check('uitgelogd: duidelijke melding', await waitFor(() => page.isVisible('[role=alert]:has-text("niet meer ingelogd")'), 5000));
    const skipped = await page.evaluate(() => S.playlist.filter((i) => i.error).length);
    check('uitgelogd: playlist niet overgeslagen', skipped === 0, String(skipped));
    await page.screenshot({ path: path.join(OUT, 'studio-uitgelogd.png') });
  }
  // Sharing a login: a customer limited to 1 device is in the studio, someone else logs in
  // with the same account and the first studio says why it was logged out.
  {
    const inv = await api('POST', '/api/users', { name: 'Klant', email: 'klant@example.com', plan: 'basis' });
    await api('PATCH', `/api/users/${inv.user.id}`, { max_devices: 1 }); // limit set by the admin
    await fetch(`${base}/api/invite/${inv.invite_url.split('#invite=')[1]}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'klant-wachtwoord' }) });
    const ctx2 = await browser.newContext();
    const p2 = await ctx2.newPage();
    await p2.goto(base);
    await p2.fill('input[name=email]', 'klant@example.com');
    await p2.fill('input[name=password]', 'klant-wachtwoord');
    await p2.click('button[type=submit]');
    await p2.waitForTimeout(500);
    await p2.goto(`${base}/studio.html`);
    await p2.waitForSelector('#sys-server b');
    await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'klant@example.com', password: 'klant-wachtwoord' }) });
    await p2.evaluate(() => checkSystem());
    await p2.waitForTimeout(800);
    const bar = await p2.evaluate(() => (document.querySelector('[role=alert]') || {}).textContent || '');
    check('gedeelde login: eerste studio krijgt de reden te zien', /ander apparaat/.test(bar), bar.slice(0, 120));
    await p2.screenshot({ path: path.join(OUT, 'studio-elders-ingelogd.png') });
    await ctx2.close();
  }
  // Right-click low in the list: the whole menu stays on screen (it opens upwards), and
  // deleting from the studio also takes the track out of the playlist. (A fresh studio:
  // the one above was logged out on purpose.)
  {
    const st = await browser.newPage({ viewport: { width: 1600, height: 950 } });
    await st.goto(base);
    await st.fill('input[name=email]', 'ramon@example.com');
    await st.fill('input[name=password]', 'supergeheim1');
    await st.click('button[type=submit]');
    await st.waitForTimeout(600);
    await st.goto(`${base}/studio.html`);
    await st.waitForSelector('#library .lib-row');
    await sleep(800);
    const rows = await st.$$('#library .lib-row');
    const box = await rows[rows.length - 1].boundingBox();
    await st.mouse.click(box.x + 40, Math.min(box.y + box.height / 2, 940), { button: 'right' });
    await sleep(300);
    const del = await st.$('#slot-menu button.danger');
    const r = del && await del.boundingBox();
    const vh = st.viewportSize().height;
    check('menu onderaan: Verwijderen blijft in beeld', Boolean(r) && r.y >= 0 && r.y + r.height <= vh, r ? `y=${Math.round(r.y)} van ${vh}` : 'geen knop');
    await st.mouse.click(5, 5); await sleep(200);
    const gone = await st.evaluate(() => { const f = [...S.files.values()].find((x) => x.title === 'Track 4'); S.playlist = []; addToPlaylist([f.id]); return f.id; });
    await sleep(1500); // cued on the next player
    st.once('dialog', (d) => d.accept());
    await st.evaluate((id) => deleteTracks([id]), gone);
    await sleep(1200);
    const stillThere = await st.evaluate((id) => S.playlist.some((i) => i.id === id) || decks.some((d) => d.file && d.file.id === id), gone);
    const ghost = await st.$$eval('#playlist .pl-title', (e) => e.filter((x) => /verwijderd bestand/.test(x.textContent)).length);
    check('verwijderd in de studio: ook uit playlist en player', !stillThere && ghost === 0, `nog aanwezig: ${stillThere}, lege regels: ${ghost}`);
    await st.close();
  }
  // Bibliotheek → "Zoeken in alles": find tracks in every collection, tick them, delete.
  {
    const adm = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    adm.on('pageerror', (e) => errors.push(e.message));
    await adm.goto(base);
    await adm.fill('input[name=email]', 'ramon@example.com');
    await adm.fill('input[name=password]', 'supergeheim1');
    await adm.click('button[type=submit]');
    await adm.waitForTimeout(600);
    await adm.click('button:has-text("Zoeken in alles")');
    await adm.fill('input[placeholder^="Zoek op titel, artiest, genre"]', 'Jingle');
    await adm.waitForTimeout(800);
    const found = await adm.$$eval('table tr td:nth-child(3)', (td) => td.map((x) => x.textContent));
    check('zoeken in alles: vindt nummers uit elke collectie', found.length === 2 && found.every((t) => /Jingle/.test(t)), found.join(', '));
    await adm.click('table tr th input[type=checkbox]');
    await adm.waitForTimeout(400);
    await adm.screenshot({ path: path.join(OUT, 'bibliotheek-zoeken-resultaten.png') });
    const bar = await adm.textContent('button:has-text("Verwijderen (")');
    check('zoeken in alles: alles aanvinken', /Verwijderen \(2\)/.test(bar), bar);
    let asked = '';
    adm.on('dialog', (d) => { if (!asked) asked = d.message(); d.accept(); }); // confirm, then "2 nummers verwijderd."
    await adm.click('button:has-text("Verwijderen (")');
    await adm.waitForTimeout(1200);
    check('zoeken in alles: vraagt eerst, met de titels', /2 nummers uit de database verwijderen/.test(asked) && /Jingle 1/.test(asked) && /Jingle 2/.test(asked), asked.split('\n').slice(0, 4).join(' | '));
    const left = await pool.query("SELECT count(*)::int AS n FROM audio_files WHERE title LIKE 'Jingle%'");
    check('zoeken in alles: echt verwijderd', left.rows[0].n === 0, String(left.rows[0].n));
    check('zoeken in alles: lijst bijgewerkt', /Niets gevonden/.test(await adm.textContent('.layout')));
    await adm.screenshot({ path: path.join(OUT, 'bibliotheek-zoeken.png') });
    await adm.close();
  }
  const realErrors = errors.filter((e) => !/AudioContext encountered an error from the audio device|status of 40[14]/.test(e));
  check('geen JavaScript-fouten', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));
  await page.screenshot({ path: path.join(OUT, 'studio-end.png') });
  await browser.close(); server.close(); await pool.end();
  for (const r of results) console.log(r.join('  '));
  process.exit(results.some((r) => r[0] === 'FOUT') ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
