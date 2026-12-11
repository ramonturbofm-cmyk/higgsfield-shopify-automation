const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function createPool(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  // Hosted Postgres (Render, Neon, Supabase, ...) needs TLS; a local server usually doesn't.
  const local = /@(localhost|127\.0\.0\.1)(:|\/)|host=\/|^postgres(ql)?:\/\/\/?[^@]*$/.test(connectionString);
  const ssl = process.env.DATABASE_SSL
    ? process.env.DATABASE_SSL === 'true' && { rejectUnauthorized: false }
    : !local && { rejectUnauthorized: false };
  return new Pool({ connectionString, ssl: ssl || undefined });
}

async function migrate(pool) {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  await ensureStationKeys(pool);
}

// Every account has a station code (RDS / TurboMPX read /api/now-playing?station=<code>).
// New accounts get one when they are made; older accounts without one get it here.
async function ensureStationKeys(pool) {
  const { randomToken } = require('./auth');
  const { rows } = await pool.query('SELECT id FROM users WHERE station_key IS NULL');
  for (const { id } of rows) {
    await pool.query('UPDATE users SET station_key = $1 WHERE id = $2 AND station_key IS NULL', [randomToken(), id]);
  }
  return rows.length;
}

module.exports = { createPool, migrate, ensureStationKeys };
