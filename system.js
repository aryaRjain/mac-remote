import { execFile } from 'node:child_process';
import os from 'node:os';

const PROTECTED_BUNDLES = new Set([
  'com.apple.finder',
  'com.apple.dock',
  'com.apple.loginwindow',
  'com.apple.systemuiserver',
  'com.apple.controlcenter',
  'com.apple.notificationcenterui',
  'com.apple.windowmanager',
  'com.apple.spotlight',
]);

const BUNDLE_ID_RE = /^[a-zA-Z0-9._-]+$/;

function execFileAsync(cmd, args, timeout = 3000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function isTailscaleIp(ip) {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function cpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

export class SystemMonitor {
  constructor({ macosVersion = os.release(), onHealth = () => {} } = {}) {
    this.macosVersion = macosVersion;
    this.onHealth = onHealth;
    this.prevCpu = cpuTotals();
    this.cachedDisk = null;
    this.diskAt = 0;
    this.cachedPressure = 'normal';
    this.cachedPressureLevel = 1;
    this.cachedPressureLabel = 'Green';
    this.pressureAt = 0;
    this.cachedVolume = { level: null, muted: false };
    this.volumeAt = 0;
    this.cachedTotalMem = null;
    this.timer = null;
    this.polling = false;
    this.ancestorPids = new Set([process.pid, process.ppid]);
    this.loadAncestors();
  }

  async loadAncestors() {
    let cur = process.ppid;
    for (let i = 0; i < 8 && cur > 1; i += 1) {
      this.ancestorPids.add(cur);
      try {
        const { stdout } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(cur)], 1500);
        const next = Number(stdout.trim());
        if (!Number.isInteger(next) || next <= 1 || this.ancestorPids.has(next)) break;
        cur = next;
      } catch {
        break;
      }
    }
  }

  async readBattery() {
    try {
      const [{ stdout: battOut }, { stdout: pmOut }] = await Promise.all([
        execFileAsync('pmset', ['-g', 'batt'], 2500),
        execFileAsync('pmset', ['-g'], 2500).catch(() => ({ stdout: '' })),
      ]);
      const lowPowerMode = /lowpowermode\s+1/i.test(pmOut);
      const pctMatch = battOut.match(/(\d+)%/);
      if (!pctMatch) {
        return { present: false, percent: null, state: 'ac', timeRemaining: null, lowPowerMode };
      }
      const percent = Math.max(0, Math.min(100, Number(pctMatch[1])));
      const lower = battOut.toLowerCase();
      let state = 'ac';
      if (lower.includes('discharging')) state = 'discharging';
      else if (lower.includes('finishing charge') || (lower.includes('charging') && !lower.includes('not charging'))) state = 'charging';
      else if (lower.includes('charged')) state = 'charged';
      else if (lower.includes('ac power')) state = 'ac';

      const timeMatch = battOut.match(/(\d+:\d+)\s+remaining/i);
      return {
        present: true,
        percent,
        state,
        timeRemaining: timeMatch ? timeMatch[1] : null,
        lowPowerMode,
      };
    } catch {
      return { present: false, percent: null, state: 'ac', timeRemaining: null, lowPowerMode: false };
    }
  }

  async readCpuPercent() {
    let prev = this.prevCpu;
    let cur = cpuTotals();
    if (cur.total - prev.total < 50) {
      await new Promise((r) => setTimeout(r, 150));
      prev = cur;
      cur = cpuTotals();
    }
    this.prevCpu = cur;
    const totalDiff = cur.total - prev.total;
    const idleDiff = cur.idle - prev.idle;
    const pct = totalDiff > 0 ? Math.max(0, Math.min(100, Math.round(((totalDiff - idleDiff) / totalDiff) * 100))) : 0;
    const [m1, m5, m15] = os.loadavg();
    return {
      percent: pct,
      cores: os.cpus().length,
      load: [Number(m1.toFixed(2)), Number(m5.toFixed(2)), Number(m15.toFixed(2))],
    };
  }

  async readMemory() {
    try {
      if (!this.cachedTotalMem) {
        const { stdout } = await execFileAsync('sysctl', ['-n', 'hw.memsize'], 2000);
        this.cachedTotalMem = Number(stdout.trim()) || os.totalmem();
      }
      const { stdout: vmOut } = await execFileAsync('vm_stat', [], 2500);
      const pageSizeMatch = vmOut.match(/page size of (\d+) bytes/i);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;

      const pagesOf = (label) => {
        const re = new RegExp(`${label}:\\s+(\\d+)`, 'i');
        const m = vmOut.match(re);
        return m ? Number(m[1]) : 0;
      };
      const active = pagesOf('Pages active');
      const wired = pagesOf('Pages wired down');
      const compressed = pagesOf('Pages occupied by compressor');
      const free = pagesOf('Pages free');
      const inactive = pagesOf('Pages inactive');
      const speculative = pagesOf('Pages speculative');
      const purgeable = pagesOf('Pages purgeable');
      const fileBacked = pagesOf('File-backed pages');
      const anonymous = pagesOf('Anonymous pages');

      const totalBytes = this.cachedTotalMem;
      const appPages = anonymous > 0 ? Math.max(0, anonymous - purgeable) : active;
      const usedBytes = Math.min(totalBytes, (appPages + wired + compressed) * pageSize);
      const cachedBytes = Math.max(0, (fileBacked + purgeable) * pageSize);
      const availableBytes = Math.max(0, (free + inactive + speculative) * pageSize);
      const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;

      const now = Date.now();
      if (now - this.pressureAt > 20_000) {
        this.pressureAt = now;
        execFileAsync('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], 2000)
          .then(({ stdout }) => {
            const level = Number(stdout.trim());
            if (level === 4) {
              this.cachedPressureLevel = 4;
              this.cachedPressureLabel = 'Red';
              this.cachedPressure = 'critical';
            } else if (level === 2) {
              this.cachedPressureLevel = 2;
              this.cachedPressureLabel = 'Yellow';
              this.cachedPressure = 'warn';
            } else if (level === 1) {
              this.cachedPressureLevel = 1;
              this.cachedPressureLabel = 'Green';
              this.cachedPressure = 'normal';
            }
          })
          .catch(() => {
            execFileAsync('memory_pressure', ['-Q'], 2500)
              .then(({ stdout }) => {
                const lower = stdout.toLowerCase();
                if (lower.includes('critical')) {
                  this.cachedPressure = 'critical';
                  this.cachedPressureLevel = 4;
                  this.cachedPressureLabel = 'Red';
                } else if (lower.includes('warn')) {
                  this.cachedPressure = 'warn';
                  this.cachedPressureLevel = 2;
                  this.cachedPressureLabel = 'Yellow';
                } else {
                  this.cachedPressure = 'normal';
                  this.cachedPressureLevel = 1;
                  this.cachedPressureLabel = 'Green';
                }
              })
              .catch(() => {});
          });
      }

      return {
        totalBytes,
        usedBytes,
        cachedBytes,
        availableBytes,
        usedPercent,
        pageSize,
        pressure: this.cachedPressure,
        pressureLevel: this.cachedPressureLevel,
        pressureLabel: this.cachedPressureLabel,
      };
    } catch {
      const totalBytes = os.totalmem();
      const freeBytes = os.freemem();
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        totalBytes,
        usedBytes,
        cachedBytes: 0,
        availableBytes: freeBytes,
        usedPercent: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
        pageSize: null,
        pressure: 'normal',
        pressureLevel: 1,
        pressureLabel: 'Green',
      };
    }
  }

  async readStorage() {
    const now = Date.now();
    if (this.cachedDisk && now - this.diskAt < 25_000) {
      return this.cachedDisk;
    }
    try {
      let stdout = '';
      try {
        ({ stdout } = await execFileAsync('df', ['-k', '/System/Volumes/Data'], 2500));
      } catch {
        ({ stdout } = await execFileAsync('df', ['-k', '/'], 2500));
      }
      const lines = stdout.trim().split('\n');
      const cols = (lines[1] || '').trim().split(/\s+/);
      const totalBytes = (Number(cols[1]) || 0) * 1024;
      const usedBytes = (Number(cols[2]) || 0) * 1024;
      const freeBytes = (Number(cols[3]) || 0) * 1024;
      const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
      this.cachedDisk = { totalBytes, usedBytes, freeBytes, usedPercent };
      this.diskAt = now;
      return this.cachedDisk;
    } catch {
      return this.cachedDisk || { totalBytes: 0, usedBytes: 0, freeBytes: 0, usedPercent: 0 };
    }
  }

  async readNetwork() {
    let localIp = null;
    let tailscaleIp = null;
    const nets = os.networkInterfaces();
    for (const [name, list] of Object.entries(nets)) {
      for (const n of list || []) {
        if (n.family !== 'IPv4' || n.internal) continue;
        if (name.startsWith('utun') && isTailscaleIp(n.address)) {
          tailscaleIp = n.address;
        } else if (!localIp) {
          localIp = n.address;
        }
      }
    }

    let iface = null;
    let kind = localIp ? 'ethernet' : 'offline';
    let ssid = null;
    try {
      const { stdout: routeOut } = await execFileAsync('route', ['-n', 'get', 'default'], 2000);
      const m = routeOut.match(/interface:\s*(\S+)/);
      if (m) iface = m[1];
    } catch {
      // Offline or no default route.
    }

    if (iface) {
      try {
        const { stdout: sumOut } = await execFileAsync('ipconfig', ['getsummary', iface], 2000);
        if (/SSID\s*:/i.test(sumOut)) {
          kind = 'wifi';
          const ssidMatch = sumOut.match(/^\s*SSID\s*:\s*(.+)$/m);
          const rawSsid = ssidMatch ? ssidMatch[1].trim() : '';
          if (rawSsid && !/^<redacted>$/i.test(rawSsid)) {
            ssid = rawSsid;
          }
        }
      } catch {
        // Ignore ipconfig failure.
      }
    }

    return { iface, kind, localIp, tailscaleIp, ssid };
  }

  async readVolume(force = false) {
    const now = Date.now();
    if (!force && this.volumeAt > 0 && now - this.volumeAt < 6000) {
      return this.cachedVolume;
    }
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', 'set v to get volume settings\nreturn (output volume of v as text) & "," & (output muted of v as text)'],
        2500
      );
      const [lvlRaw, muteRaw] = stdout.trim().split(',');
      const lvl = Number(lvlRaw);
      this.cachedVolume = {
        level: Number.isFinite(lvl) ? Math.max(0, Math.min(100, Math.round(lvl))) : null,
        muted: String(muteRaw || '').trim().toLowerCase() === 'true',
      };
      this.volumeAt = now;
    } catch {
      // Keep last cached volume.
    }
    return this.cachedVolume;
  }

  invalidateVolume() {
    this.volumeAt = 0;
  }

  async getSnapshot() {
    const [battery, cpu, memory, storage, network, volume] = await Promise.all([
      this.readBattery(),
      this.readCpuPercent(),
      this.readMemory(),
      this.readStorage(),
      this.readNetwork(),
      this.readVolume(false),
    ]);
    return {
      hostname: os.hostname(),
      arch: os.arch(),
      macosVersion: this.macosVersion,
      uptime: Math.floor(process.uptime()),
      osUptime: Math.floor(os.uptime()),
      battery,
      cpu,
      memory,
      storage,
      network,
      volume,
      ts: Date.now(),
    };
  }

  async pollOnce() {
    if (this.polling) return;
    this.polling = true;
    try {
      const snap = await this.getSnapshot();
      this.onHealth(snap);
    } finally {
      this.polling = false;
    }
  }

  startPolling() {
    if (this.timer) return;
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), 4000);
  }

  stopPolling() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async listRunningApps() {
    let frontBundleId = null;
    try {
      const { stdout: asnRaw } = await execFileAsync('lsappinfo', ['front'], 2000);
      const asn = asnRaw.trim();
      if (asn) {
        const { stdout: infoRaw } = await execFileAsync('lsappinfo', ['info', '-only', 'bundleid', asn], 2000);
        const bm = infoRaw.match(/"CFBundleIdentifier"\s*=\s*"([^"]*)"/);
        if (bm) frontBundleId = bm[1];
      }
    } catch {
      // Ignore front detection error.
    }

    const { stdout } = await execFileAsync('lsappinfo', ['list'], 4000);
    const blocks = stdout.split(/\n(?=\s*\d+\)\s+")/);
    const apps = [];

    for (const block of blocks) {
      if (!/type="Foreground"/.test(block)) continue;
      const nameMatch = block.match(/^\s*\d+\)\s+"([^"]+)"/);
      const bundleMatch = block.match(/bundleID="([^"]+)"/);
      const pidMatch = block.match(/pid\s*=\s*(\d+)/);
      if (!nameMatch || !bundleMatch || !pidMatch) continue;

      const name = nameMatch[1].trim();
      const bundleId = bundleMatch[1].trim();
      const pid = Number(pidMatch[1]);
      if (!bundleId || bundleId === '[ NULL ]' || !Number.isInteger(pid) || pid <= 0) continue;

      const isProtected = PROTECTED_BUNDLES.has(bundleId.toLowerCase()) || pid === process.pid || pid === process.ppid;
      const isHostApp = this.ancestorPids.has(pid);

      apps.push({
        name,
        bundleId,
        pid,
        isFront: frontBundleId ? bundleId === frontBundleId : false,
        protected: isProtected,
        isHostApp,
        canQuit: !isProtected,
      });
    }

    apps.sort((a, b) => {
      if (a.isFront !== b.isFront) return a.isFront ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    return apps;
  }

  async switchToApp(bundleId) {
    if (typeof bundleId !== 'string' || !BUNDLE_ID_RE.test(bundleId)) {
      return { ok: false, status: 400, error: 'Invalid bundleId.' };
    }
    const apps = await this.listRunningApps();
    const match = apps.find((a) => a.bundleId === bundleId);
    if (!match) {
      return { ok: false, status: 404, error: 'App is not currently running.' };
    }
    await execFileAsync('open', ['-b', bundleId], 4000);
    return { ok: true, app: { name: match.name, bundleId: match.bundleId } };
  }

  async quitApp({ bundleId, pid, force = false }) {
    if (typeof bundleId !== 'string' || !BUNDLE_ID_RE.test(bundleId)) {
      return { ok: false, status: 400, error: 'Invalid bundleId.' };
    }
    const numericPid = Number(pid);
    if (!Number.isInteger(numericPid) || numericPid <= 1) {
      return { ok: false, status: 400, error: 'Invalid pid.' };
    }
    if (PROTECTED_BUNDLES.has(bundleId.toLowerCase()) || numericPid === process.pid || numericPid === process.ppid) {
      return { ok: false, status: 403, error: 'This app is protected and cannot be quit remotely.' };
    }

    const apps = await this.listRunningApps();
    const match = apps.find((a) => a.bundleId === bundleId && a.pid === numericPid);
    if (!match) {
      return { ok: false, status: 400, error: 'App PID/bundleId does not match a running foreground app.' };
    }
    if (match.protected) {
      return { ok: false, status: 403, error: 'This app is protected and cannot be quit remotely.' };
    }
    if (match.isHostApp && force) {
      return { ok: false, status: 403, error: 'Cannot force-quit the host app running MacRemote.' };
    }

    try {
      // Graceful quit via SIGTERM avoids per-app macOS Automation permission prompts.
      process.kill(numericPid, force ? 'SIGKILL' : 'SIGTERM');
      return { ok: true, forced: Boolean(force), name: match.name };
    } catch (err) {
      return { ok: false, status: 500, error: `Failed to quit ${match.name}: ${err.message}` };
    }
  }
}
