import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync, unlinkSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const MAX_ITEM_BYTES = 50_000;
const MAX_ITEMS = 200;

export class ClipboardHistory {
  constructor(filePath, { onNewItem = () => {} } = {}) {
    this.filePath = filePath;
    this.onNewItem = onNewItem;
    this.items = [];
    this.settings = { paused: false, persist: true };
    this.lastObserved = null;
    this.timer = null;
    this.polling = false;
    this.load();
  }

  load() {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(parsed.items)) {
        this.items = parsed.items
          .filter((i) => i && typeof i.id === 'string' && typeof i.text === 'string')
          .slice(0, MAX_ITEMS);
      }
      if (parsed.settings && typeof parsed.settings === 'object') {
        this.settings = {
          paused: Boolean(parsed.settings.paused),
          persist: parsed.settings.persist !== false,
        };
      }
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore chmod failure.
      }
    } catch {
      this.items = [];
    }
  }

  save() {
    if (!this.settings.persist) return;
    const tmp = `${this.filePath}.tmp.${process.pid}`;
    const payload = JSON.stringify({ items: this.items, settings: this.settings }, null, 2);
    writeFileSync(tmp, `${payload}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore chmod failure.
    }
  }

  removeDiskFile() {
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath);
    } catch {
      // Ignore.
    }
  }

  enforceLimit() {
    while (this.items.length > MAX_ITEMS) {
      // Evict oldest unpinned item first.
      let evictIdx = -1;
      for (let i = this.items.length - 1; i >= 0; i -= 1) {
        if (!this.items[i].pinned) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx === -1) evictIdx = this.items.length - 1;
      this.items.splice(evictIdx, 1);
    }
  }

  record(text, source = 'mac', { ignorePause = false } = {}) {
    if (typeof text !== 'string') return null;
    if (!ignorePause && this.settings.paused) return null;
    if (text.trim().length === 0) return null;
    if (Buffer.byteLength(text, 'utf8') > MAX_ITEM_BYTES) return null;

    const now = Date.now();
    this.lastObserved = text;

    // Deduplicate exact match by promoting to top.
    const existingIdx = this.items.findIndex((i) => i.text === text);
    if (existingIdx !== -1) {
      const [existing] = this.items.splice(existingIdx, 1);
      existing.ts = now;
      if (source) existing.source = source;
      this.items.unshift(existing);
      this.save();
      this.onNewItem(existing);
      return existing;
    }

    const item = {
      id: randomBytes(8).toString('hex'),
      text,
      source: source === 'phone' ? 'phone' : 'mac',
      pinned: false,
      ts: now,
      length: text.length,
    };
    this.items.unshift(item);
    this.enforceLimit();
    this.save();
    this.onNewItem(item);
    return item;
  }

  query({ q = '', pinnedOnly = false, limit = 100 } = {}) {
    const term = String(q || '').trim().toLowerCase();
    const max = Math.max(1, Math.min(200, Number(limit) || 100));
    let out = this.items;
    if (pinnedOnly) out = out.filter((i) => i.pinned);
    if (term) out = out.filter((i) => i.text.toLowerCase().includes(term));
    return {
      items: out.slice(0, max),
      settings: { ...this.settings },
    };
  }

  getById(id) {
    return this.items.find((i) => i.id === id) || null;
  }

  setPinned(id, pinned) {
    const item = this.getById(id);
    if (!item) return null;
    item.pinned = Boolean(pinned);
    this.save();
    return item;
  }

  deleteById(id) {
    const idx = this.items.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    this.items.splice(idx, 1);
    this.save();
    return true;
  }

  clear({ all = false } = {}) {
    if (all) {
      this.items = [];
    } else {
      this.items = this.items.filter((i) => i.pinned);
    }
    this.save();
    return this.items.length;
  }

  updateSettings({ paused, persist }) {
    if (typeof paused === 'boolean') this.settings.paused = paused;
    if (typeof persist === 'boolean') {
      this.settings.persist = persist;
      if (!persist) {
        this.removeDiskFile();
      } else {
        this.save();
      }
    } else {
      this.save();
    }
    return { ...this.settings };
  }

  pollOnce() {
    if (this.polling || this.settings.paused) return;
    this.polling = true;
    execFile('pbpaste', [], { maxBuffer: MAX_ITEM_BYTES * 2, timeout: 2500 }, (err, stdout) => {
      this.polling = false;
      if (err) return;
      if (typeof stdout !== 'string' || stdout === this.lastObserved) return;
      if (stdout.trim().length === 0) return;
      if (Buffer.byteLength(stdout, 'utf8') > MAX_ITEM_BYTES) {
        this.lastObserved = stdout;
        return;
      }
      this.record(stdout, 'mac');
    });
  }

  startWatching() {
    if (this.timer) return;
    this.pollOnce();
    this.timer = setInterval(() => this.pollOnce(), 1500);
  }

  stopWatching() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
