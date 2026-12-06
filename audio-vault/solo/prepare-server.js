// Puts the server (src, public, its production modules) in solo/server, which the
// installer ships as resources/server. Run before electron-builder (npm run dist).
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const root = path.join(__dirname, '..');
const out = path.join(__dirname, 'server');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const item of ['src', 'public', 'package.json', 'package-lock.json']) {
  fs.cpSync(path.join(root, item), path.join(out, item), { recursive: true });
}
execSync('npm ci --omit=dev --no-audit --no-fund', { cwd: out, stdio: 'inherit' });
console.log(`Server klaar in ${out}`);
