import { existsSync, statSync, unlinkSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

function checkCommand(cmd, args = ['--version']) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split('\n')[0];
  } catch {
    return null;
  }
}

function checkPortFree(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once('error', (err) => resolve(err.code === 'EADDRINUSE' ? false : true))
      .once('listening', () => {
        tester.close(() => resolve(true));
      })
      .listen(port, host);
  });
}

function checkHelperFreshness(name) {
  const src = join(rootDir, `${name}.swift`);
  const bin = join(rootDir, name);
  if (!existsSync(src)) return { name, status: 'missing-src' };
  if (!existsSync(bin)) return { name, status: 'needs-build' };
  const srcStat = statSync(src);
  const binStat = statSync(bin);
  if (srcStat.mtimeMs > binStat.mtimeMs) return { name, status: 'stale' };
  return { name, status: 'ok' };
}

function checkAccessibility() {
  const bin = join(rootDir, 'mac-input');
  if (!existsSync(bin)) return Promise.resolve({ granted: false, reason: 'mac-input not compiled' });
  return new Promise((resolve) => {
    const proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    let resolved = false;
    const done = (val) => {
      if (resolved) return;
      resolved = true;
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors.
      }
      resolve(val);
    };
    const timer = setTimeout(() => done({ granted: false, reason: 'timeout' }), 2000);
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (typeof msg.accessibility === 'boolean') {
          clearTimeout(timer);
          done({ granted: msg.accessibility, displays: msg.displays ?? 1 });
        }
      } catch {
        // Ignore non-JSON.
      }
    });
    proc.on('error', () => {
      clearTimeout(timer);
      done({ granted: false, reason: 'spawn error' });
    });
  });
}

function checkScreenRecording() {
  const tmpFile = join(os.tmpdir(), `macremote-doctor-${process.pid}.jpg`);
  try {
    execFileSync('screencapture', ['-x', '-t', 'jpg', '-D', '1', tmpFile], {
      stdio: 'ignore',
      timeout: 5000,
    });
    const st = statSync(tmpFile);
    unlinkSync(tmpFile);
    return st.size > 256;
  } catch {
    try {
      if (existsSync(tmpFile)) unlinkSync(tmpFile);
    } catch {
      // Ignore.
    }
    return false;
  }
}

async function main() {
  console.log('\n=== MacRemote Doctor ===\n');

  const nodeVer = process.version;
  const macVer = checkCommand('sw_vers', ['-productVersion']) || os.release();
  const swiftVer = checkCommand('swiftc', ['--version']);
  console.log(`macOS:          ${macVer} (${os.arch()})`);
  console.log(`Node.js:        ${nodeVer}`);
  console.log(`swiftc:         ${swiftVer || 'NOT FOUND (install Xcode Command Line Tools)'}`);

  // Check helpers and rebuild ONLY if missing or stale.
  const inputCheck = checkHelperFreshness('mac-input');
  const streamCheck = checkHelperFreshness('mac-stream');
  if (inputCheck.status === 'needs-build' || inputCheck.status === 'stale' ||
      streamCheck.status === 'needs-build' || streamCheck.status === 'stale') {
    console.log('Helpers:        rebuilding missing/stale binary...');
    execFileSync('node', [join(__dirname, 'build-helper.js')], { stdio: 'inherit' });
  } else {
    console.log(`mac-input:      OK (up to date — skipping rebuild to preserve permissions)`);
    console.log(`mac-stream:     OK (up to date)`);
  }

  const portFree = await checkPortFree(PORT, HOST);
  console.log(`Port ${PORT}:      ${portFree ? 'AVAILABLE' : 'IN USE (MacRemote may already be running)'}`);

  const access = await checkAccessibility();
  console.log(`Accessibility:  ${access.granted ? 'GRANTED' : 'NOT GRANTED'} ${access.displays ? `(${access.displays} display)` : ''}`);

  const screenOk = checkScreenRecording();
  console.log(`Screen Capture: ${screenOk ? 'GRANTED' : 'NOT GRANTED'}`);

  const launchAgentPath = join(os.homedir(), 'Library', 'LaunchAgents', 'com.local.macremote.plist');
  console.log(`LaunchAgent:    ${existsSync(launchAgentPath) ? 'INSTALLED' : 'Not installed'} (${launchAgentPath})`);

  if (!access.granted || !screenOk) {
    console.log('\n--- Permission Setup ---');
    if (!access.granted) {
      console.log('• Accessibility / Device Control:');
      console.log('  Open System Settings → Privacy & Security → Accessibility');
      console.log('  (On newer macOS versions, also check "Device Control and Data Access")');
      console.log(`  Enable: ${join(rootDir, 'mac-input')} (or Terminal)`);
    }
    if (!screenOk) {
      console.log('• Screen & System Audio Recording:');
      console.log('  Open System Settings → Privacy & Security → Screen & System Audio Recording');
      console.log('  Enable: Terminal (or node / mac-stream), then restart MacRemote.');
    }
  }

  console.log('');
}

main();
