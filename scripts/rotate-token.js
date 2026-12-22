import { writeFileSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-terminal';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const TOKEN_FILE = join(rootDir, '.remote-token');
const PORT = Number(process.env.PORT || 3000);

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

const newToken = randomBytes(24).toString('base64url');
writeFileSync(TOKEN_FILE, `${newToken}\n`, { mode: 0o600 });
try {
  chmodSync(TOKEN_FILE, 0o600);
} catch {
  // Ignore chmod failure.
}

const lanIp = getLanIp();
const pairUrl = `http://${lanIp}:${PORT}/?token=${newToken}`;

console.log('\n=== MacRemote Token Rotated ===');
console.log(`New Token: ${newToken}`);
console.log(`Pair URL:  ${pairUrl}`);
console.log('Note: Restart MacRemote (or run launchctl kickstart) for the new token to take effect.\n');
qrcode.generate(pairUrl, { small: true });
console.log('');
