import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID = 'side-ask';
const ARTIFACTS = ['main.js', 'manifest.json', 'styles.css'];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(scriptDir, '..');

function usage() {
  return [
    'Usage: node scripts/install.mjs --vault <path>',
    '',
    'Copies the built plugin files (main.js, manifest.json, styles.css) into',
    '<path>/.obsidian/plugins/side-ask/.',
    '',
    'Run `npm run build` first.',
  ].join('\n');
}

function fail(message) {
  console.error(`Error: ${message}`);
  console.error('');
  console.error(usage());
  process.exit(1);
}

function parseArgs(argv) {
  let vault;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    }
    if (arg === '--vault') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        fail('--vault requires a path.');
      }
      vault = value;
      i += 1;
    } else if (arg.startsWith('--vault=')) {
      vault = arg.slice('--vault='.length);
      if (!vault) fail('--vault requires a path.');
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return { vault };
}

const { vault } = parseArgs(process.argv.slice(2));

if (!vault) {
  fail('Missing required --vault <path> argument.');
}

const vaultDir = path.resolve(vault);

let vaultStat;
try {
  vaultStat = fs.statSync(vaultDir);
} catch {
  fail(`Vault path does not exist: ${vaultDir}`);
}
if (!vaultStat.isDirectory()) {
  fail(`Vault path is not a directory: ${vaultDir}`);
}

const obsidianDir = path.join(vaultDir, '.obsidian');
let obsidianStat;
try {
  obsidianStat = fs.statSync(obsidianDir);
} catch {
  fail(`Not an Obsidian vault (missing .obsidian/): ${vaultDir}`);
}
if (!obsidianStat.isDirectory()) {
  fail(`Not an Obsidian vault (.obsidian is not a directory): ${vaultDir}`);
}

const missing = [];
for (const name of ARTIFACTS) {
  const artifactPath = path.join(pluginDir, name);
  if (!fs.existsSync(artifactPath)) {
    missing.push(name);
  }
}
if (missing.length > 0) {
  console.error(`Error: Missing built plugin artifact(s): ${missing.join(', ')}`);
  console.error('Run npm run build first.');
  process.exit(1);
}

const targetDir = path.join(obsidianDir, 'plugins', PLUGIN_ID);
fs.mkdirSync(targetDir, { recursive: true });

for (const name of ARTIFACTS) {
  fs.copyFileSync(path.join(pluginDir, name), path.join(targetDir, name));
}

console.log(`Installed Side-Ask into ${targetDir}`);
console.log(`Copied: ${ARTIFACTS.join(', ')}`);
console.log('Left untouched: data.json, threads/, .obsidian/community-plugins.json');

if (fs.existsSync(path.join(vaultDir, '.git'))) {
  console.log('');
  console.log('Warning: this vault has a .git directory.');
  console.log('  Installing plugin builds into a git-synced vault may push main.js,');
  console.log('  manifest.json, and styles.css to the remote repository.');
  console.log('  Your chats under threads/ are protected: the plugin writes');
  console.log('  threads/.gitignore containing "*" before saving any thread data.');
}

console.log('');
console.log('Next steps:');
console.log('  1. Reload Obsidian (or reopen the vault).');
console.log('  2. Enable Side-Ask under Settings -> Community plugins.');
console.log('  3. Open Side-Ask settings and click "Detect local CLIs".');
