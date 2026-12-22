import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import qrcode from 'qrcode-terminal';
import { spawn, execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, chmodSync, statSync, unlinkSync, promises as fsp } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import {
  loadMacros,
  saveMacrosAtomic,
  validateMacrosPayload,
  validateStep,
  getDefaultMacros,
} from './macros.js';
import {
  buildRoots,
  getMaxUploadBytes,
  listDirectory,
  resolveSafePath,
  handleStreamingUpload,
  TicketStore,
  sendFileWithRange,
} from './files.js';
import { ClipboardHistory } from './clipboard.js';
import { SystemMonitor } from './system.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3000);
const TOKEN_FILE = join(__dirname, '.remote-token');
const MACROS_FILE = join(__dirname, 'macros.json');
const CLIPBOARD_HISTORY_FILE = join(__dirname, 'clipboard-history.json');
const HELPER_PATH = join(__dirname, 'mac-input');
const STREAM_HELPER_PATH = join(__dirname, 'mac-stream');
const PUBLIC_DIR = join(__dirname, 'public');
const MAX_CLIPBOARD_LEN = 50_000;
const STREAM_MAGIC = 0x4d525346; // "MRSF" (JPEG)
const STREAM_VIDEO_MAGIC = 0x4d525648; // "MRVH" (H.264 AVCC)
const STREAM_BACKPRESSURE_LIMIT = 32 * 1024; // JPEG drop threshold
const STREAM_H264_BACKPRESSURE_LIMIT = 512 * 1024; // H.264 delta hold + keyframe recovery threshold
const STREAM_ACK_TIMEOUT_MS = 1000; // Safety fallback if JPEG client ack is dropped
const KEYFRAME_RATE_LIMIT_MS = 500;

// Strict allowlist of apps permitted via the `open` WebSocket command.
const ALLOWED_APPS = new Map([
  ['finder', 'Finder'],
  ['safari', 'Safari'],
  ['chrome', 'Google Chrome'],
  ['google chrome', 'Google Chrome'],
  ['arc', 'Arc'],
  ['firefox', 'Firefox'],
  ['terminal', 'Terminal'],
  ['vscode', 'Visual Studio Code'],
  ['visual studio code', 'Visual Studio Code'],
  ['spotify', 'Spotify'],
  ['music', 'Music'],
  ['notes', 'Notes'],
  ['messages', 'Messages'],
  ['mail', 'Mail'],
  ['calendar', 'Calendar'],
  ['settings', 'System Settings'],
  ['system settings', 'System Settings'],
  ['activity monitor', 'Activity Monitor'],
]);

function loadOrCreateToken() {
  if (process.env.REMOTE_TOKEN && process.env.REMOTE_TOKEN.trim().length > 0) {
    return process.env.REMOTE_TOKEN.trim();
  }
  if (existsSync(TOKEN_FILE)) {
    const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing.length >= 16) {
      try {
        chmodSync(TOKEN_FILE, 0o600);
      } catch {
        // Ignore chmod failure on unusual filesystems.
      }
      return existing;
    }
  }
  const token = randomBytes(24).toString('base64url');
  writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
  try {
    chmodSync(TOKEN_FILE, 0o600);
  } catch {
    // Ignore chmod failure.
  }
  return token;
}

const PAIRING_TOKEN = loadOrCreateToken();

function safeTokenEquals(provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(PAIRING_TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Rate limiter for failed auth attempts per IP.
const AUTH_WINDOW_MS = 60_000;
const AUTH_MAX_FAILURES = 10;
const failedAuthByIp = new Map();

function getClientIp(req) {
  const raw = req.socket?.remoteAddress || 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = failedAuthByIp.get(ip);
  if (!entry) return false;
  const recent = entry.filter((ts) => now - ts < AUTH_WINDOW_MS);
  if (recent.length === 0) {
    failedAuthByIp.delete(ip);
    return false;
  }
  failedAuthByIp.set(ip, recent);
  return recent.length >= AUTH_MAX_FAILURES;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const recent = (failedAuthByIp.get(ip) || []).filter((ts) => now - ts < AUTH_WINDOW_MS);
  recent.push(now);
  failedAuthByIp.set(ip, recent);
}

function clearAuthFailures(ip) {
  failedAuthByIp.delete(ip);
}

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

function getMacOsVersion() {
  return new Promise((resolve) => {
    execFile('sw_vers', ['-productVersion'], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolve(os.release());
        return;
      }
      resolve(stdout.trim());
    });
  });
}

// Helper process management (`mac-input`).
const helperState = {
  proc: null,
  running: false,
  accessibility: false,
  displayCount: 1,
  dragging: false,
  shuttingDown: false,
  restartTimer: null,
  restartDelayMs: 500,
  displaysWaiters: [],
  cachedDisplays: [],
};

function sendHelper(obj) {
  if (!helperState.proc || !helperState.proc.stdin || helperState.proc.stdin.destroyed) {
    return false;
  }
  try {
    helperState.proc.stdin.write(`${JSON.stringify(obj)}\n`);
    return true;
  } catch {
    return false;
  }
}

function startHelper() {
  if (helperState.shuttingDown) return;
  if (!existsSync(HELPER_PATH)) {
    console.error(`[server] Helper binary not found at ${HELPER_PATH}. Run "npm run build:helper".`);
    return;
  }

  const proc = spawn(HELPER_PATH, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  helperState.proc = proc;
  helperState.running = true;

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (typeof msg.accessibility === 'boolean') {
        helperState.accessibility = msg.accessibility;
      }
      if (typeof msg.displays === 'number') {
        helperState.displayCount = msg.displays;
      }
      if (typeof msg.dragging === 'boolean') {
        helperState.dragging = msg.dragging;
      }
      if (msg.cmd === 'displays' && Array.isArray(msg.displays)) {
        helperState.cachedDisplays = msg.displays;
        helperState.displayCount = msg.displays.length;
        const waiters = helperState.displaysWaiters.splice(0);
        for (const resolve of waiters) resolve(msg.displays);
      }
      if (msg.event === 'ready') {
        helperState.restartDelayMs = 500;
        const accessText = helperState.accessibility ? 'GRANTED' : 'NOT GRANTED';
        console.log(
          `[mac-input] ready (accessibility: ${accessText}, displays: ${helperState.displayCount})`
        );
        sendHelper({ cmd: 'displays' });
      }
      if (msg.ok === false && msg.error) {
        console.warn(`[mac-input] error: ${msg.error}`);
      }
    } catch {
      console.log(`[mac-input] ${line}`);
    }
  });

  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8').trim();
    if (text) console.warn(text);
  });

  proc.on('exit', (code, signal) => {
    helperState.running = false;
    helperState.proc = null;
    if (helperState.shuttingDown) return;
    console.warn(`[mac-input] exited (code=${code}, signal=${signal}); restarting...`);
    const delay = helperState.restartDelayMs;
    helperState.restartDelayMs = Math.min(helperState.restartDelayMs * 2, 10_000);
    helperState.restartTimer = setTimeout(startHelper, delay);
  });

  proc.on('error', (err) => {
    console.error(`[mac-input] spawn error: ${err.message}`);
  });
}

function stopHelper() {
  helperState.shuttingDown = true;
  if (helperState.restartTimer) {
    clearTimeout(helperState.restartTimer);
    helperState.restartTimer = null;
  }
  if (helperState.proc) {
    try {
      sendHelper({ cmd: 'releaseAll' });
      helperState.proc.stdin.end();
      helperState.proc.kill('SIGTERM');
    } catch {
      // Ignore shutdown errors.
    }
    helperState.proc = null;
  }
}

// Express app & REST API.
const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR));

function extractToken(req) {
  const headerToken = req.get('x-remote-token');
  if (headerToken) return headerToken;
  if (typeof req.query?.token === 'string') return req.query.token;
  return '';
}

function requireAuth(req, res, next) {
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    res.status(429).json({ ok: false, error: 'Too many failed authentication attempts. Try again later.' });
    return;
  }
  const token = extractToken(req);
  if (!safeTokenEquals(token)) {
    recordAuthFailure(ip);
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }
  clearAuthFailures(ip);
  next();
}

let cachedMacOsVersion = os.release();
let systemMonitor = null;

function queryDisplays() {
  return new Promise((resolve) => {
    if (!sendHelper({ cmd: 'displays' })) {
      resolve(helperState.cachedDisplays);
      return;
    }
    const timer = setTimeout(() => {
      const idx = helperState.displaysWaiters.indexOf(onResult);
      if (idx !== -1) helperState.displaysWaiters.splice(idx, 1);
      resolve(helperState.cachedDisplays);
    }, 1500);
    function onResult(list) {
      clearTimeout(timer);
      resolve(list);
    }
    helperState.displaysWaiters.push(onResult);
  });
}

// Serialized screen capture reusing a single temp file.
const SCREEN_TMP_FILE = join(os.tmpdir(), `macremote-screen-${process.pid}.jpg`);
let screenCaptureInFlight = null;

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function captureScreen({ displayIndex, maxW, quality }) {
  const safeIdx = Math.max(1, Math.min(8, Math.floor(displayIndex || 1)));
  const safeMaxW = Math.max(320, Math.min(2560, Math.floor(maxW || 960)));
  const jpegQuality = quality === 'crisp' ? 82 : 70;

  try {
    await execFileAsync('screencapture', ['-x', '-t', 'jpg', '-D', String(safeIdx), SCREEN_TMP_FILE], {
      timeout: 6000,
    });
  } catch (err) {
    const stderr = String(err.stderr || err.message || '');
    const lower = stderr.toLowerCase();
    const isPermError =
      lower.includes('could not create image') ||
      lower.includes('permission') ||
      lower.includes('not authorized') ||
      lower.includes('denied') ||
      lower.includes('invalid display');
    const error = new Error(
      isPermError
        ? 'Screen & System Audio Recording permission is required. Enable Terminal (or node) in System Settings → Privacy & Security → Screen & System Audio Recording, then retry.'
        : `Screen capture failed: ${stderr.trim() || err.message}`
    );
    error.statusCode = isPermError ? 403 : 500;
    error.code = isPermError ? 'SCREEN_PERMISSION' : 'CAPTURE_FAILED';
    throw error;
  }

  let fileStat;
  try {
    fileStat = statSync(SCREEN_TMP_FILE);
  } catch {
    const error = new Error(
      'Screen capture produced no image. Check System Settings → Privacy & Security → Screen & System Audio Recording.'
    );
    error.statusCode = 403;
    error.code = 'SCREEN_PERMISSION';
    throw error;
  }
  if (!fileStat.size || fileStat.size < 256) {
    const error = new Error(
      'Screen capture returned an empty image. Check System Settings → Privacy & Security → Screen & System Audio Recording.'
    );
    error.statusCode = 403;
    error.code = 'SCREEN_PERMISSION';
    throw error;
  }

  // Resize with sips when requested.
  try {
    await execFileAsync(
      'sips',
      ['--resampleWidth', String(safeMaxW), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(jpegQuality), SCREEN_TMP_FILE],
      { timeout: 5000 }
    );
  } catch {
    // If sips resize fails, still serve the captured JPEG.
  }

  return readFileSync(SCREEN_TMP_FILE);
}

let macrosData = loadMacros(MACROS_FILE, ALLOWED_APPS);
const FILE_ROOTS = buildRoots();
const MAX_UPLOAD_BYTES = getMaxUploadBytes();
const downloadTickets = new TicketStore();
const clipboardHistory = new ClipboardHistory(CLIPBOARD_HISTORY_FILE, {
  onNewItem(item) {
    broadcastControlJSON({
      type: 'clipboardChanged',
      item: {
        id: item.id,
        text: item.text.slice(0, 2000),
        source: item.source,
        pinned: item.pinned,
        ts: item.ts,
        length: item.length,
      },
    });
  },
});

function findMacroById(id) {
  for (const deck of macrosData.decks) {
    const found = deck.macros.find((m) => m.id === id);
    if (found) return found;
  }
  return null;
}

// Frontmost app detection via lsappinfo (no System Events Automation prompt).
const activeAppState = {
  name: null,
  bundleId: null,
  timer: null,
  polling: false,
};

async function detectActiveApp() {
  try {
    const { stdout: asnRaw } = await execFileAsync('lsappinfo', ['front'], { timeout: 2000 });
    const asn = asnRaw.trim();
    if (!asn) return { name: null, bundleId: null };
    const { stdout: infoRaw } = await execFileAsync('lsappinfo', ['info', '-only', 'name,bundleid', asn], {
      timeout: 2000,
    });
    const nameMatch = infoRaw.match(/"LSDisplayName"\s*=\s*"([^"]*)"/) || infoRaw.match(/"name"\s*=\s*"([^"]*)"/i);
    const bundleMatch = infoRaw.match(/"CFBundleIdentifier"\s*=\s*"([^"]*)"/);
    return {
      name: nameMatch ? nameMatch[1] : null,
      bundleId: bundleMatch ? bundleMatch[1] : null,
    };
  } catch {
    return { name: null, bundleId: null };
  }
}

function broadcastControlJSON(payload) {
  const raw = JSON.stringify(payload);
  for (const ws of activeSockets) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
    }
  }
}

async function pollActiveAppOnce() {
  if (activeAppState.polling || activeSockets.size === 0) return;
  activeAppState.polling = true;
  try {
    const next = await detectActiveApp();
    if (next.name !== activeAppState.name || next.bundleId !== activeAppState.bundleId) {
      activeAppState.name = next.name;
      activeAppState.bundleId = next.bundleId;
      broadcastControlJSON({ type: 'activeApp', name: next.name, bundleId: next.bundleId });
    }
  } finally {
    activeAppState.polling = false;
  }
}

function startActiveAppPolling() {
  if (activeAppState.timer) return;
  pollActiveAppOnce();
  activeAppState.timer = setInterval(pollActiveAppOnce, 1800);
}

function stopActiveAppPolling() {
  if (activeAppState.timer) {
    clearInterval(activeAppState.timer);
    activeAppState.timer = null;
  }
}

// Macro workflow execution with abort/cancellation support.
let activeMacroAbort = null;

function cancelActiveMacro(notifyWs = null, reason = 'cancelled') {
  if (!activeMacroAbort) return;
  const prev = activeMacroAbort;
  activeMacroAbort = null;
  prev.controller.abort();
  const payload = { type: 'macroStatus', status: reason, id: prev.id };
  if (notifyWs && notifyWs.readyState === WebSocket.OPEN) {
    notifyWs.send(JSON.stringify(payload));
  } else {
    broadcastControlJSON(payload);
  }
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function executeMacroStep(step, signal) {
  switch (step.type) {
    case 'key':
      sendHelper({ cmd: 'key', key: step.key, mods: step.mods || [] });
      break;
    case 'type':
      sendHelper({ cmd: 'type', text: step.text });
      break;
    case 'paste': {
      await new Promise((resolve, reject) => {
        const p = execFile('pbcopy', [], { timeout: 3000 }, (err) => {
          if (err) reject(err);
          else resolve();
        });
        p.stdin?.end(step.text, 'utf8');
      });
      if (signal.aborted) throw new Error('ABORTED');
      sendHelper({ cmd: 'key', key: 'v', mods: ['cmd'] });
      if (step.submitEnter) {
        await abortableSleep(60, signal);
        sendHelper({ cmd: 'key', key: 'enter', mods: [] });
      }
      break;
    }
    case 'open': {
      const allowedApp = ALLOWED_APPS.get(step.app);
      if (!allowedApp) throw new Error(`App not in allowlist: ${step.app}`);
      await execFileAsync('open', ['-a', allowedApp], { timeout: 4000 });
      break;
    }
    case 'url':
      await execFileAsync('open', [step.url], { timeout: 4000 });
      break;
    case 'volume':
      handleVolume(step);
      break;
    case 'media':
      handleMedia(step);
      break;
    case 'gesture':
      sendHelper({ cmd: step.name });
      break;
    case 'sys':
      if (step.action === 'sleep') {
        await execFileAsync('pmset', ['displaysleepnow'], { timeout: 3000 });
      } else if (step.action === 'lock') {
        sendHelper({ cmd: 'key', key: 'q', mods: ['ctrl', 'cmd'] });
      }
      break;
    case 'delay':
      await abortableSleep(step.ms, signal);
      break;
    default:
      throw new Error(`Unsupported step type: ${step.type}`);
  }
}

async function runMacroWorkflow(ws, id, steps) {
  cancelActiveMacro(ws, 'cancelled');
  const controller = new AbortController();
  activeMacroAbort = { id, controller };
  const total = steps.length;
  const sendStatus = (extra) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'macroStatus', id, total, ...extra }));
    }
  };

  sendStatus({ status: 'running', stepIndex: 0 });
  try {
    for (let i = 0; i < total; i += 1) {
      if (controller.signal.aborted) {
        throw new Error('ABORTED');
      }
      sendStatus({ status: 'running', stepIndex: i });
      await executeMacroStep(steps[i], controller.signal);
    }
    if (activeMacroAbort?.controller === controller) {
      activeMacroAbort = null;
      sendStatus({ status: 'done', stepIndex: total });
    }
  } catch (err) {
    if (activeMacroAbort?.controller === controller) {
      activeMacroAbort = null;
    }
    if (err.message === 'ABORTED' || controller.signal.aborted) {
      sendStatus({ status: 'cancelled' });
    } else {
      sendStatus({ status: 'error', error: err.message || 'Macro failed' });
    }
  }
}

app.get('/api/macros', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, ...macrosData });
});

app.put('/api/macros', requireAuth, (req, res) => {
  const validated = validateMacrosPayload(req.body, ALLOWED_APPS);
  if (!validated.ok) {
    res.status(400).json({ ok: false, error: validated.error });
    return;
  }
  try {
    saveMacrosAtomic(MACROS_FILE, validated.data);
    macrosData = validated.data;
    res.json({ ok: true, ...macrosData });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to save macros: ${err.message}` });
  }
});

app.post('/api/macros/reset', requireAuth, (_req, res) => {
  const defaults = getDefaultMacros();
  try {
    saveMacrosAtomic(MACROS_FILE, defaults);
    macrosData = defaults;
    res.json({ ok: true, ...macrosData });
  } catch (err) {
    res.status(500).json({ ok: false, error: `Failed to reset macros: ${err.message}` });
  }
});

app.get('/api/active-app', requireAuth, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const appInfo = await detectActiveApp();
  activeAppState.name = appInfo.name;
  activeAppState.bundleId = appInfo.bundleId;
  res.json({ ok: true, ...appInfo });
});

// Phase 8: Safe File Transfer API
app.get('/api/files/roots', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    maxUploadMb: Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)),
    roots: FILE_ROOTS.map(({ id, label, writable, deletable }) => ({ id, label, writable, deletable })),
  });
});

app.get('/api/files/list', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rootId = String(req.query.root || 'inbox');
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  const result = await listDirectory(FILE_ROOTS, rootId, relPath);
  if (!result.ok) {
    res.status(result.status || 400).json({ ok: false, error: result.error });
    return;
  }
  res.json(result);
});

app.post('/api/files/upload', requireAuth, async (req, res) => {
  const result = await handleStreamingUpload(req, FILE_ROOTS, MAX_UPLOAD_BYTES);
  if (!result.ok) {
    res.status(result.status || 400).json({ ok: false, error: result.error });
    return;
  }
  res.json(result);
});

app.post('/api/files/ticket', requireAuth, async (req, res) => {
  const rootId = String(req.body?.root || 'inbox');
  const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
  const resolved = await resolveSafePath(FILE_ROOTS, rootId, relPath);
  if (!resolved.ok) {
    res.status(resolved.status || 400).json({ ok: false, error: resolved.error });
    return;
  }
  const st = await fsp.stat(resolved.realTarget).catch(() => null);
  if (!st || !st.isFile()) {
    res.status(400).json({ ok: false, error: 'Target must be a regular file.' });
    return;
  }
  const ticket = downloadTickets.issue({
    realTarget: resolved.realTarget,
    inline: Boolean(req.body?.inline),
  });
  res.json({ ok: true, ticket, expiresInMs: 30_000 });
});

app.get('/api/files/download', async (req, res) => {
  const ticketStr = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  const wantInline = req.query.inline === '1' || req.query.inline === 'true';

  if (ticketStr) {
    const entry = downloadTickets.consume(ticketStr);
    if (!entry) {
      res.status(401).json({ ok: false, error: 'Invalid or expired download ticket.' });
      return;
    }
    await sendFileWithRange(req, res, entry.realTarget, wantInline || entry.inline);
    return;
  }

  // Allow direct downloads ONLY via x-remote-token header (never query token for Safari download history safety).
  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    res.status(429).json({ ok: false, error: 'Too many failed authentication attempts.' });
    return;
  }
  const headerToken = req.get('x-remote-token') || '';
  if (!safeTokenEquals(headerToken)) {
    recordAuthFailure(ip);
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }
  clearAuthFailures(ip);

  const rootId = String(req.query.root || 'inbox');
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  const resolved = await resolveSafePath(FILE_ROOTS, rootId, relPath);
  if (!resolved.ok) {
    res.status(resolved.status || 400).json({ ok: false, error: resolved.error });
    return;
  }
  await sendFileWithRange(req, res, resolved.realTarget, wantInline);
});

app.delete('/api/files', requireAuth, async (req, res) => {
  const rootId = String(req.query.root || 'inbox');
  const relPath = typeof req.query.path === 'string' ? req.query.path : '';
  const resolved = await resolveSafePath(FILE_ROOTS, rootId, relPath);
  if (!resolved.ok) {
    res.status(resolved.status || 400).json({ ok: false, error: resolved.error });
    return;
  }
  if (!resolved.root.deletable) {
    res.status(403).json({ ok: false, error: 'Delete is only allowed inside the Inbox root.' });
    return;
  }
  if (resolved.realTarget === resolved.realRoot) {
    res.status(403).json({ ok: false, error: 'Cannot delete the Inbox root directory.' });
    return;
  }
  try {
    const st = await fsp.stat(resolved.realTarget);
    if (st.isDirectory()) {
      await fsp.rmdir(resolved.realTarget);
    } else {
      await fsp.unlink(resolved.realTarget);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: `Delete failed: ${err.message}` });
  }
});

app.post('/api/files/reveal', requireAuth, async (req, res) => {
  const rootId = String(req.body?.root || 'inbox');
  const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
  const resolved = await resolveSafePath(FILE_ROOTS, rootId, relPath);
  if (!resolved.ok) {
    res.status(resolved.status || 400).json({ ok: false, error: resolved.error });
    return;
  }
  execFile('open', ['-R', resolved.realTarget], { timeout: 4000 }, (err) => {
    if (err) {
      res.status(500).json({ ok: false, error: 'Failed to reveal file in Finder.' });
      return;
    }
    res.json({ ok: true });
  });
});

app.post('/api/files/copy-path', requireAuth, async (req, res) => {
  const rootId = String(req.body?.root || 'inbox');
  const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
  const resolved = await resolveSafePath(FILE_ROOTS, rootId, relPath);
  if (!resolved.ok) {
    res.status(resolved.status || 400).json({ ok: false, error: resolved.error });
    return;
  }
  const p = execFile('pbcopy', [], { timeout: 3000 }, (err) => {
    if (err) {
      res.status(500).json({ ok: false, error: 'Failed to copy path to clipboard.' });
      return;
    }
    res.json({ ok: true, path: resolved.realTarget });
  });
  p.stdin?.end(resolved.realTarget, 'utf8');
});

// Phase 8: Searchable Clipboard History API
app.get('/api/clipboard/history', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const pinnedOnly = req.query.pinned === '1' || req.query.pinned === 'true';
  const limit = Number(req.query.limit || 100);
  res.json({ ok: true, ...clipboardHistory.query({ q, pinnedOnly, limit }) });
});

app.post('/api/clipboard/history/:id/copy', requireAuth, (req, res) => {
  const item = clipboardHistory.getById(req.params.id);
  if (!item) {
    res.status(404).json({ ok: false, error: 'Clipboard item not found.' });
    return;
  }
  const shouldPaste = Boolean(req.body?.paste);
  clipboardHistory.lastObserved = item.text;
  const proc = execFile('pbcopy', [], { timeout: 3000 }, (err) => {
    if (err) {
      res.status(500).json({ ok: false, error: 'Failed to write clipboard.' });
      return;
    }
    if (shouldPaste) {
      sendHelper({ cmd: 'key', key: 'v', mods: ['cmd'] });
    }
    res.json({ ok: true, pasted: shouldPaste });
  });
  proc.stdin?.end(item.text, 'utf8');
});

app.patch('/api/clipboard/history/:id', requireAuth, (req, res) => {
  const item = clipboardHistory.setPinned(req.params.id, Boolean(req.body?.pinned));
  if (!item) {
    res.status(404).json({ ok: false, error: 'Clipboard item not found.' });
    return;
  }
  res.json({ ok: true, item });
});

app.delete('/api/clipboard/history/:id', requireAuth, (req, res) => {
  const ok = clipboardHistory.deleteById(req.params.id);
  if (!ok) {
    res.status(404).json({ ok: false, error: 'Clipboard item not found.' });
    return;
  }
  res.json({ ok: true });
});

app.delete('/api/clipboard/history', requireAuth, (req, res) => {
  const all = req.query.all === '1' || req.query.all === 'true';
  const remaining = clipboardHistory.clear({ all });
  res.json({ ok: true, remaining });
});

app.put('/api/clipboard/settings', requireAuth, (req, res) => {
  const settings = clipboardHistory.updateSettings({
    paused: typeof req.body?.paused === 'boolean' ? req.body.paused : undefined,
    persist: typeof req.body?.persist === 'boolean' ? req.body.persist : undefined,
  });
  res.json({ ok: true, settings });
});

// Phase 9: System Health & Running-App Switcher API
app.get('/api/system/health', requireAuth, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!systemMonitor) {
    res.status(503).json({ ok: false, error: 'System monitor not initialized.' });
    return;
  }
  try {
    const data = await systemMonitor.getSnapshot();
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/system/apps', requireAuth, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!systemMonitor) {
    res.status(503).json({ ok: false, error: 'System monitor not initialized.' });
    return;
  }
  try {
    const apps = await systemMonitor.listRunningApps();
    res.json({ ok: true, apps });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/system/apps/switch', requireAuth, async (req, res) => {
  if (!systemMonitor) {
    res.status(503).json({ ok: false, error: 'System monitor not initialized.' });
    return;
  }
  try {
    const result = await systemMonitor.switchToApp(req.body?.bundleId);
    if (!result.ok) {
      res.status(result.status || 400).json({ ok: false, error: result.error });
      return;
    }
    if (result.app) {
      activeAppState.name = result.app.name;
      activeAppState.bundleId = result.app.bundleId;
      broadcastControlJSON({ type: 'activeApp', name: result.app.name, bundleId: result.app.bundleId });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/system/apps/quit', requireAuth, async (req, res) => {
  if (!systemMonitor) {
    res.status(503).json({ ok: false, error: 'System monitor not initialized.' });
    return;
  }
  const result = await systemMonitor.quitApp({
    bundleId: req.body?.bundleId,
    pid: req.body?.pid,
    force: Boolean(req.body?.force),
  });
  if (!result.ok) {
    res.status(result.status || 400).json({ ok: false, error: result.error });
    return;
  }
  res.json(result);
});

app.get('/api/displays', requireAuth, async (_req, res) => {
  const displays = await queryDisplays();
  res.json({ ok: true, displays });
});

app.get('/api/screen', requireAuth, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const displayIndex = Number(req.query.display || 1);
  const preset = String(req.query.quality || 'fast').toLowerCase();
  const maxW = Number(req.query.maxW || (preset === 'crisp' ? 1440 : 960));

  if (!Number.isFinite(displayIndex) || displayIndex < 1) {
    res.status(400).json({ ok: false, error: 'Invalid display index.' });
    return;
  }

  // Serialize captures so overlapping requests never pile up.
  if (screenCaptureInFlight) {
    res.status(429).json({ ok: false, code: 'BUSY', error: 'Capture already in progress.' });
    return;
  }

  screenCaptureInFlight = captureScreen({ displayIndex, maxW, quality: preset });
  try {
    const buffer = await screenCaptureInFlight;
    const displays = helperState.cachedDisplays;
    const meta = displays.find((d) => d.index === Math.floor(displayIndex)) || displays[0];
    if (meta) {
      res.setHeader('X-Display-Id', String(meta.id));
      res.setHeader('X-Display-Index', String(meta.index));
      res.setHeader('X-Display-Width', String(meta.width));
      res.setHeader('X-Display-Height', String(meta.height));
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.send(buffer);
  } catch (err) {
    res.status(err.statusCode || 500).json({
      ok: false,
      code: err.code || 'CAPTURE_FAILED',
      error: err.message,
    });
  } finally {
    screenCaptureInFlight = null;
  }
});

app.get('/api/health', requireAuth, (_req, res) => {
  sendHelper({ cmd: 'status' });
  res.json({
    ok: true,
    hostname: os.hostname(),
    arch: os.arch(),
    macosVersion: cachedMacOsVersion,
    accessibility: helperState.accessibility,
    displayCount: helperState.displayCount,
    helperRunning: helperState.running,
    streamAvailable: existsSync(STREAM_HELPER_PATH),
    uptime: Math.floor(process.uptime()),
  });
});

app.get('/api/clipboard', requireAuth, (_req, res) => {
  execFile('pbpaste', [], { maxBuffer: MAX_CLIPBOARD_LEN * 4, timeout: 3000 }, (err, stdout) => {
    if (err) {
      res.status(500).json({ ok: false, error: 'Failed to read clipboard' });
      return;
    }
    const text = stdout.length > MAX_CLIPBOARD_LEN ? stdout.slice(0, MAX_CLIPBOARD_LEN) : stdout;
    res.json({
      ok: true,
      text,
      truncated: stdout.length > MAX_CLIPBOARD_LEN,
    });
  });
});

app.post('/api/clipboard', requireAuth, (req, res) => {
  const text = typeof req.body?.text === 'string' ? req.body.text : null;
  if (text === null) {
    res.status(400).json({ ok: false, error: 'Body must contain string field "text".' });
    return;
  }
  if (text.length > MAX_CLIPBOARD_LEN) {
    res.status(413).json({ ok: false, error: `Clipboard text exceeds ${MAX_CLIPBOARD_LEN} characters.` });
    return;
  }
  const shouldPaste = Boolean(req.body?.paste);
  const proc = execFile('pbcopy', [], { timeout: 3000 }, (err) => {
    if (err) {
      res.status(500).json({ ok: false, error: 'Failed to write clipboard' });
      return;
    }
    if (shouldPaste) {
      sendHelper({ cmd: 'key', key: 'v', mods: ['cmd'] });
    }
    clipboardHistory.record(text, 'phone', { ignorePause: false });
    res.json({ ok: true, pasted: shouldPaste, length: text.length });
  });
  proc.stdin?.end(text, 'utf8');
});

// Safe system control helpers.
function runOsascript(script) {
  execFile('osascript', ['-e', script], { timeout: 4000 }, (err) => {
    if (err) console.warn(`[osascript] ${err.message}`);
  });
}

function handleVolume(msg) {
  if (msg.mute === true || msg.action === 'mute') {
    runOsascript('set volume output muted not (output muted of (get volume settings))');
    return;
  }
  if (typeof msg.level === 'number' && Number.isFinite(msg.level)) {
    const level = Math.max(0, Math.min(100, Math.round(msg.level)));
    runOsascript(`set volume output volume ${level}`);
    return;
  }
  const delta = typeof msg.delta === 'number' && Number.isFinite(msg.delta)
    ? Math.max(-25, Math.min(25, Math.round(msg.delta)))
    : 0;
  if (delta !== 0) {
    runOsascript(
      `set curVol to output volume of (get volume settings)\nset newVol to curVol + (${delta})\nif newVol > 100 then set newVol to 100\nif newVol < 0 then set newVol to 0\nset volume output volume newVol`
    );
  }
}

function handleMedia(msg) {
  const action = String(msg.action || '').toLowerCase();
  const scriptMap = {
    playpause: 'if application "Music" is running then tell application "Music" to playpause\nif application "Spotify" is running then tell application "Spotify" to playpause',
    next: 'if application "Music" is running then tell application "Music" to next track\nif application "Spotify" is running then tell application "Spotify" to next track',
    prev: 'if application "Music" is running then tell application "Music" to previous track\nif application "Spotify" is running then tell application "Spotify" to previous track',
  };
  const script = scriptMap[action];
  if (script) runOsascript(script);
}

// HTTP + WebSocket server.
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const streamWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
const activeSockets = new Set();
const streamSubscribers = new Set();
const streamSubState = new Map(); // ws -> { awaitingAck, ackSince, latestFrame, lastSeq, ackTimer }

// Lightweight chunk-array reader to avoid repeated Buffer.concat copies.
class StreamFrameReader {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  reset() {
    this.chunks.length = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    this.drain();
  }

  peekByte(idx) {
    let pos = idx + this.headOffset;
    for (let i = 0; i < this.chunks.length; i += 1) {
      const c = this.chunks[i];
      if (pos < c.length) return c[pos];
      pos -= c.length;
    }
    return -1;
  }

  readUInt32BEAt(offset) {
    const b0 = this.peekByte(offset);
    const b1 = this.peekByte(offset + 1);
    const b2 = this.peekByte(offset + 2);
    const b3 = this.peekByte(offset + 3);
    if (b0 < 0 || b1 < 0 || b2 < 0 || b3 < 0) return -1;
    return (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0);
  }

  discard(count) {
    let rem = Math.min(count, this.totalBytes);
    this.totalBytes -= rem;
    while (rem > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      if (rem < avail) {
        this.headOffset += rem;
        return;
      }
      rem -= avail;
      this.chunks.shift();
      this.headOffset = 0;
    }
  }

  take(count) {
    if (this.chunks.length === 0 || count === 0) return Buffer.alloc(0);
    const head = this.chunks[0];
    const headAvail = head.length - this.headOffset;
    if (headAvail >= count) {
      const out = head.subarray(this.headOffset, this.headOffset + count);
      this.discard(count);
      return out;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.chunks.length > 0) {
      const cur = this.chunks[0];
      const avail = cur.length - this.headOffset;
      const copyLen = Math.min(avail, count - written);
      cur.copy(out, written, this.headOffset, this.headOffset + copyLen);
      written += copyLen;
      this.discard(copyLen);
    }
    return out;
  }

  drain() {
    while (this.totalBytes >= 8) {
      const magic = this.readUInt32BEAt(0);
      if (magic === STREAM_MAGIC) {
        const len = this.readUInt32BEAt(4);
        if (len === 0 || len > 16 * 1024 * 1024) {
          this.discard(8);
          continue;
        }
        if (this.totalBytes < 8 + len) return;
        this.discard(8);
        const frame = this.take(len);
        this.onFrame({ codec: 'jpeg', buf: frame, isKey: true });
        continue;
      }
      if (magic === STREAM_VIDEO_MAGIC) {
        if (this.totalBytes < 20) return;
        const flags = this.peekByte(4);
        const avccLen = (this.peekByte(6) << 8) | this.peekByte(7);
        const dataLen = this.readUInt32BEAt(16);
        if (avccLen > 4096 || dataLen === 0 || dataLen > 16 * 1024 * 1024) {
          this.discard(4);
          continue;
        }
        const total = 20 + avccLen + dataLen;
        if (this.totalBytes < total) return;
        const packet = this.take(total);
        this.onFrame({
          codec: 'h264',
          buf: packet,
          isKey: (flags & 0x01) !== 0,
          hasAvcc: (flags & 0x02) !== 0 && avccLen > 0,
        });
        continue;
      }
      this.discard(1);
    }
  }
}

// Dedicated low-latency stream helper manager (starts lazily only when subscribed).
const streamState = {
  proc: null,
  codec: 'jpeg',
  configKey: '',
  meta: null,
  killTimer: null,
  initialFrameTimer: null,
  hasEmittedFrame: false,
  lastKeyframeReqMs: 0,
  seq: 0,
  reader: null,
};

function requestStreamKeyframe() {
  if (!streamState.proc || streamState.codec !== 'h264') return;
  const now = Date.now();
  if (now - streamState.lastKeyframeReqMs < KEYFRAME_RATE_LIMIT_MS) return;
  streamState.lastKeyframeReqMs = now;
  try {
    streamState.proc.stdin?.write('{"cmd":"keyframe"}\n');
  } catch {
    // Ignore closed stdin.
  }
}

function broadcastStreamJSON(payload) {
  const raw = JSON.stringify(payload);
  for (const ws of streamSubscribers) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
    }
  }
}

function clearAckTimer(st) {
  if (st.ackTimer) {
    clearTimeout(st.ackTimer);
    st.ackTimer = null;
  }
}

function trySendLatestFrame(ws) {
  const st = streamSubState.get(ws);
  if (!st || ws.readyState !== WebSocket.OPEN || !st.latestFrame) return;

  const now = Date.now();
  if (st.awaitingAck && now - st.ackSince < STREAM_ACK_TIMEOUT_MS) {
    return;
  }
  if (ws.bufferedAmount > STREAM_BACKPRESSURE_LIMIT) {
    return;
  }

  const frame = st.latestFrame;
  st.latestFrame = null;
  st.lastSeq = frame.seq;
  st.awaitingAck = true;
  st.ackSince = now;
  clearAckTimer(st);
  st.ackTimer = setTimeout(() => {
    if (st.awaitingAck && Date.now() - st.ackSince >= STREAM_ACK_TIMEOUT_MS) {
      st.awaitingAck = false;
      trySendLatestFrame(ws);
    }
  }, STREAM_ACK_TIMEOUT_MS + 20);
  st.ackTimer.unref?.();

  ws.send(frame.buf, { binary: true });
}

function broadcastStreamFrame(frameObj) {
  const isObj = frameObj && typeof frameObj === 'object' && Buffer.isBuffer(frameObj.buf);
  const codec = isObj ? frameObj.codec : 'jpeg';
  const buf = isObj ? frameObj.buf : frameObj;
  const isKey = isObj ? Boolean(frameObj.isKey) : true;

  streamState.hasEmittedFrame = true;
  if (streamState.initialFrameTimer) {
    clearTimeout(streamState.initialFrameTimer);
    streamState.initialFrameTimer = null;
  }
  streamState.seq += 1;

  if (codec === 'h264') {
    // Strict in-order delivery for H.264; never drop arbitrary P-frames.
    for (const ws of streamSubscribers) {
      const st = streamSubState.get(ws);
      if (!st || ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > STREAM_H264_BACKPRESSURE_LIMIT) {
        st.needsKeyframe = true;
        requestStreamKeyframe();
        continue;
      }
      if (st.needsKeyframe) {
        if (!isKey) {
          requestStreamKeyframe();
          continue;
        }
        st.needsKeyframe = false;
      }
      ws.send(buf, { binary: true });
    }
    return;
  }

  const frame = { seq: streamState.seq, buf };
  for (const ws of streamSubscribers) {
    const st = streamSubState.get(ws);
    if (!st || ws.readyState !== WebSocket.OPEN) continue;
    // Conflate JPEG frames: overwrite any older unsent frame.
    st.latestFrame = frame;
    trySendLatestFrame(ws);
  }
}

function stopStreamHelper() {
  if (streamState.killTimer) {
    clearTimeout(streamState.killTimer);
    streamState.killTimer = null;
  }
  if (streamState.initialFrameTimer) {
    clearTimeout(streamState.initialFrameTimer);
    streamState.initialFrameTimer = null;
  }
  const proc = streamState.proc;
  streamState.proc = null;
  streamState.configKey = '';
  streamState.meta = null;
  streamState.hasEmittedFrame = false;
  streamState.reader?.reset();
  if (!proc) return;
  try {
    proc.stdin?.end();
    proc.kill('SIGTERM');
    streamState.killTimer = setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      streamState.killTimer = null;
    }, 1000);
    streamState.killTimer.unref?.();
  } catch {
    // Ignore shutdown errors.
  }
}

streamState.reader = new StreamFrameReader((frame) => {
  broadcastStreamFrame(frame);
});

function parseStreamStdout(chunk) {
  streamState.reader.push(chunk);
}

function scheduleInitialStaticFrame(displayId, maxW) {
  if (streamState.initialFrameTimer) clearTimeout(streamState.initialFrameTimer);
  streamState.initialFrameTimer = setTimeout(async () => {
    streamState.initialFrameTimer = null;
    if (streamState.hasEmittedFrame || streamSubscribers.size === 0 || screenCaptureInFlight) return;
    let displayIndex = 1;
    if (displayId) {
      const found = helperState.cachedDisplays.find((d) => String(d.id) === String(displayId));
      if (found) displayIndex = found.index;
    }
    screenCaptureInFlight = captureScreen({ displayIndex, maxW: Math.min(1280, maxW), quality: 'fast' });
    try {
      const buf = await screenCaptureInFlight;
      if (!streamState.hasEmittedFrame && streamSubscribers.size > 0) {
        broadcastStreamFrame(buf);
      }
    } catch {
      // mac-stream error handler will trigger fallback if permission missing.
    } finally {
      screenCaptureInFlight = null;
    }
  }, 150);
  streamState.initialFrameTimer.unref?.();
}

function startStreamHelper(opts = {}) {
  if (!existsSync(STREAM_HELPER_PATH)) {
    broadcastStreamJSON({
      op: 'fallback',
      code: 'STREAM_UNAVAILABLE',
      message: 'Live stream helper is not compiled. Falling back to Snapshot mode.',
    });
    return;
  }

  const codec = opts.codec === 'h264' ? 'h264' : 'jpeg';
  const maxW = opts.maxW === 1920 ? 1920 : (opts.maxW === 1440 ? 1440 : (opts.maxW === 960 ? 960 : 1280));
  const fps = Math.max(1, Math.min(60, Math.round(Number(opts.fps) || (codec === 'h264' ? 30 : 15))));
  const quality = Math.max(0.2, Math.min(0.95, Number(opts.quality) || 0.62));
  const bitrate = Math.max(300, Math.min(20000, Math.round(Number(opts.bitrate) || 3000)));
  const displayId = Number.isFinite(Number(opts.displayId)) && Number(opts.displayId) > 0
    ? String(Math.floor(Number(opts.displayId)))
    : '';
  const key = `${codec}|${displayId}|${maxW}|${fps}|${quality.toFixed(2)}|${bitrate}`;

  if (streamState.proc && streamState.configKey === key) {
    if (streamState.meta) {
      broadcastStreamJSON({ type: 'streamInfo', op: 'streamReady', ...streamState.meta });
    }
    if (codec === 'h264') requestStreamKeyframe();
    return;
  }

  stopStreamHelper();
  const args = [
    '--codec', codec,
    '--max-w', String(maxW),
    '--fps', String(fps),
    '--quality', quality.toFixed(2),
    '--bitrate', String(bitrate),
  ];
  if (displayId) args.push('--display-id', displayId);

  const proc = spawn(STREAM_HELPER_PATH, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  streamState.proc = proc;
  streamState.codec = codec;
  streamState.configKey = key;
  streamState.hasEmittedFrame = false;
  if (codec === 'jpeg') {
    scheduleInitialStaticFrame(displayId, maxW);
  }

  proc.stdout.on('data', (chunk) => {
    if (streamState.proc !== proc) return;
    parseStreamStdout(chunk);
  });

  const stderrRl = readline.createInterface({ input: proc.stderr });
  stderrRl.on('line', (line) => {
    if (streamState.proc !== proc) return;
    try {
      const msg = JSON.parse(line);
      if (msg.event === 'ready') {
        streamState.meta = {
          codec: msg.codec || streamState.codec,
          displayId: msg.displayId,
          width: msg.width,
          height: msg.height,
          sourceWidth: msg.sourceWidth,
          sourceHeight: msg.sourceHeight,
          fps: msg.fps,
          bitrateKbps: msg.bitrateKbps,
        };
        broadcastStreamJSON({ type: 'streamInfo', op: 'streamReady', ...streamState.meta });
      } else if (msg.event === 'profile') {
        broadcastStreamJSON({ type: 'streamProfile', codec: msg.codec });
      } else if (msg.event === 'error') {
        broadcastStreamJSON({
          op: 'fallback',
          code: msg.code || 'STREAM_ERROR',
          message: msg.message || 'Live stream failed; falling back to Snapshot mode.',
        });
      }
    } catch {
      console.warn(`[mac-stream] ${line}`);
    }
  });

  proc.on('exit', (code, signal) => {
    if (streamState.proc !== proc) return;
    streamState.proc = null;
    streamState.configKey = '';
    streamState.meta = null;
    if (streamSubscribers.size > 0 && signal !== 'SIGTERM' && signal !== 'SIGKILL' && code !== 0) {
      broadcastStreamJSON({
        op: 'fallback',
        code: code === 3 ? 'SCREEN_PERMISSION' : 'STREAM_EXITED',
        message:
          code === 3
            ? 'Screen Recording permission required for Live Stream.'
            : 'Live Stream stopped unexpectedly. Switched to Snapshot mode.',
      });
    } else {
      broadcastStreamJSON({ op: 'streamStopped' });
    }
  });

  proc.on('error', (err) => {
    if (streamState.proc !== proc) return;
    broadcastStreamJSON({
      op: 'fallback',
      code: 'STREAM_SPAWN_ERROR',
      message: `Live Stream failed to start: ${err.message}`,
    });
    stopStreamHelper();
  });
}

function isAllowedHostOrOrigin(req) {
  const hostHeader = String(req.headers.host || '').split(':')[0].toLowerCase();
  const originHeader = req.headers.origin;
  const isSafeHostname = (h) => {
    if (!h) return false;
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
    if (h.endsWith('.local') || h.endsWith('.ts.net')) return true;
    // RFC1918 private LAN IPv4 addresses
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
    return false;
  };
  if (hostHeader && !isSafeHostname(hostHeader)) return false;
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).hostname.toLowerCase();
      if (!isSafeHostname(originHost)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

server.on('upgrade', (req, socket, head) => {
  const ip = getClientIp(req);
  if (!isAllowedHostOrOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    socket.destroy();
    return;
  }

  if (url.pathname !== '/ws' && url.pathname !== '/ws-stream') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  if (isRateLimited(ip)) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
    socket.destroy();
    return;
  }

  const token = url.searchParams.get('token') || req.headers['x-remote-token'] || '';
  if (!safeTokenEquals(String(token))) {
    recordAuthFailure(ip);
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  clearAuthFailures(ip);
  socket.setNoDelay?.(true);
  if (url.pathname === '/ws-stream') {
    streamWss.handleUpgrade(req, socket, head, (ws) => {
      streamWss.emit('connection', ws, req);
    });
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

streamWss.on('connection', (ws, req) => {
  ws.isAlive = true;
  let subscribed = false;
  let urlCodec = 'jpeg';
  try {
    const parsedUrl = new URL(req.url || '/ws-stream', `http://${req.headers.host || 'localhost'}`);
    if (parsedUrl.searchParams.get('codec') === 'h264') urlCodec = 'h264';
  } catch {
    // Keep default jpeg.
  }

  const st = {
    codec: urlCodec,
    needsKeyframe: urlCodec === 'h264',
    awaitingAck: false,
    ackSince: 0,
    latestFrame: null,
    lastSeq: 0,
    ackTimer: null,
  };
  streamSubState.set(ws, st);

  ws.send(JSON.stringify({ type: 'streamInfo', codec: urlCodec, width: streamState.meta?.width || null, height: streamState.meta?.height || null }));

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.op === 'ping') {
        ws.send(JSON.stringify({ op: 'pong', ts: Date.now() }));
      } else if (msg.op === 'ack') {
        clearAckTimer(st);
        st.awaitingAck = false;
        trySendLatestFrame(ws);
      } else if (msg.op === 'requestKeyframe') {
        st.needsKeyframe = true;
        requestStreamKeyframe();
      } else if (msg.op === 'start') {
        subscribed = true;
        streamSubscribers.add(ws);
        const reqCodec = msg.codec === 'h264' ? 'h264' : (msg.codec === 'jpeg' ? 'jpeg' : urlCodec);
        st.codec = reqCodec;
        st.needsKeyframe = reqCodec === 'h264';
        st.awaitingAck = false;
        st.latestFrame = null;
        startStreamHelper({ ...msg, codec: reqCodec });
      } else if (msg.op === 'stop') {
        if (subscribed) {
          subscribed = false;
          clearAckTimer(st);
          st.awaitingAck = false;
          st.latestFrame = null;
          streamSubscribers.delete(ws);
          if (streamSubscribers.size === 0) {
            stopStreamHelper();
          }
        }
      }
    } catch {
      ws.send(JSON.stringify({ op: 'error', error: 'Invalid JSON message' }));
    }
  });

  ws.on('close', () => {
    clearAckTimer(st);
    streamSubState.delete(ws);
    streamSubscribers.delete(ws);
    if (streamSubscribers.size === 0) {
      stopStreamHelper();
    }
  });
});

function handleWsMessage(ws, msg) {
  const op = msg?.op || msg?.cmd || msg?.type;
  if (typeof op !== 'string') return;

  switch (op) {
    case 'ping':
      ws.send(JSON.stringify({ op: 'pong', ts: Date.now() }));
      break;

    case 'status':
      sendHelper({ cmd: 'status' });
      ws.send(
        JSON.stringify({
          op: 'status',
          accessibility: helperState.accessibility,
          displayCount: helperState.displayCount,
          helperRunning: helperState.running,
        })
      );
      break;

    case 'move':
      if (Number.isFinite(msg.dx) && Number.isFinite(msg.dy)) {
        sendHelper({ cmd: 'move', dx: Number(msg.dx), dy: Number(msg.dy) });
      }
      break;

    case 'tapAbs':
      if (Number.isFinite(msg.nx) && Number.isFinite(msg.ny)) {
        sendHelper({
          cmd: 'tapAbs',
          nx: Number(msg.nx),
          ny: Number(msg.ny),
          displayId: Number.isFinite(msg.displayId) ? Number(msg.displayId) : undefined,
          click: typeof msg.click === 'boolean' ? msg.click : true,
          double: Boolean(msg.double),
          button: typeof msg.button === 'string' ? msg.button : 'left',
        });
      }
      break;

    case 'click':
      sendHelper({
        cmd: 'click',
        button: typeof msg.button === 'string' ? msg.button : 'left',
        double: Boolean(msg.double),
        count: Number.isFinite(msg.count) ? Number(msg.count) : undefined,
      });
      break;

    case 'down':
      helperState.dragging = true;
      sendHelper({ cmd: 'down', button: typeof msg.button === 'string' ? msg.button : 'left' });
      break;

    case 'up':
      helperState.dragging = false;
      sendHelper({ cmd: 'up', button: typeof msg.button === 'string' ? msg.button : 'left' });
      break;

    case 'scroll':
      sendHelper({
        cmd: 'scroll',
        dx: Number.isFinite(msg.dx) ? Number(msg.dx) : 0,
        dy: Number.isFinite(msg.dy) ? Number(msg.dy) : 0,
      });
      break;

    case 'key':
      if (typeof msg.key === 'string') {
        sendHelper({
          cmd: 'key',
          key: msg.key,
          mods: Array.isArray(msg.mods) ? msg.mods.filter((m) => typeof m === 'string') : [],
        });
      }
      break;

    case 'type':
      if (typeof msg.text === 'string' && msg.text.length <= 2000) {
        sendHelper({ cmd: 'type', text: msg.text });
      }
      break;

    case 'gesture': {
      const action = msg.action || msg.name;
      if (['mission', 'expose', 'spaceLeft', 'spaceRight'].includes(action)) {
        sendHelper({ cmd: action });
      }
      break;
    }

    case 'releaseAll':
      helperState.dragging = false;
      sendHelper({ cmd: 'releaseAll' });
      break;

    case 'volume':
      handleVolume(msg);
      if (systemMonitor) {
        systemMonitor.invalidateVolume();
        setTimeout(() => {
          systemMonitor?.pollOnce();
        }, 250);
      }
      break;

    case 'media':
      handleMedia(msg);
      break;

    case 'sleep':
      execFile('pmset', ['displaysleepnow'], { timeout: 3000 }, (err) => {
        if (err) console.warn(`[sleep] ${err.message}`);
      });
      break;

    case 'lock':
      sendHelper({ cmd: 'key', key: 'q', mods: ['ctrl', 'cmd'] });
      break;

    case 'open': {
      const requested = String(msg.app || '').trim().toLowerCase();
      const allowedApp = ALLOWED_APPS.get(requested);
      if (!allowedApp) {
        ws.send(JSON.stringify({ op: 'error', error: `App not in allowlist: ${msg.app || ''}` }));
        return;
      }
      execFile('open', ['-a', allowedApp], { timeout: 4000 }, (err) => {
        if (err) {
          ws.send(JSON.stringify({ op: 'error', error: `Failed to open ${allowedApp}` }));
        }
      });
      break;
    }

    case 'runMacro': {
      let steps = null;
      const macroId = typeof msg.id === 'string' ? msg.id : 'inline';
      if (typeof msg.id === 'string' && !Array.isArray(msg.steps)) {
        const found = findMacroById(msg.id);
        if (!found) {
          ws.send(JSON.stringify({ type: 'macroStatus', status: 'error', id: macroId, error: 'Macro not found' }));
          return;
        }
        steps = found.steps;
      } else if (Array.isArray(msg.steps) && msg.steps.length > 0 && msg.steps.length <= 20) {
        steps = [];
        for (const s of msg.steps) {
          const check = validateStep(s, ALLOWED_APPS);
          if (!check.ok) {
            ws.send(JSON.stringify({ type: 'macroStatus', status: 'error', id: macroId, error: check.error }));
            return;
          }
          steps.push(check.step);
        }
      } else {
        ws.send(JSON.stringify({ type: 'macroStatus', status: 'error', id: macroId, error: 'Missing macro id or steps' }));
        return;
      }
      runMacroWorkflow(ws, macroId, steps);
      break;
    }

    case 'cancelMacro':
      cancelActiveMacro(ws, 'cancelled');
      break;

    default:
      ws.send(JSON.stringify({ op: 'error', error: `Unknown op: ${op}` }));
      break;
  }
}

wss.on('connection', (ws) => {
  activeSockets.add(ws);
  ws.isAlive = true;
  startActiveAppPolling();
  clipboardHistory.startWatching();
  systemMonitor?.startPolling();
  if (activeAppState.name || activeAppState.bundleId) {
    ws.send(JSON.stringify({ type: 'activeApp', name: activeAppState.name, bundleId: activeAppState.bundleId }));
  }

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString('utf8'));
      handleWsMessage(ws, msg);
    } catch {
      ws.send(JSON.stringify({ op: 'error', error: 'Invalid JSON message' }));
    }
  });

  ws.on('close', () => {
    activeSockets.delete(ws);
    if (activeSockets.size === 0) {
      stopActiveAppPolling();
      clipboardHistory.stopWatching();
      systemMonitor?.stopPolling();
      cancelActiveMacro(null, 'cancelled');
      // Safety net: never leave mouse or drag stuck when the last client disconnects.
      helperState.dragging = false;
      sendHelper({ cmd: 'releaseAll' });
    }
  });
});

// Server-side heartbeat to clean up dead control and stream sockets.
const heartbeatTimer = setInterval(() => {
  for (const ws of activeSockets) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }
  for (const ws of streamSubscribers) {
    if (ws.isAlive === false) {
      streamSubscribers.delete(ws);
      ws.terminate();
      if (streamSubscribers.size === 0) {
        stopStreamHelper();
      }
      continue;
    }
    ws.isAlive = false;
    if (ws.readyState === WebSocket.OPEN) {
      ws.ping();
    }
  }
}, 15_000);

function shutdown() {
  clearInterval(heartbeatTimer);
  stopActiveAppPolling();
  clipboardHistory.stopWatching();
  systemMonitor?.stopPolling();
  downloadTickets.clear();
  cancelActiveMacro(null, 'cancelled');
  for (const ws of activeSockets) {
    ws.close(1001, 'Server shutting down');
  }
  for (const ws of streamSubscribers) {
    ws.close(1001, 'Server shutting down');
  }
  streamSubscribers.clear();
  stopStreamHelper();
  stopHelper();
  try {
    unlinkSync(SCREEN_TMP_FILE);
  } catch {
    // Temp file may not exist.
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  stopStreamHelper();
});

async function start() {
  cachedMacOsVersion = await getMacOsVersion();
  systemMonitor = new SystemMonitor({
    macosVersion: cachedMacOsVersion,
    onHealth(data) {
      broadcastControlJSON({ type: 'systemHealth', data });
    },
  });
  startHelper();

  server.listen(PORT, HOST, () => {
    const lanIp = getLanIp();
    const pairUrl = `http://${lanIp}:${PORT}/?token=${PAIRING_TOKEN}`;

    const mode = process.env.MACREMOTE_LAUNCHAGENT === '1' ? 'LaunchAgent' : 'manual';
    console.log('\n=== MacRemote (Phase 1) ===');
    console.log(`Mode:       ${mode}`);
    console.log(`Listening:  http://${HOST}:${PORT}`);
    console.log(`LAN IP:     ${lanIp}`);
    console.log(`Token:      ${PAIRING_TOKEN}`);
    console.log(`Pair URL:   ${pairUrl}\n`);
    qrcode.generate(pairUrl, { small: true });
    console.log('');
  });
}

start();
