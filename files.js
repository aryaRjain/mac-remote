import {
  mkdirSync,
  existsSync,
  promises as fsp,
  createReadStream,
  createWriteStream,
  unlinkSync,
} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const BLOCKED_FILENAMES = new Set([
  '.remote-token',
  'macros.json',
  'clipboard-history.json',
]);

const MIME_MAP = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/plain; charset=utf-8'],
  ['.json', 'application/json'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.zip', 'application/zip'],
  ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.wav', 'audio/wav'],
]);

// Safe inline preview types ONLY (never HTML, SVG, XML, XHTML, JS).
const SAFE_INLINE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.txt',
]);

const DANGEROUS_EXTS = new Set([
  '.html', '.htm', '.svg', '.xhtml', '.xml', '.js', '.mjs', '.cjs',
]);

export function buildRoots() {
  const home = os.homedir();
  const inboxPath = path.join(home, 'Downloads', 'MacRemote');
  mkdirSync(inboxPath, { recursive: true });

  if (process.env.SHARE_ROOTS && process.env.SHARE_ROOTS.trim()) {
    const custom = [];
    for (const entry of process.env.SHARE_ROOTS.split(',')) {
      const [idRaw, dirRaw] = entry.split('=').map((s) => (s || '').trim());
      if (!idRaw || !dirRaw) continue;
      const resolved = path.resolve(dirRaw);
      if (resolved === '/' || resolved === path.join(home, '.ssh')) continue;
      if (!existsSync(resolved)) continue;
      custom.push({
        id: idRaw.toLowerCase(),
        label: idRaw,
        path: resolved,
        writable: idRaw.toLowerCase() === 'inbox',
        deletable: idRaw.toLowerCase() === 'inbox',
      });
    }
    if (custom.length > 0) return custom;
  }

  return [
    { id: 'inbox', label: 'Inbox', path: inboxPath, writable: true, deletable: true },
    { id: 'downloads', label: 'Downloads', path: path.join(home, 'Downloads'), writable: false, deletable: false },
    { id: 'desktop', label: 'Desktop', path: path.join(home, 'Desktop'), writable: false, deletable: false },
  ];
}

export function getMaxUploadBytes() {
  const mb = Number(process.env.MAX_UPLOAD_MB || 500);
  const clampedMb = Number.isFinite(mb) && mb > 0 ? Math.min(mb, 4096) : 500;
  return Math.floor(clampedMb * 1024 * 1024);
}

export function getMimeType(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (DANGEROUS_EXTS.has(ext)) return 'application/octet-stream';
  return MIME_MAP.get(ext) || 'application/octet-stream';
}

export function isSafeInlineExt(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (DANGEROUS_EXTS.has(ext)) return false;
  return SAFE_INLINE_EXTS.has(ext);
}

export function sanitizeFilename(rawName) {
  let decoded = String(rawName || 'upload.bin');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw if malformed percent-encoding.
  }
  // Strip null bytes, control chars, directory separators, and leading dots.
  decoded = decoded.replace(/[\x00-\x1f\x7f]/g, '');
  decoded = decoded.replace(/\\/g, '/');
  decoded = path.posix.basename(decoded);
  decoded = decoded.replace(/^\.+/, '').trim();
  if (!decoded) decoded = 'upload.bin';

  // Cap length while preserving extension.
  const ext = path.extname(decoded).slice(0, 16);
  const base = path.basename(decoded, path.extname(decoded)).trim() || 'file';
  const maxBase = Math.max(1, 140 - ext.length);
  const safeBase = base.slice(0, maxBase);
  return `${safeBase}${ext}`;
}

export async function uniqueFilename(dirPath, desiredName) {
  const ext = path.extname(desiredName);
  const base = path.basename(desiredName, ext);
  let candidate = desiredName;
  let counter = 1;
  while (existsSync(path.join(dirPath, candidate))) {
    candidate = `${base} (${counter})${ext}`;
    counter += 1;
    if (counter > 9999) {
      candidate = `${base}-${randomBytes(4).toString('hex')}${ext}`;
      break;
    }
  }
  return candidate;
}

export function validateRelPath(relRaw) {
  if (relRaw === undefined || relRaw === null || relRaw === '') return '';
  if (typeof relRaw !== 'string') return null;
  if (relRaw.includes('\0') || relRaw.includes('\\')) return null;
  if (path.isAbsolute(relRaw)) return null;
  const parts = relRaw.split('/').filter((p) => p.length > 0 && p !== '.');
  for (const seg of parts) {
    if (seg === '..') return null;
    if (seg.startsWith('.')) return null;
    if (BLOCKED_FILENAMES.has(seg.toLowerCase())) return null;
  }
  return parts.join('/');
}

export async function resolveSafePath(roots, rootId, relRaw) {
  const root = roots.find((r) => r.id === String(rootId || '').toLowerCase());
  if (!root) return { ok: false, status: 404, error: 'Unknown file root' };

  const cleanRel = validateRelPath(relRaw);
  if (cleanRel === null) {
    return { ok: false, status: 403, error: 'Invalid or forbidden path' };
  }

  let realRoot;
  try {
    realRoot = await fsp.realpath(root.path);
  } catch {
    return { ok: false, status: 404, error: 'Root directory unavailable' };
  }

  const candidate = cleanRel ? path.join(realRoot, cleanRel) : realRoot;
  let realTarget;
  try {
    realTarget = await fsp.realpath(candidate);
  } catch {
    // Check if it's a dangling symlink or missing file.
    return { ok: false, status: 404, error: 'File or folder not found' };
  }

  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    return { ok: false, status: 403, error: 'Path escapes allowed root' };
  }

  const baseName = path.basename(realTarget);
  if (realTarget !== realRoot && (baseName.startsWith('.') || BLOCKED_FILENAMES.has(baseName.toLowerCase()))) {
    return { ok: false, status: 403, error: 'Access to hidden or protected file is blocked' };
  }

  return { ok: true, root, realRoot, realTarget, relPath: cleanRel };
}

export async function listDirectory(roots, rootId, relRaw, maxEntries = 500) {
  const resolved = await resolveSafePath(roots, rootId, relRaw);
  if (!resolved.ok) return resolved;

  let stat;
  try {
    stat = await fsp.stat(resolved.realTarget);
  } catch {
    return { ok: false, status: 404, error: 'Directory not found' };
  }
  if (!stat.isDirectory()) {
    return { ok: false, status: 400, error: 'Target is not a directory' };
  }

  const dirents = await fsp.readdir(resolved.realTarget, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (d.name.startsWith('.') || BLOCKED_FILENAMES.has(d.name.toLowerCase())) continue;
    if (d.name.includes('.part-')) continue;
    const childAbs = path.join(resolved.realTarget, d.name);
    let realChild;
    try {
      realChild = await fsp.realpath(childAbs);
    } catch {
      continue;
    }
    if (!realChild.startsWith(resolved.realRoot + path.sep)) continue;
    let st;
    try {
      st = await fsp.stat(realChild);
    } catch {
      continue;
    }
    const relPath = resolved.relPath ? `${resolved.relPath}/${d.name}` : d.name;
    entries.push({
      name: d.name,
      relPath,
      isDir: st.isDirectory(),
      size: st.isDirectory() ? 0 : st.size,
      mtime: st.mtimeMs,
      mimeType: st.isDirectory() ? null : getMimeType(d.name),
      previewable: !st.isDirectory() && isSafeInlineExt(d.name),
    });
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  const truncated = entries.length > maxEntries;
  return {
    ok: true,
    root: resolved.root.id,
    path: resolved.relPath,
    truncated,
    entries: truncated ? entries.slice(0, maxEntries) : entries,
  };
}

export async function handleStreamingUpload(req, roots, maxBytes) {
  const inbox = roots.find((r) => r.id === 'inbox' && r.writable);
  if (!inbox) {
    return { ok: false, status: 403, error: 'Upload inbox is not configured.' };
  }

  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const cl = Number(contentLengthHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      return { ok: false, status: 413, error: `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.` };
    }
  }

  const realRoot = await fsp.realpath(inbox.path);
  const safeName = sanitizeFilename(req.headers['x-file-name'] || req.query?.name || 'upload.bin');
  const tmpName = `.part-${randomUUID()}`;
  const tmpPath = path.join(realRoot, tmpName);

  const cleanupTmp = () => {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
  };

  return new Promise((resolve) => {
    let bytesWritten = 0;
    let settled = false;
    const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o644 });

    const fail = (status, error) => {
      if (settled) return;
      settled = true;
      req.unpipe(out);
      out.destroy();
      cleanupTmp();
      resolve({ ok: false, status, error });
    };

    req.on('data', (chunk) => {
      bytesWritten += chunk.length;
      if (bytesWritten > maxBytes) {
        fail(413, `File exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
        req.destroy();
      }
    });

    req.on('aborted', () => fail(400, 'Upload aborted by client.'));
    req.on('error', (err) => fail(400, `Upload error: ${err.message}`));
    out.on('error', (err) => fail(500, `Disk write error: ${err.message}`));

    out.on('finish', async () => {
      if (settled) return;
      settled = true;
      try {
        const finalName = await uniqueFilename(realRoot, safeName);
        const finalPath = path.join(realRoot, finalName);
        await fsp.rename(tmpPath, finalPath);
        const st = await fsp.stat(finalPath);
        resolve({
          ok: true,
          name: finalName,
          size: st.size,
          mtime: st.mtimeMs,
          relPath: finalName,
        });
      } catch (err) {
        cleanupTmp();
        resolve({ ok: false, status: 500, error: `Failed to finalize upload: ${err.message}` });
      }
    });

    req.pipe(out);
  });
}

// Single-use 30-second download tickets.
export class TicketStore {
  constructor() {
    this.map = new Map();
    this.timer = null;
  }

  prune() {
    const now = Date.now();
    for (const [key, entry] of this.map) {
      if (entry.expiresAt <= now) {
        this.map.delete(key);
      }
    }
    if (this.map.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  issue(payload, ttlMs = 30_000) {
    this.prune();
    const ticket = randomBytes(24).toString('base64url');
    this.map.set(ticket, { ...payload, expiresAt: Date.now() + ttlMs });
    if (!this.timer) {
      this.timer = setInterval(() => this.prune(), 15_000);
      this.timer.unref?.();
    }
    return ticket;
  }

  // Keep ticket valid for its exact single file across Range/GET/HEAD probes until 30s TTL expires.
  consume(ticket) {
    if (typeof ticket !== 'string' || !ticket) return null;
    this.prune();
    const entry = this.map.get(ticket);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(ticket);
      return null;
    }
    return entry;
  }

  clear() {
    this.map.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function formatContentDisposition(fileName, inline = false) {
  const safeAscii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const mode = inline ? 'inline' : 'attachment';
  return `${mode}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

export async function sendFileWithRange(req, res, realTarget, wantInline = false) {
  let stat;
  try {
    stat = await fsp.stat(realTarget);
  } catch {
    res.status(404).json({ ok: false, error: 'File not found' });
    return;
  }
  if (!stat.isFile()) {
    res.status(400).json({ ok: false, error: 'Not a regular file' });
    return;
  }

  const fileName = path.basename(realTarget);
  const allowInline = wantInline && isSafeInlineExt(fileName);
  const mime = allowInline ? getMimeType(fileName) : 'application/octet-stream';

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', formatContentDisposition(fileName, allowInline));

  const rangeHeader = req.headers.range;
  if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const [startStr, endStr] = rangeHeader.slice(6).split('-');
    const start = startStr ? Number(startStr) : 0;
    const end = endStr ? Math.min(stat.size - 1, Number(endStr)) : stat.size - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= stat.size) {
      res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    createReadStream(realTarget, { start, end }).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(stat.size));
  createReadStream(realTarget).pipe(res);
}
