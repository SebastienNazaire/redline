// Copies the parts of harper.js the extension needs into extension/vendor/harper.
// Browser extensions can't load code from the internet, so the engine ships inside the extension.
// Run after bumping the harper.js version in package.json: npm install && npm run vendor
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.join(root, 'node_modules', 'harper.js');
const dist = path.join(pkgDir, 'dist');
const out = path.join(root, 'extension', 'vendor', 'harper');

if (!fs.existsSync(dist)) {
  console.error('harper.js is not installed. Run `npm install` first.');
  process.exit(1);
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// index.js imports a hashed BinaryModule-*.js chunk; copy whichever one this version ships.
const files = fs.readdirSync(dist).filter((f) =>
  f === 'index.js' || /^BinaryModule-.*\.js$/.test(f) || f === 'harper_wasm_slim_bg.wasm');
for (const f of files) fs.copyFileSync(path.join(dist, f), path.join(out, f));
fs.copyFileSync(path.join(pkgDir, 'LICENSE'), path.join(out, 'LICENSE'));

const { version } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(out, 'VERSION'), `harper.js ${version}\n`);
console.log(`Vendored harper.js ${version}: ${files.join(', ')}`);
