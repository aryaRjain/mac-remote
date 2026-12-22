import { existsSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const LABEL = 'com.local.macremote';
const AGENTS_DIR = join(os.homedir(), 'Library', 'LaunchAgents');
const PLIST_PATH = join(AGENTS_DIR, `${LABEL}.plist`);
const LOGS_DIR = join(rootDir, 'logs');
const OUT_LOG = join(LOGS_DIR, 'macremote.out.log');
const ERR_LOG = join(LOGS_DIR, 'macremote.err.log');

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function generatePlist({ useCaffeinate = false } = {}) {
  const nodeBin = process.execPath;
  const serverScript = join(rootDir, 'server.js');
  const args = useCaffeinate
    ? ['/usr/bin/caffeinate', '-s', nodeBin, serverScript]
    : [nodeBin, serverScript];

  const argsXml = args.map((a) => `    <string>${escapeXml(a)}</string>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(rootDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MACREMOTE_LAUNCHAGENT</key>
    <string>1</string>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(OUT_LOG)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(ERR_LOG)}</string>
</dict>
</plist>
`;
}

const action = process.argv[2] || 'status';
const useCaffeinate = process.argv.includes('--caffeinate') || process.env.CAFFEINATE === '1';

if (action === 'print') {
  process.stdout.write(generatePlist({ useCaffeinate }));
  process.exit(0);
}

if (action === 'install') {
  mkdirSync(AGENTS_DIR, { recursive: true });
  mkdirSync(LOGS_DIR, { recursive: true });
  const plist = generatePlist({ useCaffeinate });
  writeFileSync(PLIST_PATH, plist, 'utf8');
  execFileSync('plutil', ['-lint', PLIST_PATH], { stdio: 'inherit' });
  try {
    execFileSync('launchctl', ['unload', PLIST_PATH], { stdio: 'ignore' });
  } catch {
    // Not loaded yet.
  }
  execFileSync('launchctl', ['load', PLIST_PATH], { stdio: 'inherit' });
  console.log(`\nInstalled and started ${LABEL}${useCaffeinate ? ' (with caffeinate -s)' : ''}.`);
  console.log(`Logs: ${OUT_LOG}`);
  console.log(`      ${ERR_LOG}`);
  console.log('Tip:  Rotate logs periodically if they grow large.');
} else if (action === 'uninstall') {
  if (existsSync(PLIST_PATH)) {
    try {
      execFileSync('launchctl', ['unload', PLIST_PATH], { stdio: 'ignore' });
    } catch {
      // Already unloaded.
    }
    unlinkSync(PLIST_PATH);
    console.log(`Uninstalled ${LABEL} (${PLIST_PATH}).`);
  } else {
    console.log(`${LABEL} is not installed.`);
  }
} else {
  const installed = existsSync(PLIST_PATH);
  console.log(`LaunchAgent file: ${installed ? 'INSTALLED' : 'NOT INSTALLED'} (${PLIST_PATH})`);
  if (installed) {
    try {
      const out = execFileSync('launchctl', ['list', LABEL], { encoding: 'utf8' });
      console.log(out.trim());
    } catch {
      console.log('Status: not currently loaded in launchctl.');
    }
    console.log(`Logs: ${OUT_LOG}`);
    console.log(`      ${ERR_LOG}`);
  }
}
