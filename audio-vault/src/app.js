const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const auth = require('./auth');
const lib = require('./library');
const { createDavRouter } = require('./dav');
const { AUDIO_TYPES, ingestFile, replaceAudio, hashFile, findDuplicate } = require('./ingest');
const { createFolderImporter } = require('./folderimport');
const duplicates = require('./duplicates');
const { createClockRouter } = require('./clocks');
const nonstop = require('./nonstop');
const { createTranscoder } = require('./transcode');
const mm = require('music-metadata');

const INVITE_DAYS = 7;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Devices an account may use at the same time. By default there is no limit: one account
// may be logged in at the studio, the app, a browser and a phone at once. An admin can set
// a limit per customer (e.g. 1 against sharing a login); owner and admins never have one.
const deviceLimit = (u) => (lib.isAdmin(u) ? null : u.max_devices || null);

// "Chrome op Windows", "Windows-app", … for the login overview.
function deviceName(ua = '') {
  if (/Electron|AudioOnAir/i.test(ua)) return 'Audio OnAir Turbo-app (Windows)';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} op ${os}` : browser;
}

function publicUser(u) {
  return {
    id: u.id, email: u.email, name: u.name, role: u.role, disabled: u.disabled,
    has_password: Boolean(u.password_hash), has_api_token: Boolean(u.api_token_hash),
    can_download: lib.canDownload(u),
    plan: u.plan || null, access_until: u.access_until || null, expired: lib.isExpired(u),
    max_devices: u.max_devices ?? null, device_limit: deviceLimit(u), disabled_reason: u.disabled_reason || null,
    invite_pending: Boolean(u.invite_token_hash), created_at: u.created_at,
  };
}

const num = (v) => (v === null || v === undefined ? null : Number(v));

function publicFile(f) {
  return {
    id: f.id, collection_id: f.collection_id, title: f.title, artist: f.artist,
    original_name: f.original_name, file_name: lib.fileName(f), mime_type: f.mime_type,
    size_bytes: Number(f.size_bytes), duration_seconds: num(f.duration_seconds),
    tags: f.tags, created_at: f.created_at,
    cue_in: num(f.cue_in), mix_out: num(f.mix_out), cue_out: num(f.cue_out),
    loudness_lufs: num(f.loudness_lufs), true_peak_db: num(f.true_peak_db),
    genre: f.genre || '', segue: Boolean(f.segue), cues_manual: Boolean(f.cues_manual), intro_end: num(f.intro_end),
    ...(f.nonstop_blocked === undefined ? {} : { nonstop_blocked: Boolean(f.nonstop_blocked) }),
  };
}

function createApp({ pool, storageDir, sessionSecret, publicUrl, maxUploadMb = 500, cacheMaxBytes = 20e9, pickImportDir = process.env.PICK_IMPORT_DIR, importJobs = 2, log = console.log, alarmPerHour = Number(process.env.STREAM_ALARM_PER_HOUR) || 150 }) {
  const filesDir = path.join(storageDir, 'files');
  const tmpDir = path.join(storageDir, 'tmp');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const transcoder = createTranscoder({ filesDir, cacheDir: path.join(storageDir, 'cache'), maxBytes: cacheMaxBytes });
  // "Map importeren": folders in the import folder on the server PC (Docker: /importmap).
  const importer = createFolderImporter({
    pool, filesDir, root: pickImportDir ? path.resolve(pickImportDir) : null, jobs: importJobs,
    log: (l) => log(`[map importeren] ${l}`),
    // "Na elke import dubbele nummers verwijderen" (when switched on).
    onDone: () => duplicates.afterImport(pool, { filesDir, transcoder, log: (l) => log(`[dubbel] ${l}`) }),
  });

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      // Links contain personal tokens: never leak them to other sites.
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), geolocation=()',
    });
    // Only the public now-playing page may be embedded in another website.
    if (!req.path.startsWith('/nu')) res.set('X-Frame-Options', 'DENY');
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  const baseUrl = (req) => (publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');

  // ---------- sessions ----------

  // Who used the server lately (any logged-in request): the "clients" count in the studio.
  const lastSeen = new Map();
  const ACTIVE_MS = 2 * 60 * 1000;

  // ---------- devices (logins) ----------

  // A new login = a new device. Beyond the account's limit, the oldest logins end
  // ("ingelogd op een ander apparaat"), so sharing one account becomes unworkable.
  async function startSession(req, user, sid = auth.randomToken()) {
    const { rowCount } = await pool.query(
      `INSERT INTO user_sessions (id, user_id, ip, last_ip, user_agent) VALUES ($1, $2, $3, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [sid, user.id, req.ip || '', String(req.headers['user-agent'] || '').slice(0, 300)]);
    const limit = deviceLimit(user);
    if (rowCount && limit) {
      await pool.query(
        `UPDATE user_sessions SET ended_at = now(), ended_reason = 'Ingelogd op een ander apparaat'
          WHERE id IN (SELECT id FROM user_sessions WHERE user_id = $1 AND ended_at IS NULL ORDER BY created_at DESC, id OFFSET $2)`,
        [user.id, limit]);
    }
    return sid;
  }
  const endSessions = (userId, reason, exceptSid = null) => pool.query(
    'UPDATE user_sessions SET ended_at = now(), ended_reason = $2 WHERE user_id = $1 AND ended_at IS NULL AND id IS DISTINCT FROM $3',
    [userId, reason, exceptSid]);
  const sessionTouched = new Map(); // sid -> last time last_seen was written

  async function loadSessionUser(req, res) {
    const cookie = auth.parseCookies(req.headers.cookie)[auth.SESSION_COOKIE];
    const session = auth.readSession(sessionSecret, cookie);
    if (!session) return null;
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [session.userId]);
    const user = rows[0];
    if (!user || !lib.isActive(user) || user.session_version !== session.sessionVersion) return null;
    // A login from before devices were tracked gets a fixed id derived from its cookie,
    // so the many parallel requests of a starting studio all agree on one device.
    const sid = session.sid || auth.sha256(cookie).slice(0, 32);
    const { rows: [s] } = await pool.query('SELECT user_id, ended_at, ended_reason FROM user_sessions WHERE id = $1', [sid]);
    if (!s && !session.sid) await startSession(req, user, sid);
    else if (!s || s.user_id !== user.id || s.ended_at) { req.sessionEnded = s ? s.ended_reason : 'Login beëindigd'; return null; }
    const now = Date.now();
    if (now - (sessionTouched.get(sid) || 0) > 60 * 1000) {
      if (sessionTouched.size > 10000) sessionTouched.clear();
      sessionTouched.set(sid, now);
      pool.query('UPDATE user_sessions SET last_seen = now(), last_ip = $2 WHERE id = $1', [sid, req.ip || '']).catch(() => {});
    }
    req.sessionId = sid;
    lastSeen.set(user.id, Date.now());
    // Sliding login: a studio that stays open is never logged out. Once a day the
    // cookie is renewed for another SESSION_DAYS; only a session left unused that
    // long expires.
    if (res && session.expires - Date.now() < (auth.SESSION_DAYS - 1) * 24 * 3600 * 1000) setSession(req, res, user, sid);
    return user;
  }

  function setSession(req, res, user, sid) {
    res.cookie(auth.SESSION_COOKIE, auth.signSession(sessionSecret, user.id, user.session_version, sid), {
      httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: auth.SESSION_DAYS * 24 * 3600 * 1000, path: '/',
    });
  }

  const requireUser = wrap(async (req, res, next) => {
    req.user = await loadSessionUser(req, res);
    if (!req.user) throw new HttpError(401, req.sessionEnded ? `Uitgelogd: ${req.sessionEnded.toLowerCase()}` : 'Niet ingelogd');
    next();
  });
  const requireAdmin = (req, res, next) => (lib.isAdmin(req.user) ? next() : next(new HttpError(403, 'Alleen voor beheerders')));

  // Very small brute-force guard for login / invite endpoints. Only FAILED attempts
  // count: everyone at one location (studio, office, phone behind the same router)
  // shares one address, and logging in on several devices must keep working.
  const attempts = new Map();
  function attemptEntry(req) {
    const now = Date.now();
    let entry = attempts.get(req.ip);
    if (!entry || entry.reset < now) { entry = { count: 0, reset: now + 15 * 60 * 1000 }; attempts.set(req.ip, entry); }
    return entry;
  }
  function throttle(req) {
    if (attemptEntry(req).count >= 20) throw new HttpError(429, 'Te veel mislukte pogingen, probeer het over een kwartier opnieuw');
  }
  const failedAttempt = (req) => { attemptEntry(req).count += 1; };

  function validPassword(password) {
    if (typeof password !== 'string' || password.length < 10) throw new HttpError(400, 'Wachtwoord moet minstens 10 tekens zijn');
  }

  async function createInvite(userId) {
    const token = auth.randomToken();
    await pool.query(
      `UPDATE users SET invite_token_hash = $1, invite_expires_at = now() + interval '${INVITE_DAYS} days' WHERE id = $2`,
      [auth.sha256(token), userId]);
    return token;
  }

  // ---------- setup / login ----------

  app.get('/health', (req, res) => res.json({ ok: true }));

  app.get('/api/setup', wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM users');
    res.json({ needs_setup: rows[0].n === 0 });
  }));

  app.post('/api/setup', wrap(async (req, res) => {
    const { email, name, password } = req.body || {};
    if (!email || !name) throw new HttpError(400, 'Naam en e-mail zijn verplicht');
    validPassword(password);
    // Only the very first account can be created this way; it becomes the owner.
    const { rows } = await pool.query(
      `INSERT INTO users (email, name, role, password_hash, station_key)
       SELECT $1, $2, 'owner', $3, $4 WHERE NOT EXISTS (SELECT 1 FROM users) RETURNING *`,
      [String(email).trim().toLowerCase(), String(name).trim(), auth.hashPassword(password), auth.randomToken()]);
    if (!rows.length) throw new HttpError(409, 'Er is al een eigenaar ingesteld');
    setSession(req, res, rows[0], await startSession(req, rows[0]));
    res.json({ user: publicUser(rows[0]) });
  }));

  app.post('/api/login', wrap(async (req, res) => {
    throttle(req);
    const { email, password } = req.body || {};
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [String(email || '').trim().toLowerCase()]);
    const user = rows[0];
    if (!user || user.disabled || !auth.verifyPassword(String(password || ''), user.password_hash)) {
      failedAttempt(req);
      throw new HttpError(401, 'Onjuiste e-mail of wachtwoord');
    }
    if (lib.isExpired(user)) throw new HttpError(403, 'Je proefperiode of abonnement is afgelopen. Neem contact op om verder te gaan.');
    setSession(req, res, user, await startSession(req, user));
    res.json({ user: publicUser(user) });
  }));

  app.post('/api/logout', (req, res) => {
    res.clearCookie(auth.SESSION_COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/invite/:token', wrap(async (req, res) => {
    throttle(req);
    const { rows } = await pool.query(
      'SELECT name, email FROM users WHERE invite_token_hash = $1 AND invite_expires_at > now() AND NOT disabled',
      [auth.sha256(req.params.token)]);
    if (!rows.length) { failedAttempt(req); throw new HttpError(404, 'Uitnodiging is ongeldig of verlopen'); }
    res.json(rows[0]);
  }));

  app.post('/api/invite/:token', wrap(async (req, res) => {
    throttle(req);
    validPassword(req.body && req.body.password);
    const { rows } = await pool.query(
      `UPDATE users SET password_hash = $1, invite_token_hash = NULL, invite_expires_at = NULL,
              session_version = session_version + 1
        WHERE invite_token_hash = $2 AND invite_expires_at > now() AND NOT disabled RETURNING *`,
      [auth.hashPassword(req.body.password), auth.sha256(req.params.token)]);
    if (!rows.length) { failedAttempt(req); throw new HttpError(404, 'Uitnodiging is ongeldig of verlopen'); }
    setSession(req, res, rows[0], await startSession(req, rows[0]));
    res.json({ user: publicUser(rows[0]) });
  }));

  // ---------- own account ----------

  app.get('/api/me', requireUser, (req, res) => res.json({ user: publicUser(req.user) }));

  // Real checks only, for the studio's status bar and dashboard: is the database
  // answering (and how fast), and how many people used the server in the last 2 minutes.
  app.get('/api/status', requireUser, wrap(async (req, res) => {
    const started = Date.now();
    let db;
    try {
      await Promise.race([pool.query('SELECT 1'), new Promise((_, no) => setTimeout(() => no(new Error('geen antwoord binnen 3 seconden')), 3000))]);
      db = { ok: true, ms: Date.now() - started };
    } catch (err) {
      db = { ok: false, error: err.message };
    }
    const now = Date.now();
    for (const [id, at] of lastSeen) if (now - at > ACTIVE_MS) lastSeen.delete(id);
    res.set('Cache-Control', 'no-store').json({
      server_time: new Date().toISOString(), uptime_seconds: Math.round(process.uptime()), db,
      active_clients: lib.isAdmin(req.user) ? lastSeen.size : null,
      alarms: lib.isAdmin(req.user)
        ? (await pool.query("SELECT count(*)::int AS n FROM users WHERE disabled AND disabled_reason LIKE 'Alarm%'")).rows[0].n : null,
    });
  }));

  app.post('/api/me/password', requireUser, wrap(async (req, res) => {
    const { current_password: current, new_password: next } = req.body || {};
    if (!auth.verifyPassword(String(current || ''), req.user.password_hash)) throw new HttpError(400, 'Huidig wachtwoord klopt niet');
    validPassword(next);
    const { rows } = await pool.query(
      'UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2 RETURNING *',
      [auth.hashPassword(next), req.user.id]);
    await endSessions(req.user.id, 'Wachtwoord gewijzigd', req.sessionId);
    setSession(req, res, rows[0], req.sessionId);
    res.json({ ok: true });
  }));

  // Logging in on another device never logs you out here: sessions are signed cookies,
  // any number at once. Only a new password, an accepted invite link, blocking the
  // account or this button end the others.
  app.post('/api/me/logout-everywhere', requireUser, wrap(async (req, res) => {
    const { rows } = await pool.query('UPDATE users SET session_version = session_version + 1 WHERE id = $1 RETURNING *', [req.user.id]);
    await endSessions(req.user.id, 'Overal uitgelogd (door jezelf)', req.sessionId);
    setSession(req, res, rows[0], req.sessionId); // stay logged in on this device
    res.json({ ok: true });
  }));

  // The personal token used by mAirList / other software. Shown once, stored hashed.
  app.post('/api/me/token', requireUser, wrap(async (req, res) => {
    if (!lib.canDownload(req.user)) throw new HttpError(403, 'Je mag alleen afspelen in de studio; vraag de beheerder om koppel-rechten');
    const token = auth.randomToken();
    await pool.query('UPDATE users SET api_token_hash = $1 WHERE id = $2', [auth.sha256(token), req.user.id]);
    res.json({ token });
  }));

  app.delete('/api/me/token', requireUser, wrap(async (req, res) => {
    await pool.query('UPDATE users SET api_token_hash = NULL WHERE id = $1', [req.user.id]);
    res.json({ ok: true });
  }));

  // ---------- users (admin) ----------

  app.get('/api/users', requireUser, requireAdmin, wrap(async (req, res) => {
    const { rows: users } = await pool.query('SELECT * FROM users ORDER BY role = \'owner\' DESC, name');
    const { rows: access } = await pool.query('SELECT * FROM collection_access');
    const { rows: devices } = await pool.query(
      `SELECT user_id, count(*)::int AS n FROM user_sessions
        WHERE ended_at IS NULL AND last_seen > now() - interval '14 days' GROUP BY user_id`);
    const active = new Map(devices.map((d) => [d.user_id, d.n]));
    res.json({
      users: users.map((u) => ({
        ...publicUser(u), active_devices: active.get(u.id) || 0,
        access: access.filter((a) => a.user_id === u.id).map(({ collection_id, can_upload }) => ({ collection_id, can_upload })),
      })),
    });
  }));

  function assertCanManage(actor, target, newRole) {
    if (target.role === 'owner') throw new HttpError(403, 'De eigenaar kan niet worden aangepast');
    const touchesAdmin = target.role === 'admin' || newRole === 'admin';
    if (touchesAdmin && actor.role !== 'owner') throw new HttpError(403, 'Alleen de eigenaar beheert beheerders');
  }

  app.post('/api/users', requireUser, requireAdmin, wrap(async (req, res) => {
    const { email, name, role = 'member' } = req.body || {};
    if (!email || !name) throw new HttpError(400, 'Naam en e-mail zijn verplicht');
    const plan = parsePlan(req.body.plan);
    const trialDays = req.body.trial_days ? parseDays(req.body.trial_days) : null;
    if (!['member', 'admin'].includes(role)) throw new HttpError(400, 'Ongeldige rol');
    if (role === 'admin' && req.user.role !== 'owner') throw new HttpError(403, 'Alleen de eigenaar maakt beheerders aan');
    let user;
    try {
      ({ rows: [user] } = await pool.query(
        `INSERT INTO users (email, name, role, plan, access_until, station_key)
         VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(days => $5::int) END, $6) RETURNING *`,
        [String(email).trim().toLowerCase(), String(name).trim(), role, role === 'member' ? plan : null, role === 'member' ? trialDays : null, auth.randomToken()]));
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'Dit e-mailadres bestaat al');
      throw err;
    }
    const token = await createInvite(user.id);
    res.status(201).json({ user: publicUser(user), invite_url: `${baseUrl(req)}/#invite=${token}` });
  }));

  // '' or null = no package; otherwise one of lib.PLANS.
  function parsePlan(value) {
    if (value === undefined || value === null || value === '') return null;
    if (!lib.PLANS.includes(value)) throw new HttpError(400, 'Ongeldig pakket');
    return value;
  }
  function parseDays(value) {
    const days = Number(value);
    if (!Number.isInteger(days) || days < 1 || days > 800) throw new HttpError(400, 'Ongeldig aantal dagen');
    return days;
  }

  async function loadTarget(id) {
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [Number(id)]);
    if (!rows.length) throw new HttpError(404, 'Gebruiker niet gevonden');
    return rows[0];
  }

  app.patch('/api/users/:id', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    const { name, role, disabled, can_download: canDl } = req.body || {};
    if (role !== undefined && !['member', 'admin'].includes(role)) throw new HttpError(400, 'Ongeldige rol');
    assertCanManage(req.user, target, role);
    const body = req.body || {};
    const setPlan = 'plan' in body;
    const plan = setPlan ? parsePlan(body.plan) : null;
    // extend_days: add days to the current end date (or to today when it has passed);
    // access_until: null = no end date (paid / unlimited).
    const extendDays = body.extend_days !== undefined ? parseDays(body.extend_days) : null;
    const clearUntil = 'access_until' in body && body.access_until === null;
    // max_devices: null = what the package allows; otherwise 1–10 devices at once.
    const setMax = 'max_devices' in body;
    const maxDevices = setMax && body.max_devices !== null && body.max_devices !== '' ? Number(body.max_devices) : null;
    if (setMax && maxDevices !== null && (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 10)) throw new HttpError(400, 'Kies 1 tot 10 apparaten');
    const { rows } = await pool.query(
      `UPDATE users SET name = COALESCE($1, name), role = COALESCE($2, role),
              disabled = COALESCE($3, disabled), can_download = COALESCE($5, can_download),
              plan = CASE WHEN $6 THEN $7 ELSE plan END,
              access_until = CASE WHEN $9 THEN NULL
                WHEN $8::int IS NOT NULL THEN greatest(coalesce(access_until, now()), now()) + make_interval(days => $8::int)
                ELSE access_until END,
              max_devices = CASE WHEN $10 THEN $11::int ELSE max_devices END,
              disabled_reason = CASE WHEN $3::boolean IS NOT NULL THEN NULL ELSE disabled_reason END,
              session_version = session_version + CASE WHEN $3::boolean THEN 1 ELSE 0 END
        WHERE id = $4 RETURNING *`,
      [name ?? null, role ?? null, typeof disabled === 'boolean' ? disabled : null, target.id,
        typeof canDl === 'boolean' ? canDl : null, setPlan, plan, extendDays, clearUntil, setMax, maxDevices]);
    if (disabled === true) await endSessions(target.id, 'Geblokkeerd');
    if (disabled === false) fetched.delete(target.id);
    // A lower limit takes effect right away: the newest logins stay.
    const limit = deviceLimit(rows[0]);
    if ((setMax || setPlan) && limit) {
      await pool.query(
        `UPDATE user_sessions SET ended_at = now(), ended_reason = 'Minder apparaten toegestaan'
          WHERE id IN (SELECT id FROM user_sessions WHERE user_id = $1 AND ended_at IS NULL ORDER BY created_at DESC, id OFFSET $2)`,
        [target.id, limit]);
    }
    res.json({ user: publicUser(rows[0]) });
  }));

  // Where and when someone logged in (newest first): device, IP address, still active or why it ended.
  app.get('/api/users/:id/sessions', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    if (target.role !== 'member') assertCanManage(req.user, target);
    const { rows } = await pool.query(
      `SELECT created_at, last_seen, ip, last_ip, user_agent, ended_at, ended_reason,
              ended_at IS NULL AND last_seen > now() - interval '14 days' AS active
         FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`, [target.id]);
    res.json({ sessions: rows.map(({ user_agent: ua, ...s }) => ({ ...s, device: deviceName(ua) })) });
  }));

  // "Overal uitloggen": ends every login of this person right away.
  app.post('/api/users/:id/logout-all', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    assertCanManage(req.user, target);
    await pool.query('UPDATE users SET session_version = session_version + 1 WHERE id = $1', [target.id]);
    await endSessions(target.id, 'Overal uitgelogd door de beheerder');
    res.json({ ok: true });
  }));

  // New invite link; doubles as "password reset" for someone who is locked out.
  app.post('/api/users/:id/invite', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    assertCanManage(req.user, target);
    const token = await createInvite(target.id);
    res.json({ invite_url: `${baseUrl(req)}/#invite=${token}` });
  }));

  app.delete('/api/users/:id', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    assertCanManage(req.user, target);
    await pool.query('DELETE FROM users WHERE id = $1', [target.id]);
    res.json({ ok: true });
  }));

  // Replace a member's collection permissions: [{ collection_id, can_upload }]
  app.put('/api/users/:id/access', requireUser, requireAdmin, wrap(async (req, res) => {
    const target = await loadTarget(req.params.id);
    assertCanManage(req.user, target);
    const access = Array.isArray(req.body && req.body.access) ? req.body.access : null;
    if (!access) throw new HttpError(400, 'access moet een lijst zijn');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM collection_access WHERE user_id = $1', [target.id]);
      for (const a of access) {
        await client.query(
          'INSERT INTO collection_access (user_id, collection_id, can_upload) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [target.id, Number(a.collection_id), Boolean(a.can_upload)]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23503') throw new HttpError(400, 'Onbekende collectie');
      throw err;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  }));

  // ---------- collections ----------

  app.get('/api/collections', requireUser, wrap(async (req, res) => {
    res.json({ collections: await lib.listCollections(pool, req.user) });
  }));

  function collectionName(name) {
    const clean = String(name || '').trim();
    if (!clean || /[\\/]/.test(clean)) throw new HttpError(400, 'Geef een naam zonder / of \\');
    return clean.slice(0, 120);
  }

  app.post('/api/collections', requireUser, requireAdmin, wrap(async (req, res) => {
    try {
      const { rows } = await pool.query('INSERT INTO collections (name, description, min_plan) VALUES ($1, $2, $3) RETURNING *',
        [collectionName(req.body && req.body.name), String((req.body && req.body.description) || ''), parsePlan(req.body && req.body.min_plan)]);
      res.status(201).json({ collection: rows[0] });
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'Er bestaat al een collectie met deze naam');
      throw err;
    }
  }));

  app.patch('/api/collections/:id', requireUser, requireAdmin, wrap(async (req, res) => {
    const { name, description } = req.body || {};
    const setMinPlan = Boolean(req.body) && 'min_plan' in req.body;
    const minPlan = setMinPlan ? parsePlan(req.body.min_plan) : null;
    try {
      const { rows } = await pool.query(
        `UPDATE collections SET name = COALESCE($1, name), description = COALESCE($2, description),
                min_plan = CASE WHEN $4 THEN $5 ELSE min_plan END WHERE id = $3 RETURNING *`,
        [name === undefined ? null : collectionName(name), description ?? null, Number(req.params.id), setMinPlan, minPlan]);
      if (!rows.length) throw new HttpError(404, 'Collectie niet gevonden');
      res.json({ collection: rows[0] });
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'Er bestaat al een collectie met deze naam');
      throw err;
    }
  }));

  app.delete('/api/collections/:id', requireUser, requireAdmin, wrap(async (req, res) => {
    try {
      const { rowCount } = await pool.query('DELETE FROM collections WHERE id = $1', [Number(req.params.id)]);
      if (!rowCount) throw new HttpError(404, 'Collectie niet gevonden');
    } catch (err) {
      if (err.code === '23503') throw new HttpError(409, 'Verwijder of verplaats eerst de bestanden in deze collectie');
      throw err;
    }
    res.json({ ok: true });
  }));

  // ---------- files ----------

  app.get('/api/files', requireUser, wrap(async (req, res) => {
    const visible = (await lib.listCollections(pool, req.user)).map((c) => c.id);
    const params = [visible];
    let where = 'collection_id = ANY($1)';
    if (req.query.collection_id) { params.push(Number(req.query.collection_id)); where += ` AND collection_id = $${params.length}`; }
    if (req.query.ids) {
      // Fetch specific files (playlist, jingle panel, clocks) — never the whole library.
      const ids = String(req.query.ids).split(',').map(Number).filter(Number.isInteger).slice(0, 1000);
      params.push(ids); where += ` AND id = ANY($${params.length})`;
    }
    if (req.query.genre) {
      params.push(`%${String(req.query.genre).replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where += ` AND coalesce(genre, '') ILIKE $${params.length}`;
    }
    if (req.query.q) {
      // Every word must appear in title, artist or tags: "turbo id" finds "Turbo FM – Station ID".
      for (const word of String(req.query.q).trim().split(/\s+/).slice(0, 6)) {
        params.push(`%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
        where += ` AND (title || ' ' || artist || ' ' || coalesce(genre, '') || ' ' || array_to_string(tags, ' ')) ILIKE $${params.length}`;
      }
    }
    const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 1000));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const order = { name: 'lower(artist), lower(title), id', title: 'lower(title), lower(artist), id' }[req.query.sort] || 'created_at DESC, id DESC';
    // Marks what the person's nonstop filter keeps out of the automatic planning;
    // ?nonstop=blocked lists only those (to review the filter).
    const blocks = await nonstop.loadBlocks(pool, req.user.id);
    const blockedParams = [...params];
    const blocked = blocks.any ? nonstop.blockedSql('f', blocks, blockedParams) : 'FALSE';
    if (req.query.nonstop === 'blocked') where += ` AND ${blocked}`;
    const countParams = req.query.nonstop === 'blocked' ? blockedParams : params;
    const [{ rows }, { rows: [{ n }] }] = await Promise.all([
      pool.query(`SELECT f.*, ${blocked} AS nonstop_blocked FROM audio_files f WHERE ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, blockedParams),
      pool.query(`SELECT count(*)::int AS n FROM audio_files f WHERE ${where}`, countParams),
    ]);
    res.json({ files: rows.map(publicFile), total: n });
  }));

  // Lets the studio notice new music without loading the library.
  app.get('/api/library/stats', requireUser, wrap(async (req, res) => {
    const visible = (await lib.listCollections(pool, req.user)).map((c) => c.id);
    const { rows: [r] } = await pool.query(
      `SELECT count(*)::int AS count, coalesce(max(id), 0) AS newest, count(*) FILTER (WHERE loudness_checked)::int AS measured
         FROM audio_files WHERE collection_id = ANY($1)`, [visible]);
    res.json(r);
  }));

  const upload = multer({
    dest: tmpDir,
    limits: { fileSize: maxUploadMb * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, Boolean(AUDIO_TYPES[path.extname(file.originalname).toLowerCase()])),
  });

  app.post('/api/files', requireUser, upload.single('file'), wrap(async (req, res) => {
    const tmp = req.file && req.file.path;
    try {
      if (!req.file) throw new HttpError(400, `Geen (ondersteund) audiobestand. Toegestaan: ${Object.keys(AUDIO_TYPES).join(', ')}`);
      const collectionId = Number(req.body.collection_id);
      if (!(await lib.collectionAccess(pool, req.user, collectionId)).upload) throw new HttpError(403, 'Geen uploadrechten voor deze collectie');

      // Original names arrive as latin1 from multer; restore UTF-8 (é, ü, ...).
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      // Exactly this file is already in the database: skip it (a member only counts the
      // collections they can see).
      const contentHash = await hashFile(tmp);
      const visible = lib.isAdmin(req.user) ? null : (await lib.listCollections(pool, req.user)).map((c) => c.id);
      const dup = await findDuplicate(pool, contentHash, visible);
      if (dup) {
        return res.status(409).json({
          error: `Staat er al in: ${dup.artist ? `${dup.artist} – ` : ''}${dup.title} (collectie ${dup.collection_name})`,
          duplicate: { ...publicFile(dup), collection_name: dup.collection_name },
        });
      }
      const row = await ingestFile({
        pool, filesDir, source: tmp, move: true, originalName, collectionId, userId: req.user.id, contentHash,
        overrides: { title: req.body.title, artist: req.body.artist, tags: req.body.tags },
      });
      lib.logAccess(pool, req.user.id, row.id, 'upload', 'web');
      // Automatic clean-up (on unless switched off): the same track with the same length
      // already in this collection → the best version stays, the other goes.
      const clean = await duplicates.autoClean(pool, {
        filesDir, transcoder, collectionId, trigger: 'bij uploaden', log: (l) => log(`[dubbel] ${l}`),
      }).catch((err) => { log(`[dubbel] ${err.message}`); return null; });
      if (clean && clean.removed_ids.includes(row.id)) {
        return res.status(409).json({ error: 'Er staat al een betere versie van dit nummer in deze collectie', duplicate: { id: null }, replaced: 0 });
      }
      res.status(201).json({ file: publicFile(row), replaced: clean ? clean.removed : 0 });
    } finally {
      if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }));

  // Which of these content hashes are already in the database (owner and admins: the folder
  // upload on the "Map importeren" page). Lets a folder upload skip files before sending them,
  // so stopping and starting again costs nothing.
  app.post('/api/files/known', requireUser, wrap(async (req, res) => {
    if (!lib.isAdmin(req.user)) throw new HttpError(403, 'Alleen voor beheerders');
    const hashes = (Array.isArray(req.body && req.body.hashes) ? req.body.hashes : [])
      .map(String).filter((x) => /^[0-9a-f]{64}$/.test(x)).slice(0, 500);
    if (!hashes.length) return res.json({ known: [] });
    const { rows } = await pool.query('SELECT DISTINCT content_hash FROM audio_files WHERE content_hash = ANY($1)', [hashes]);
    res.json({ known: rows.map((r) => r.content_hash) });
  }));

  async function editableFile(req) {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    if (!(await lib.collectionAccess(pool, req.user, file.collection_id)).upload) throw new HttpError(403, 'Geen bewerkrechten');
    return file;
  }

  app.patch('/api/files/:id', requireUser, wrap(async (req, res) => {
    const file = await editableFile(req);
    const { title, artist, tags, collection_id: collectionId } = req.body || {};
    if (collectionId !== undefined && !(await lib.collectionAccess(pool, req.user, Number(collectionId))).upload) {
      throw new HttpError(403, 'Geen rechten op de doelcollectie');
    }
    const { rows } = await pool.query(
      `UPDATE audio_files SET title = COALESCE($1, title), artist = COALESCE($2, artist), tags = COALESCE($3, tags),
              collection_id = COALESCE($4, collection_id) WHERE id = $5 RETURNING *`,
      [title ?? null, artist ?? null, Array.isArray(tags) ? tags.map(String) : null,
        collectionId === undefined ? null : Number(collectionId), file.id]);
    res.json({ file: publicFile(rows[0]) });
  }));

  // A better version of the same track: new audio, same id (playlists keep working).
  app.put('/api/files/:id/audio', requireUser, upload.single('file'), wrap(async (req, res) => {
    const tmp = req.file && req.file.path;
    try {
      const file = await editableFile(req);
      if (!req.file) throw new HttpError(400, `Geen (ondersteund) audiobestand. Toegestaan: ${Object.keys(AUDIO_TYPES).join(', ')}`);
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      transcoder.forget(file);
      const row = await replaceAudio({ pool, filesDir, file, source: tmp, move: true, originalName });
      lib.logAccess(pool, req.user.id, file.id, 'upload', 'web');
      res.json({ file: publicFile(row) });
    } finally {
      if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }));

  // ---------- track feedback ----------
  const REPORT_REASONS = {
    quality: 'Slechte geluidskwaliteit', tags: 'Verkeerde titel of artiest', cue: 'Begint of stopt verkeerd',
    volume: 'Te zacht of te hard', wrong: 'Verkeerd nummer / kapot bestand', other: 'Anders',
  };
  app.post('/api/files/:id/report', requireUser, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    const reason = String((req.body && req.body.reason) || '');
    if (!REPORT_REASONS[reason]) throw new HttpError(400, 'Kies wat er niet goed is');
    const note = String(req.body.note || '').trim().slice(0, 1000);
    // One open report per person per track: reporting again updates it.
    const { rows: [open] } = await pool.query("SELECT id FROM track_reports WHERE file_id = $1 AND user_id = $2 AND status = 'open'", [file.id, req.user.id]);
    const { rows: [r] } = open
      ? await pool.query('UPDATE track_reports SET reason = $1, note = $2, created_at = now() WHERE id = $3 RETURNING id', [reason, note, open.id])
      : await pool.query('INSERT INTO track_reports (file_id, user_id, reason, note) VALUES ($1, $2, $3, $4) RETURNING id', [file.id, req.user.id, reason, note]);
    res.status(201).json({ report: { id: r.id } });
  }));
  app.get('/api/reports', requireUser, requireAdmin, wrap(async (req, res) => {
    const status = req.query.status === 'done' ? 'done' : 'open';
    const { rows } = await pool.query(
      `SELECT f.*, r.id AS report_id, r.reason, r.note, r.status AS report_status, r.created_at AS reported_at,
              r.resolved_at, u.name AS user_name
         FROM track_reports r JOIN audio_files f ON f.id = r.file_id LEFT JOIN users u ON u.id = r.user_id
        WHERE r.status = $1 ORDER BY ${status === 'open' ? 'r.created_at' : 'r.resolved_at'} DESC LIMIT 500`, [status]);
    res.json({
      reasons: REPORT_REASONS,
      reports: rows.map((r) => ({
        id: r.report_id, reason: r.reason, reason_label: REPORT_REASONS[r.reason] || r.reason, note: r.note, status: r.report_status,
        created_at: r.reported_at, resolved_at: r.resolved_at, user_name: r.user_name || '(verwijderd)',
        file: publicFile(r),
      })),
    });
  }));
  app.get('/api/reports/count', requireUser, wrap(async (req, res) => {
    if (!lib.isAdmin(req.user)) return res.json({ open: 0, reports: 0, wishes: 0 });
    const { rows: [c] } = await pool.query(
      `SELECT (SELECT count(*)::int FROM track_reports WHERE status = 'open') AS reports,
              (SELECT count(*)::int FROM music_wishes WHERE status = 'open') AS wishes`);
    res.json({ open: c.reports + c.wishes, reports: c.reports, wishes: c.wishes });
  }));

  // ---------- music wishes ----------
  const publicWish = (w) => ({
    id: w.id, artist: w.artist, title: w.title, note: w.note, status: w.status, reply: w.reply,
    created_at: w.created_at, handled_at: w.handled_at, ...(w.user_name !== undefined ? { user_name: w.user_name || '(verwijderd)' } : {}),
  });
  app.post('/api/wishes', requireUser, wrap(async (req, res) => {
    const clean = (v, n) => String(v ?? '').trim().slice(0, n);
    const artist = clean(req.body && req.body.artist, 200); const title = clean(req.body && req.body.title, 200);
    const note = clean(req.body && req.body.note, 1000);
    if (!artist && !title) throw new HttpError(400, 'Vul minstens de artiest of de titel in');
    const { rows: open } = await pool.query(
      "SELECT count(*)::int AS n FROM music_wishes WHERE user_id = $1 AND status = 'open'", [req.user.id]);
    if (open[0].n >= 200) throw new HttpError(429, 'Je hebt al veel openstaande wensen; wacht tot de beheerder ze heeft bekeken');
    const { rows: [dup] } = await pool.query(
      "SELECT * FROM music_wishes WHERE user_id = $1 AND status = 'open' AND lower(artist) = lower($2) AND lower(title) = lower($3)", [req.user.id, artist, title]);
    if (dup) return res.json({ wish: publicWish(dup) });
    const { rows: [w] } = await pool.query(
      'INSERT INTO music_wishes (user_id, artist, title, note) VALUES ($1, $2, $3, $4) RETURNING *', [req.user.id, artist, title, note]);
    res.status(201).json({ wish: publicWish(w) });
  }));
  app.get('/api/wishes/mine', requireUser, wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM music_wishes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [req.user.id]);
    res.json({ wishes: rows.map(publicWish) });
  }));
  app.delete('/api/wishes/:id', requireUser, wrap(async (req, res) => {
    await pool.query("DELETE FROM music_wishes WHERE id = $1 AND user_id = $2 AND status = 'open'", [Number(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));
  app.get('/api/wishes', requireUser, requireAdmin, wrap(async (req, res) => {
    const open = req.query.status !== 'handled';
    const { rows } = await pool.query(
      `SELECT w.*, u.name AS user_name FROM music_wishes w LEFT JOIN users u ON u.id = w.user_id
        WHERE ${open ? "w.status = 'open'" : "w.status <> 'open'"} ORDER BY ${open ? 'w.created_at' : 'w.handled_at'} DESC LIMIT 500`);
    res.json({ wishes: rows.map(publicWish) });
  }));
  app.post('/api/wishes/:id', requireUser, requireAdmin, wrap(async (req, res) => {
    const status = String((req.body && req.body.status) || '');
    if (!['open', 'added', 'rejected'].includes(status)) throw new HttpError(400, 'Ongeldige status');
    const reply = String(req.body.reply ?? '').trim().slice(0, 500);
    const { rows: [w] } = await pool.query(
      `UPDATE music_wishes SET status = $1, reply = $2, handled_at = ${status === 'open' ? 'NULL' : 'now()'} WHERE id = $3 RETURNING *`,
      [status, reply, Number(req.params.id)]);
    if (!w) throw new HttpError(404, 'Wens niet gevonden');
    res.json({ wish: publicWish(w) });
  }));
  app.post('/api/reports/:id/resolve', requireUser, requireAdmin, wrap(async (req, res) => {
    const reopen = Boolean(req.body && req.body.reopen);
    const { rowCount } = await pool.query(
      `UPDATE track_reports SET status = $1, resolved_at = ${reopen ? 'NULL' : 'now()'}, resolved_by = $2 WHERE id = $3`,
      [reopen ? 'open' : 'done', reopen ? null : req.user.id, Number(req.params.id)]);
    if (!rowCount) throw new HttpError(404, 'Melding niet gevonden');
    res.json({ ok: true });
  }));

  // Removes tracks from the library. A copy under storage/files goes too; a linked original
  // ("muziek laten staan") is never touched. Tracks from the music folder are remembered,
  // so the next import round does not add them again.
  async function removeFiles(files) {
    if (!files.length) return 0;
    const paths = files.map((f) => f.source_path).filter(Boolean);
    if (paths.length) {
      await pool.query(
        `INSERT INTO import_removed (source_path) SELECT unnest($1::text[])
         ON CONFLICT (source_path) DO UPDATE SET removed_at = now()`, [paths]);
    }
    const { rowCount } = await pool.query('DELETE FROM audio_files WHERE id = ANY($1)', [files.map((f) => f.id)]);
    for (const file of files) {
      if (!file.link_path) fs.rm(path.join(filesDir, file.storage_key), { force: true }, () => {});
      transcoder.forget(file);
    }
    return rowCount;
  }

  app.delete('/api/files/:id', requireUser, wrap(async (req, res) => {
    const file = await editableFile(req);
    await removeFiles([file]);
    res.json({ ok: true });
  }));

  // Several at once (ticked in the library, or selected in the studio).
  app.post('/api/files/delete', requireUser, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 5000);
    if (!ids.length) throw new HttpError(400, 'Geen nummers opgegeven');
    const { rows: files } = await pool.query('SELECT * FROM audio_files WHERE id = ANY($1)', [ids]);
    const allowed = new Map();
    for (const f of files) {
      if (!allowed.has(f.collection_id)) allowed.set(f.collection_id, (await lib.collectionAccess(pool, req.user, f.collection_id)).upload);
      if (!allowed.get(f.collection_id)) throw new HttpError(403, 'Je mag deze nummers niet verwijderen');
    }
    res.json({ deleted: await removeFiles(files) });
  }));

  function sendAudio(req, res, file, { download } = {}) {
    res.type(file.mime_type);
    if (download) res.attachment(lib.fileName(file));
    res.sendFile(lib.filePath(filesDir, file), (err) => {
      if (err && !res.headersSent) res.status(err.status || 500).end();
    });
  }

  const isFirstChunk = (req) => req.method === 'GET' && !/^bytes=(?!0-)/.test(req.headers.range || '');

  // Alarm: an account that fetches far more different tracks than a broadcast can play
  // (one hour on air is ± 15–20 tracks plus jingles) is most likely being used to copy
  // the library. Only counted in memory (which file ids, for one hour), never stored;
  // the account is blocked until an admin has looked at it. Owner/admins are not counted.
  const ALARM_PER_HOUR = alarmPerHour;
  const fetched = new Map(); // userId -> Map(fileId -> time)
  async function countFetch(user, fileId) {
    if (lib.isAdmin(user)) return;
    const now = Date.now();
    let seen = fetched.get(user.id);
    if (!seen) fetched.set(user.id, (seen = new Map()));
    seen.set(fileId, now);
    for (const [id, at] of seen) if (now - at > 3600 * 1000) seen.delete(id);
    if (seen.size <= ALARM_PER_HOUR) return;
    const reason = `Alarm: ${seen.size} verschillende nummers binnen een uur opgehaald (een uur uitzenden is ± 15–20)`;
    fetched.delete(user.id);
    await pool.query('UPDATE users SET disabled = TRUE, disabled_reason = $2, session_version = session_version + 1 WHERE id = $1', [user.id, reason]);
    await endSessions(user.id, 'Geblokkeerd door het alarm');
    await lib.logAccess(pool, user.id, fileId, 'alarm', reason.slice(0, 200));
    throw new HttpError(403, 'Je account is tijdelijk geblokkeerd wegens ongebruikelijk gebruik. Neem contact op met de beheerder.');
  }

  app.get('/api/files/:id/stream', requireUser, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    if (isFirstChunk(req)) await countFetch(req.user, file.id);
    const download = req.query.download === '1';
    if (download && !lib.canDownload(req.user)) throw new HttpError(403, 'Downloaden is voor jou niet toegestaan');
    res.set('Cache-Control', 'private, no-store');
    // Downloads are always logged (they hand out the file). Plain playing is only
    // logged for owners/admins: what customers play is their own business.
    if (isFirstChunk(req) && (download || lib.isAdmin(req.user))) lib.logAccess(pool, req.user.id, file.id, download ? 'download' : 'play', 'web');
    // Zuinige modus: an MP3 320 version, about 3x less data (never for downloads).
    if (req.query.format === 'mp3' && !download) {
      const small = await transcoder.mp3(file);
      if (small) {
        res.type('audio/mpeg').set('X-Audio-Format', 'mp3-320');
        return res.sendFile(small, (err) => { if (err && !res.headersSent) res.status(err.status || 500).end(); });
      }
    }
    res.set('X-Audio-Format', 'original');
    sendAudio(req, res, file, { download });
  }));

  // Details for the studio's info panel, read from the stored file itself (only when
  // someone clicks a track; a small cache keeps repeated clicks instant). Only what the
  // file really says: missing values stay null, nothing is guessed.
  const detailsCache = new Map();
  app.get('/api/files/:id/details', requireUser, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    let details = detailsCache.get(file.storage_key);
    if (!details) {
      let meta = null;
      try { meta = await mm.parseFile(lib.filePath(filesDir, file), { duration: false, skipCovers: true }); } catch { /* unreadable: no extra details */ }
      const fmt = (meta && meta.format) || {};
      const common = (meta && meta.common) || {};
      const val = (v) => (v === undefined || v === null || v === '' ? null : v);
      details = {
        album: val(common.album), year: val(common.year), track: val(common.track && common.track.no),
        container: val(fmt.container), codec: val(fmt.codec), lossless: typeof fmt.lossless === 'boolean' ? fmt.lossless : null,
        sample_rate: val(fmt.sampleRate), bits_per_sample: val(fmt.bitsPerSample),
        bitrate: fmt.bitrate ? Math.round(fmt.bitrate) : null, channels: val(fmt.numberOfChannels),
        readable: Boolean(meta),
      };
      detailsCache.set(file.storage_key, details);
      if (detailsCache.size > 500) detailsCache.delete(detailsCache.keys().next().value);
    }
    res.json({ file: publicFile(file), details, size_bytes: Number(file.size_bytes) });
  }));

  // Cue points. The studio's silence analysis stores what it finds: anyone who may play
  // the file may do that, as it is derived from the audio itself. With manual: true they
  // come from the mix editor: admins only, and the analysis never overwrites them.
  app.put('/api/files/:id/cues', requireUser, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    const { cue_in: cueIn, mix_out: mixOut, cue_out: cueOut, manual } = req.body || {};
    if (manual && !lib.isAdmin(req.user)) throw new HttpError(403, 'Alleen voor beheerders');
    const values = [cueIn, mixOut, cueOut].map(Number);
    if (values.some((v) => !Number.isFinite(v) || v < 0) || !(values[0] <= values[1] && values[1] <= values[2] && values[0] < values[2])) {
      throw new HttpError(400, 'Ongeldige cue-punten');
    }
    const duration = file.duration_seconds === null ? null : Number(file.duration_seconds);
    if (manual && duration !== null && values[2] > duration + 0.5) throw new HttpError(400, 'Einde ligt na het einde van het bestand');
    // The analysis never replaces points set by hand (an older studio may still try).
    const { rows } = await pool.query(
      `UPDATE audio_files SET cue_in = $1, mix_out = $2, cue_out = $3, cues_manual = $5
        WHERE id = $4 AND ($5 OR NOT cues_manual) RETURNING *`, [...values, file.id, Boolean(manual)]);
    res.json({ file: publicFile(rows[0] || file) });
  }));

  // Where the vocals start (null = not set): the talk-over countdown in the studio. Admins only.
  app.put('/api/files/:id/intro', requireUser, requireAdmin, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    const raw = req.body ? req.body.intro_end : undefined;
    const value = raw === null || raw === '' ? null : Number(raw);
    const duration = file.duration_seconds === null ? null : Number(file.duration_seconds);
    if (value !== null && (!Number.isFinite(value) || value < 0 || (duration !== null && value > duration + 0.5))) throw new HttpError(400, 'Ongeldig begin van de zang');
    const { rows } = await pool.query('UPDATE audio_files SET intro_end = $1 WHERE id = $2 RETURNING *', [value === null ? null : Math.round(value * 1000) / 1000, file.id]);
    res.json({ file: publicFile(rows[0]) });
  }));

  // Back to automatic: the next time the track is loaded, the studio measures it again.
  app.delete('/api/files/:id/cues', requireUser, requireAdmin, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    const { rows } = await pool.query(
      'UPDATE audio_files SET cue_in = NULL, mix_out = NULL, cue_out = NULL, cues_manual = FALSE WHERE id = $1 RETURNING *', [file.id]);
    res.json({ file: publicFile(rows[0]) });
  }));

  // Naadloos aansluiten on/off for one or more files. It changes how the track plays
  // for everyone, so it needs upload rights on the collection (or admin).
  app.put('/api/files/segue', requireUser, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 1000);
    if (!ids.length) throw new HttpError(400, 'Geen bestanden opgegeven');
    const { rows: files } = await pool.query('SELECT id, collection_id FROM audio_files WHERE id = ANY($1)', [ids]);
    const allowed = new Map();
    for (const f of files) {
      if (!allowed.has(f.collection_id)) allowed.set(f.collection_id, (await lib.collectionAccess(pool, req.user, f.collection_id)).upload);
      if (!allowed.get(f.collection_id)) throw new HttpError(403, 'Je mag deze nummers niet aanpassen');
    }
    const { rows } = await pool.query('UPDATE audio_files SET segue = $1 WHERE id = ANY($2) RETURNING id, segue', [Boolean(req.body.segue), files.map((f) => f.id)]);
    res.json({ files: rows });
  }));

  // Move tracks to another collection ("indelen"). Needs upload rights on the tracks' own
  // collections and on the target. Playlists, hour clocks, jingle buttons and favourites keep
  // working: they point at the track, not at the collection.
  app.put('/api/files/move', requireUser, wrap(async (req, res) => {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 5000);
    const target = Number(req.body && req.body.collection_id);
    if (!ids.length) throw new HttpError(400, 'Geen nummers opgegeven');
    if (!Number.isInteger(target) || !(await lib.collectionAccess(pool, req.user, target)).upload) throw new HttpError(403, 'Geen rechten op de doelcollectie');
    const { rows: files } = await pool.query('SELECT id, collection_id FROM audio_files WHERE id = ANY($1)', [ids]);
    const allowed = new Map();
    for (const f of files) {
      if (!allowed.has(f.collection_id)) allowed.set(f.collection_id, (await lib.collectionAccess(pool, req.user, f.collection_id)).upload);
      if (!allowed.get(f.collection_id)) throw new HttpError(403, 'Je mag deze nummers niet verplaatsen');
    }
    const { rowCount } = await pool.query('UPDATE audio_files SET collection_id = $1 WHERE id = ANY($2) AND collection_id <> $1', [target, files.map((f) => f.id)]);
    res.json({ moved: rowCount });
  }));

  // ---------- studio (Audio OnAir Turbo) ----------

  // Nonstop filter (per person): what the uurklok never plans for them.
  app.get('/api/me/nonstop-blocks', requireUser, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT b.id, b.kind, b.value, f.title, f.artist FROM nonstop_blocks b
         LEFT JOIN audio_files f ON f.id = CASE WHEN b.kind = 'file' THEN b.value::int END
        WHERE b.user_id = $1 ORDER BY b.kind, lower(b.value)`, [req.user.id]);
    res.json({ blocks: rows });
  }));
  app.post('/api/me/nonstop-blocks', requireUser, wrap(async (req, res) => {
    let block;
    try { block = nonstop.cleanBlock(req.body); } catch (err) { throw new HttpError(err.status || 400, err.message); }
    const { rows } = await pool.query(
      `INSERT INTO nonstop_blocks (user_id, kind, value) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, kind, value) DO UPDATE SET value = EXCLUDED.value RETURNING id, kind, value`, [req.user.id, block.kind, block.value]);
    res.json({ block: rows[0] });
  }));
  app.delete('/api/me/nonstop-blocks/:id', requireUser, wrap(async (req, res) => {
    await pool.query('DELETE FROM nonstop_blocks WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.user.id]);
    res.json({ ok: true });
  }));
  // Genres in the visible library, most used first (for the filter's genre list).
  app.get('/api/genres', requireUser, wrap(async (req, res) => {
    const visible = (await lib.listCollections(pool, req.user)).map((c) => c.id);
    const { rows } = await pool.query(
      `SELECT g AS genre, count(*)::int AS count FROM audio_files f,
              regexp_split_to_table(coalesce(f.genre, ''), '\\s*[,;/]\\s*') AS g
        WHERE f.collection_id = ANY($1) AND g <> '' GROUP BY g ORDER BY count(*) DESC, g LIMIT 300`, [visible]);
    res.json({ genres: rows });
  }));

  app.get('/api/me/settings', requireUser, wrap(async (req, res) => {
    const { rows } = await pool.query('SELECT data FROM user_settings WHERE user_id = $1', [req.user.id]);
    res.json({ settings: rows.length ? rows[0].data : {} });
  }));

  app.put('/api/me/settings', requireUser, wrap(async (req, res) => {
    const settings = req.body && req.body.settings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new HttpError(400, 'settings moet een object zijn');
    if (JSON.stringify(settings).length > 200000) throw new HttpError(413, 'Instellingen zijn te groot');
    await pool.query(
      `INSERT INTO user_settings (user_id, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [req.user.id, settings]);
    res.json({ ok: true });
  }));

  // The studio reports each item it starts; null file_id means "nothing on air".
  app.post('/api/now-playing', requireUser, wrap(async (req, res) => {
    const fileId = req.body && req.body.file_id;
    if (fileId === null) {
      await pool.query('DELETE FROM station_now_playing WHERE user_id = $1', [req.user.id]);
      return res.json({ now_playing: null });
    }
    const file = await lib.readableFile(pool, req.user, Number(fileId));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    const length = file.cue_out !== null ? Number(file.cue_out) - Number(file.cue_in || 0) : file.duration_seconds;
    await pool.query(
      `INSERT INTO station_now_playing (user_id, file_id, title, artist, duration_seconds, started_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (user_id) DO UPDATE SET file_id = EXCLUDED.file_id, title = EXCLUDED.title, artist = EXCLUDED.artist,
         duration_seconds = EXCLUDED.duration_seconds, started_at = now()`,
      [req.user.id, file.id, file.title, file.artist, length]);
    lib.logAccess(pool, req.user.id, file.id, 'onair', 'studio');
    // Always the station of whoever is logged in (by account, not by code), so it works
    // the same when the code was made after logging in.
    res.json({ ok: true, station: await stationKey(req.user) });
  }));

  // Every account has a code; this only fills one in for an account that somehow has none.
  async function stationKey(user) {
    if (user.station_key) return user.station_key;
    const { rows: [u] } = await pool.query(
      'UPDATE users SET station_key = coalesce(station_key, $1) WHERE id = $2 RETURNING station_key', [auth.randomToken(), user.id]);
    user.station_key = u.station_key;
    return u.station_key;
  }

  // Your own links: the public "Nu op de radio" page and the now-playing data for RDS
  // (TurboMPX) or a website, plus what this server has on air for you right now, so you
  // can check that the studio is really reporting here.
  app.get('/api/me/station-link', requireUser, wrap(async (req, res) => {
    const key = await stationKey(req.user);
    const { rows: [current] } = await pool.query(
      'SELECT title, artist, started_at FROM station_now_playing WHERE user_id = $1', [req.user.id]);
    const { rows: [last] } = await pool.query(
      "SELECT created_at FROM access_log WHERE user_id = $1 AND action = 'onair' ORDER BY created_at DESC LIMIT 1", [req.user.id]);
    res.json({
      station_key: key,
      url: req.user.role === 'owner' ? `${baseUrl(req)}/nu.html` : `${baseUrl(req)}/nu.html?station=${key}`,
      page_url: `${baseUrl(req)}/nu.html?station=${key}`,
      now_playing_url: `${baseUrl(req)}/api/now-playing?station=${key}`,
      now_playing: current || null,
      last_report_at: last ? last.created_at : null,
    });
  }));

  // Public: what is on air now plus the last few items (for a website, RDS, a studio screen).
  // Without ?station= it shows the owner's station; with it, that person's station.
  app.get('/api/now-playing', wrap(async (req, res) => {
    const station = String(req.query.station || '');
    const { rows: [who] } = station
      ? await pool.query('SELECT id FROM users WHERE station_key = $1 AND NOT disabled', [station])
      : await pool.query("SELECT id FROM users WHERE role = 'owner' LIMIT 1");
    if (!who) throw new HttpError(404, 'Onbekend station');
    const { rows } = await pool.query('SELECT title, artist, duration_seconds, started_at FROM station_now_playing WHERE user_id = $1', [who.id]);
    const { rows: recent } = await pool.query(
      `SELECT f.title, f.artist, l.created_at AS started_at FROM access_log l JOIN audio_files f ON f.id = l.file_id
        WHERE l.action = 'onair' AND l.user_id = $1 ORDER BY l.created_at DESC LIMIT 11`, [who.id]);
    const current = rows[0] ? { ...rows[0], duration_seconds: num(rows[0].duration_seconds) } : null;
    res.set('Access-Control-Allow-Origin', '*').json({ now_playing: current, recent: current ? recent.slice(1) : recent.slice(0, 10) });
  }));

  app.use('/api', createClockRouter({ pool, requireUser, requireAdmin, wrap, HttpError }));

  // ---------- map importeren (owner/admins) ----------
  const asHttp = (fn) => wrap(async (req, res) => {
    try { await fn(req, res); } catch (err) { throw err.status ? new HttpError(err.status, err.message) : err; }
  });
  app.get('/api/import/folders', requireUser, requireAdmin, asHttp(async (req, res) => {
    res.json({ available: importer.available(), folders: importer.listFolders(), jobs: await importer.recent() });
  }));
  app.post('/api/import/jobs', requireUser, requireAdmin, asHttp(async (req, res) => {
    const job = await importer.start({ folders: req.body && req.body.folders, userId: req.user.id });
    res.status(201).json({ job: await importer.status(job.id) });
  }));
  app.get('/api/import/jobs/:id', requireUser, requireAdmin, asHttp(async (req, res) => {
    const job = await importer.status(Number(req.params.id));
    if (!job) throw new HttpError(404, 'Import niet gevonden');
    res.json({ job });
  }));
  app.get('/api/import/jobs/:id/items', requireUser, requireAdmin, asHttp(async (req, res) => {
    const which = ['failed', 'duplicate', 'added', 'known'].includes(req.query.status) ? req.query.status : 'failed';
    res.json({ items: await importer.items(Number(req.params.id), which) });
  }));
  app.post('/api/import/jobs/:id/:action', requireUser, requireAdmin, asHttp(async (req, res) => {
    const id = Number(req.params.id);
    const act = { pause: importer.pause, resume: importer.resume, cancel: importer.cancel, retry: importer.retryFailed }[req.params.action];
    if (!act) throw new HttpError(404, 'Onbekende actie');
    await act(id);
    res.json({ job: await importer.status(id) });
  }));

  // ---------- dubbele nummers (owner/admins) ----------
  app.get('/api/duplicates', requireUser, requireAdmin, asHttp(async (req, res) => {
    const method = req.query.method === 'meta' ? 'meta' : 'hash';
    const result = await duplicates.findGroups(pool, method);
    const { rows: [h] } = await pool.query(
      'SELECT count(*) FILTER (WHERE content_hash IS NULL AND NOT hash_failed)::int AS todo, count(*)::int AS total FROM audio_files');
    res.json({ ...result, hash_todo: h.todo, total_files: h.total });
  }));
  app.post('/api/duplicates/remove', requireUser, requireAdmin, asHttp(async (req, res) => {
    const method = req.body && req.body.method === 'meta' ? 'meta' : 'hash';
    const { removed, files } = await duplicates.removeDuplicates(pool, req.body && req.body.groups, { method, userId: req.user.id });
    duplicates.deleteStoredFiles(filesDir, files, transcoder);
    for (const f of files) lib.logAccess(pool, req.user.id, null, 'dedupe', `${f.artist ? `${f.artist} - ` : ''}${f.title}`);
    res.json({ removed, bytes: files.reduce((n, f) => n + Number(f.size_bytes), 0) });
  }));
  // "Alle dubbele verwijderen": dry_run counts first (for the confirmation), then it runs.
  let removingAll = false;
  app.post('/api/duplicates/remove-all', requireUser, requireAdmin, asHttp(async (req, res) => {
    const method = req.body && req.body.method === 'meta' ? 'meta' : 'hash';
    const dryRun = Boolean(req.body && req.body.dry_run);
    if (!dryRun && removingAll) throw new HttpError(409, 'Er wordt al opgeruimd; wacht even');
    if (!dryRun) removingAll = true;
    try {
      res.json(await duplicates.removeAll(pool, {
        method, dryRun, userId: req.user.id, filesDir, transcoder, log: (l) => log(`[dubbel] ${l}`),
      }));
    } finally { if (!dryRun) removingAll = false; }
  }));
  app.get('/api/duplicates/settings', requireUser, requireAdmin, asHttp(async (req, res) => {
    res.json({ after_import: await duplicates.autoSetting(pool), last_run: await duplicates.lastRun(pool), trash_days: duplicates.TRASH_DAYS });
  }));
  app.put('/api/duplicates/settings', requireUser, requireAdmin, asHttp(async (req, res) => {
    res.json({ after_import: await duplicates.setAutoSetting(pool, req.body && req.body.after_import) });
  }));
  app.get('/api/duplicates/log', requireUser, requireAdmin, asHttp(async (req, res) => {
    res.json({ log: await duplicates.readLog(pool, Math.min(5000, Number(req.query.limit) || 500)) });
  }));

  app.get('/api/activity', requireUser, requireAdmin, wrap(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT l.action, l.client, l.created_at, u.name AS user_name, f.title, f.artist
         FROM access_log l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN audio_files f ON f.id = l.file_id
        -- What customers play stays private; downloads, links and uploads stay visible.
        WHERE NOT (l.action IN ('onair', 'play') AND (u.role IS NULL OR u.role = 'member'))
        ORDER BY l.created_at DESC LIMIT 200`);
    res.json({ activity: rows });
  }));

  // ---------- integrations: mAirList & other playout software ----------
  // Every link carries the user's personal API token, so permissions follow the user
  // and revoking/regenerating the token immediately cuts off all old links.

  const tokenUser = wrap(async (req, res, next) => {
    const { rows } = await pool.query('SELECT * FROM users WHERE api_token_hash = $1 AND NOT disabled', [auth.sha256(req.params.token)]);
    if (!rows.length || !lib.isActive(rows[0]) || !lib.canDownload(rows[0])) throw new HttpError(401, 'Ongeldige of ingetrokken token');
    req.user = rows[0];
    next();
  });

  const streamUrl = (req, f) => `${baseUrl(req)}/m/${req.params.token}/files/${f.id}/${encodeURIComponent(lib.fileName(f))}`;

  function m3u(req, res, files, name) {
    const lines = ['#EXTM3U', `#PLAYLIST:${name}`];
    for (const f of files) {
      const label = f.artist ? `${f.artist} - ${f.title}` : f.title;
      lines.push(`#EXTINF:${f.duration_seconds ? Math.round(Number(f.duration_seconds)) : -1},${label.replace(/[\r\n]/g, ' ')}`);
      lines.push(streamUrl(req, f));
    }
    res.type('audio/x-mpegurl; charset=utf-8').attachment(`${lib.safeName(name)}.m3u8`).send(lines.join('\r\n') + '\r\n');
  }

  app.get('/m/:token/files/:id/:name?', tokenUser, wrap(async (req, res) => {
    const file = await lib.readableFile(pool, req.user, Number(req.params.id));
    if (!file) throw new HttpError(404, 'Bestand niet gevonden');
    if (isFirstChunk(req)) { await countFetch(req.user, file.id); lib.logAccess(pool, req.user.id, file.id, 'stream', req.headers['user-agent']); }
    sendAudio(req, res, file);
  }));

  app.get('/m/:token/collections/:id.m3u8?', tokenUser, wrap(async (req, res) => {
    const collectionId = Number(req.params.id);
    if (!(await lib.collectionAccess(pool, req.user, collectionId)).read) throw new HttpError(404, 'Collectie niet gevonden');
    const { rows: [collection] } = await pool.query('SELECT * FROM collections WHERE id = $1', [collectionId]);
    const { rows } = await pool.query('SELECT * FROM audio_files WHERE collection_id = $1 ORDER BY artist, title', [collectionId]);
    m3u(req, res, rows, collection.name);
  }));

  app.get('/m/:token/all.m3u8?', tokenUser, wrap(async (req, res) => {
    const visible = (await lib.listCollections(pool, req.user)).map((c) => c.id);
    const { rows } = await pool.query('SELECT * FROM audio_files WHERE collection_id = ANY($1) ORDER BY artist, title', [visible]);
    m3u(req, res, rows, 'Audio Vault');
  }));

  // Machine-readable catalogue for scripts or other software.
  app.get('/m/:token/library.json', tokenUser, wrap(async (req, res) => {
    const collections = await lib.listCollections(pool, req.user);
    const { rows } = await pool.query('SELECT * FROM audio_files WHERE collection_id = ANY($1) ORDER BY artist, title', [collections.map((c) => c.id)]);
    res.json({
      collections: collections.map((c) => ({
        id: c.id, name: c.name, description: c.description,
        files: rows.filter((f) => f.collection_id === c.id).map((f) => ({ ...publicFile(f), url: streamUrl(req, f) })),
      })),
    });
  }));

  // The Windows WebDAV client probes the server root before mounting /dav/.
  app.options('/', (req, res) => res.set({ DAV: '1', 'MS-Author-Via': 'DAV', Allow: 'OPTIONS, GET, HEAD' }).end());
  app.use('/dav', createDavRouter({ pool, filesDir }));

  // ---------- web UI ----------

  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Bestand is groter dan ${maxUploadMb} MB` : err.message });
    }
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Er ging iets mis op de server' });
  });

  app.locals.folderImporter = importer;
  app.locals.startNightlyClean = (opts = {}) => duplicates.startNightlyClean({
    pool, filesDir, log: (l) => log(`[dubbel] ${l}`), ...opts,
  });
  return app;
}

module.exports = { createApp };
