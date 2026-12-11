// Puts the server (src, public) in solo/server, which the installer ships inside the
// app (resources\app\server). Its modules (express, pg, ...) are dependencies of Solo
// itself: electron-builder leaves out node_modules folders in extra resources, so the
// server cannot bring its own. Run before electron-builder (npm run dist).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const out = path.join(__dirname, 'server');

// The server's modules must be in Solo's package.json, at the version the server uses.
const lock = require(path.join(root, 'package-lock.json'));
const soloDeps = require('./package.json').dependencies || {};
const wrong = Object.keys(require(path.join(root, 'package.json')).dependencies).filter((d) => {
  const want = lock.packages[`node_modules/${d}`].version;
  if (soloDeps[d] !== want) { console.error(`solo/package.json: "${d}" moet "${want}" zijn (nu ${soloDeps[d] || 'ontbreekt'})`); return true; }
  return false;
});
if (wrong.length) process.exit(1);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const item of ['src', 'public', 'package.json']) {
  fs.cpSync(path.join(root, item), path.join(out, item), { recursive: true });
}
console.log(`Server klaar in ${out}`);
