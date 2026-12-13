// @ts-check
// Allowlist runtime dependencies. Never copy a private workspace or config file.
const fs = require('node:fs'),
  path = require('node:path'),
  cp = require('node:child_process');
const { orderedCrmMigrations } = require('../src/db/crmMigrationManifest');
const { hash } = require('./common');
const backend = path.join(__dirname, '..');
const output = path.join(backend, '.revenue-local/build');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const sources = [
  ...fs
    .readdirSync(__dirname)
    .filter((f) => f.endsWith('.js') && f !== 'build.js')
    .map((f) => 'revenue/' + f),
  ...['app.js', 'bridge.js', 'lead.js', 'styles.css', 'index.html', 'lead.html'].map((f) => 'revenue/web/' + f),
  ...['schools.csv', 'google-ads.csv'].map((f) => 'revenue/templates/' + f),
  'src/db/crmMigrationManifest.js',
  'src/assets/brand-logo.png',
  ...orderedCrmMigrations().map((m) => 'src/db/migrations/' + m.file),
  ...['normalization', 'importParser', 'limits'].map((f) => 'src/services/crm/' + f + '.js'),
];
const manifest = {};
for (const file of sources) {
  const src = path.join(backend, file),
    dest = path.join(output, file);
  if (src.endsWith('.js')) cp.execFileSync(process.execPath, ['--check', src]);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  manifest[file] = hash(fs.readFileSync(dest));
}
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('Revenue runtime assembled · ' + sources.length + ' source and asset files');
