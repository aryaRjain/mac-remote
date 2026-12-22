import { existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

function buildSwiftHelper(name, extraArgs = []) {
  const sourcePath = join(rootDir, `${name}.swift`);
  const binaryPath = join(rootDir, name);

  if (!existsSync(sourcePath)) {
    console.warn(`Skipping missing helper source: ${sourcePath}`);
    return;
  }

  let needsBuild = !existsSync(binaryPath);
  if (!needsBuild) {
    const srcStat = statSync(sourcePath);
    const binStat = statSync(binaryPath);
    if (srcStat.mtimeMs > binStat.mtimeMs) {
      needsBuild = true;
    }
  }

  if (!needsBuild) {
    console.log(`${name} is up to date; skipping rebuild to preserve macOS permissions.`);
    return;
  }

  console.log(`Compiling ${name}.swift...`);
  execFileSync('swiftc', ['-O', ...extraArgs, sourcePath, '-o', binaryPath], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  console.log(`Compiled ${name} successfully.`);
}

try {
  buildSwiftHelper('mac-input');
  buildSwiftHelper('mac-stream', [
    '-framework', 'ScreenCaptureKit',
    '-framework', 'VideoToolbox',
    '-framework', 'CoreMedia',
    '-framework', 'CoreVideo',
    '-framework', 'CoreImage',
    '-framework', 'ImageIO',
  ]);
} catch (err) {
  console.error('Failed to compile Swift helper:', err.message);
  process.exit(1);
}
