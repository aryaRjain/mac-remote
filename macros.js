import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

export const ALLOWED_MODS = new Set(['cmd', 'ctrl', 'opt', 'shift']);
export const ALLOWED_GESTURES = new Set(['mission', 'expose', 'spaceLeft', 'spaceRight']);
export const ALLOWED_MEDIA = new Set(['playpause', 'next', 'prev']);
export const ALLOWED_SYS = new Set(['sleep', 'lock']);

// Mirrors mac-input.swift keyMap so no unmapped keys are accepted.
export const ALLOWED_KEYS = new Set([
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm',
  'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  'minus', '-', 'equal', '=', 'leftbracket', '[', 'rightbracket', ']',
  'backslash', '\\', 'semicolon', ';', 'quote', "'", 'grave', '`',
  'comma', ',', 'period', '.', 'slash', '/',
  'enter', 'return', 'tab', 'space', ' ', 'backspace',
  'delete', 'forwarddelete', 'esc', 'escape', 'capslock',
  'left', 'arrowleft', 'right', 'arrowright', 'up', 'arrowup', 'down', 'arrowdown',
  'home', 'end', 'pageup', 'pagedown',
  'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith('-')) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function validateStep(step, allowedAppsMap) {
  if (!step || typeof step !== 'object' || Array.isArray(step)) {
    return { ok: false, error: 'Each step must be an object.' };
  }
  const { type } = step;
  switch (type) {
    case 'key': {
      if (typeof step.key !== 'string') return { ok: false, error: 'key step requires string "key".' };
      const k = step.key.toLowerCase();
      if (!ALLOWED_KEYS.has(k)) return { ok: false, error: `Unsupported key: ${step.key}` };
      const rawMods = Array.isArray(step.mods) ? step.mods : [];
      const mods = [];
      for (const m of rawMods) {
        const nm = String(m).toLowerCase();
        if (!ALLOWED_MODS.has(nm)) return { ok: false, error: `Invalid modifier: ${m}` };
        if (!mods.includes(nm)) mods.push(nm);
      }
      return { ok: true, step: { type: 'key', key: k, mods } };
    }
    case 'type': {
      if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > 1000) {
        return { ok: false, error: 'type step requires text (1-1000 chars).' };
      }
      return { ok: true, step: { type: 'type', text: step.text } };
    }
    case 'paste': {
      if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > 10000) {
        return { ok: false, error: 'paste step requires text (1-10000 chars).' };
      }
      return {
        ok: true,
        step: { type: 'paste', text: step.text, submitEnter: Boolean(step.submitEnter) },
      };
    }
    case 'open': {
      const appKey = String(step.app || '').trim().toLowerCase();
      if (!allowedAppsMap.has(appKey)) {
        return { ok: false, error: `App not in allowlist: ${step.app || ''}` };
      }
      return { ok: true, step: { type: 'open', app: appKey } };
    }
    case 'url': {
      if (!isSafeHttpUrl(step.url)) {
        return { ok: false, error: 'url step requires a valid http:// or https:// URL.' };
      }
      return { ok: true, step: { type: 'url', url: step.url.trim() } };
    }
    case 'volume': {
      if (step.mute === true) {
        return { ok: true, step: { type: 'volume', mute: true } };
      }
      const delta = Number(step.delta);
      if (!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 25) {
        return { ok: false, error: 'volume step requires mute:true or delta between -25 and 25.' };
      }
      return { ok: true, step: { type: 'volume', delta: Math.round(delta) } };
    }
    case 'media': {
      const action = String(step.action || '').toLowerCase();
      if (!ALLOWED_MEDIA.has(action)) {
        return { ok: false, error: `Invalid media action: ${step.action || ''}` };
      }
      return { ok: true, step: { type: 'media', action } };
    }
    case 'gesture': {
      const name = String(step.name || '');
      if (!ALLOWED_GESTURES.has(name)) {
        return { ok: false, error: `Invalid gesture name: ${name}` };
      }
      return { ok: true, step: { type: 'gesture', name } };
    }
    case 'sys': {
      const action = String(step.action || '').toLowerCase();
      if (!ALLOWED_SYS.has(action)) {
        return { ok: false, error: `Invalid sys action: ${step.action || ''}` };
      }
      return { ok: true, step: { type: 'sys', action } };
    }
    case 'delay': {
      const ms = Number(step.ms);
      if (!Number.isInteger(ms) || ms < 50 || ms > 5000) {
        return { ok: false, error: 'delay step requires integer ms between 50 and 5000.' };
      }
      return { ok: true, step: { type: 'delay', ms } };
    }
    default:
      return { ok: false, error: `Unsupported step type: ${String(type)}` };
  }
}

export function validateMacrosPayload(payload, allowedAppsMap) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'Payload must be an object.' };
  }
  const autoSwitch = typeof payload.autoSwitch === 'boolean' ? payload.autoSwitch : true;
  if (!Array.isArray(payload.decks) || payload.decks.length === 0 || payload.decks.length > 20) {
    return { ok: false, error: 'decks must be an array containing 1 to 20 decks.' };
  }

  const decks = [];
  const seenDeckIds = new Set();
  const seenMacroIds = new Set();

  for (const d of payload.decks) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return { ok: false, error: 'Each deck must be an object.' };
    }
    const id = String(d.id || '').trim();
    const name = String(d.name || '').trim();
    if (!id || id.length > 64 || seenDeckIds.has(id)) {
      return { ok: false, error: `Invalid or duplicate deck id: ${id}` };
    }
    if (!name || name.length > 40) {
      return { ok: false, error: `Deck "${id}" requires a name (1-40 chars).` };
    }
    seenDeckIds.add(id);

    const rawMatch = Array.isArray(d.match) ? d.match : [];
    const match = rawMatch
      .map((m) => String(m || '').trim().toLowerCase())
      .filter((m) => m.length > 0 && m.length <= 128)
      .slice(0, 20);

    if (!Array.isArray(d.macros) || d.macros.length > 60) {
      return { ok: false, error: `Deck "${name}" macros must be an array (max 60).` };
    }

    const macros = [];
    for (const m of d.macros) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        return { ok: false, error: `Each macro in deck "${name}" must be an object.` };
      }
      const mid = String(m.id || '').trim();
      const label = String(m.label || '').trim();
      if (!mid || mid.length > 64 || seenMacroIds.has(mid)) {
        return { ok: false, error: `Invalid or duplicate macro id: ${mid}` };
      }
      if (!label || label.length > 36) {
        return { ok: false, error: `Macro "${mid}" requires a label (1-36 chars).` };
      }
      seenMacroIds.add(mid);

      const icon = String(m.icon || '').trim().slice(0, 8);
      const color = typeof m.color === 'string' && COLOR_RE.test(m.color) ? m.color : '#6366f1';
      const confirm = Boolean(m.confirm);

      if (!Array.isArray(m.steps) || m.steps.length === 0 || m.steps.length > 20) {
        return { ok: false, error: `Macro "${label}" requires 1 to 20 steps.` };
      }
      const steps = [];
      for (const s of m.steps) {
        const res = validateStep(s, allowedAppsMap);
        if (!res.ok) {
          return { ok: false, error: `Macro "${label}": ${res.error}` };
        }
        steps.push(res.step);
      }

      macros.push({ id: mid, label, icon, color, confirm, steps });
    }

    decks.push({ id, name, match, macros });
  }

  return { ok: true, data: { autoSwitch, decks } };
}

export function getDefaultMacros() {
  return {
    autoSwitch: true,
    decks: [
      {
        id: 'general',
        name: 'General',
        match: [],
        macros: [
          { id: 'gen-spotlight', label: 'Spotlight', icon: '🔍', color: '#6366f1', confirm: false, steps: [{ type: 'key', key: 'space', mods: ['cmd'] }] },
          { id: 'gen-switch', label: 'App Switch', icon: '⇄', color: '#3b82f6', confirm: false, steps: [{ type: 'key', key: 'tab', mods: ['cmd'] }] },
          { id: 'gen-mission', label: 'Mission', icon: '🪟', color: '#8b5cf6', confirm: false, steps: [{ type: 'gesture', name: 'mission' }] },
          { id: 'gen-space-l', label: 'Space ←', icon: '◀', color: '#475569', confirm: false, steps: [{ type: 'gesture', name: 'spaceLeft' }] },
          { id: 'gen-space-r', label: 'Space →', icon: '▶', color: '#475569', confirm: false, steps: [{ type: 'gesture', name: 'spaceRight' }] },
          { id: 'gen-shot', label: 'Screenshot', icon: '📸', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: '4', mods: ['cmd', 'shift'] }] },
          { id: 'gen-vol-down', label: 'Vol −', icon: '🔉', color: '#334155', confirm: false, steps: [{ type: 'volume', delta: -6 }] },
          { id: 'gen-mute', label: 'Mute', icon: '🔇', color: '#64748b', confirm: false, steps: [{ type: 'volume', mute: true }] },
          { id: 'gen-vol-up', label: 'Vol +', icon: '🔊', color: '#334155', confirm: false, steps: [{ type: 'volume', delta: 6 }] },
          {
            id: 'gen-work-mode',
            label: 'Work Mode',
            icon: '🚀',
            color: '#10b981',
            confirm: false,
            steps: [
              { type: 'open', app: 'chrome' },
              { type: 'delay', ms: 400 },
              { type: 'open', app: 'terminal' },
            ],
          },
          {
            id: 'gen-pause-lock',
            label: 'Pause & Lock',
            icon: '🌙',
            color: '#f59e0b',
            confirm: true,
            steps: [
              { type: 'media', action: 'playpause' },
              { type: 'delay', ms: 300 },
              { type: 'sys', action: 'lock' },
            ],
          },
          { id: 'gen-lock', label: 'Lock Mac', icon: '🔒', color: '#ef4444', confirm: true, steps: [{ type: 'sys', action: 'lock' }] },
          { id: 'gen-sleep', label: 'Sleep Display', icon: '💤', color: '#dc2626', confirm: true, steps: [{ type: 'sys', action: 'sleep' }] },
        ],
      },
      {
        id: 'browser',
        name: 'Browser',
        match: ['safari', 'google chrome', 'chrome', 'arc', 'firefox', 'com.apple.safari', 'com.google.chrome'],
        macros: [
          { id: 'br-new-tab', label: 'New Tab', icon: '➕', color: '#10b981', confirm: false, steps: [{ type: 'key', key: 't', mods: ['cmd'] }] },
          { id: 'br-close-tab', label: 'Close Tab', icon: '✕', color: '#ef4444', confirm: false, steps: [{ type: 'key', key: 'w', mods: ['cmd'] }] },
          { id: 'br-reload', label: 'Reload', icon: '↻', color: '#3b82f6', confirm: false, steps: [{ type: 'key', key: 'r', mods: ['cmd'] }] },
          { id: 'br-url', label: 'Address Bar', icon: '🔗', color: '#6366f1', confirm: false, steps: [{ type: 'key', key: 'l', mods: ['cmd'] }] },
          { id: 'br-find', label: 'Find', icon: '🔎', color: '#8b5cf6', confirm: false, steps: [{ type: 'key', key: 'f', mods: ['cmd'] }] },
          { id: 'br-back', label: 'Back', icon: '←', color: '#475569', confirm: false, steps: [{ type: 'key', key: '[', mods: ['cmd'] }] },
          { id: 'br-fwd', label: 'Forward', icon: '→', color: '#475569', confirm: false, steps: [{ type: 'key', key: ']', mods: ['cmd'] }] },
          { id: 'br-copy', label: 'Copy', icon: '📋', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: 'c', mods: ['cmd'] }] },
          { id: 'br-paste', label: 'Paste', icon: '📥', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: 'v', mods: ['cmd'] }] },
          { id: 'br-undo', label: 'Undo', icon: '↩', color: '#f59e0b', confirm: false, steps: [{ type: 'key', key: 'z', mods: ['cmd'] }] },
          { id: 'br-zoom-in', label: 'Zoom +', icon: '⊕', color: '#334155', confirm: false, steps: [{ type: 'key', key: '=', mods: ['cmd'] }] },
          { id: 'br-zoom-out', label: 'Zoom −', icon: '⊖', color: '#334155', confirm: false, steps: [{ type: 'key', key: '-', mods: ['cmd'] }] },
        ],
      },
      {
        id: 'vscode',
        name: 'VS Code',
        match: ['visual studio code', 'code', 'com.microsoft.vscode'],
        macros: [
          { id: 'vs-save', label: 'Save', icon: '💾', color: '#10b981', confirm: false, steps: [{ type: 'key', key: 's', mods: ['cmd'] }] },
          { id: 'vs-open', label: 'Quick Open', icon: '📄', color: '#3b82f6', confirm: false, steps: [{ type: 'key', key: 'p', mods: ['cmd'] }] },
          { id: 'vs-palette', label: 'Palette', icon: '⌘', color: '#6366f1', confirm: false, steps: [{ type: 'key', key: 'p', mods: ['cmd', 'shift'] }] },
          { id: 'vs-find', label: 'Find', icon: '🔎', color: '#8b5cf6', confirm: false, steps: [{ type: 'key', key: 'f', mods: ['cmd'] }] },
          { id: 'vs-replace', label: 'Replace', icon: '⇄', color: '#8b5cf6', confirm: false, steps: [{ type: 'key', key: 'f', mods: ['cmd', 'opt'] }] },
          { id: 'vs-comment', label: 'Comment', icon: '//', color: '#475569', confirm: false, steps: [{ type: 'key', key: '/', mods: ['cmd'] }] },
          { id: 'vs-undo', label: 'Undo', icon: '↩', color: '#f59e0b', confirm: false, steps: [{ type: 'key', key: 'z', mods: ['cmd'] }] },
          { id: 'vs-redo', label: 'Redo', icon: '↪', color: '#f59e0b', confirm: false, steps: [{ type: 'key', key: 'z', mods: ['cmd', 'shift'] }] },
          { id: 'vs-all', label: 'Select All', icon: '▤', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: 'a', mods: ['cmd'] }] },
          { id: 'vs-copy', label: 'Copy', icon: '📋', color: '#334155', confirm: false, steps: [{ type: 'key', key: 'c', mods: ['cmd'] }] },
          { id: 'vs-paste', label: 'Paste', icon: '📥', color: '#334155', confirm: false, steps: [{ type: 'key', key: 'v', mods: ['cmd'] }] },
          { id: 'vs-cut', label: 'Cut', icon: '✂', color: '#ef4444', confirm: false, steps: [{ type: 'key', key: 'x', mods: ['cmd'] }] },
        ],
      },
      {
        id: 'terminal',
        name: 'Terminal',
        match: ['terminal', 'iterm', 'iterm2', 'com.apple.terminal', 'com.googlecode.iterm2'],
        macros: [
          { id: 'term-ctrlc', label: 'Interrupt', icon: '⛔', color: '#ef4444', confirm: false, steps: [{ type: 'key', key: 'c', mods: ['ctrl'] }] },
          { id: 'term-clear', label: 'Clear', icon: '🧹', color: '#6366f1', confirm: false, steps: [{ type: 'key', key: 'k', mods: ['cmd'] }] },
          { id: 'term-new', label: 'New Tab', icon: '➕', color: '#10b981', confirm: false, steps: [{ type: 'key', key: 't', mods: ['cmd'] }] },
          { id: 'term-close', label: 'Close Tab', icon: '✕', color: '#dc2626', confirm: false, steps: [{ type: 'key', key: 'w', mods: ['cmd'] }] },
          { id: 'term-rev', label: 'Search Hist', icon: '🔎', color: '#8b5cf6', confirm: false, steps: [{ type: 'key', key: 'r', mods: ['ctrl'] }] },
          { id: 'term-copy', label: 'Copy', icon: '📋', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: 'c', mods: ['cmd'] }] },
          { id: 'term-paste', label: 'Paste', icon: '📥', color: '#0ea5e9', confirm: false, steps: [{ type: 'key', key: 'v', mods: ['cmd'] }] },
          { id: 'term-prev', label: 'Prev Tab', icon: '◀', color: '#475569', confirm: false, steps: [{ type: 'key', key: '[', mods: ['cmd', 'shift'] }] },
          { id: 'term-next', label: 'Next Tab', icon: '▶', color: '#475569', confirm: false, steps: [{ type: 'key', key: ']', mods: ['cmd', 'shift'] }] },
        ],
      },
      {
        id: 'media',
        name: 'Media',
        match: ['music', 'spotify', 'com.apple.music', 'com.spotify.client'],
        macros: [
          { id: 'med-prev', label: 'Prev', icon: '⏮', color: '#475569', confirm: false, steps: [{ type: 'media', action: 'prev' }] },
          { id: 'med-play', label: 'Play / Pause', icon: '⏯', color: '#10b981', confirm: false, steps: [{ type: 'media', action: 'playpause' }] },
          { id: 'med-next', label: 'Next', icon: '⏭', color: '#475569', confirm: false, steps: [{ type: 'media', action: 'next' }] },
          { id: 'med-vol-d', label: 'Vol −', icon: '🔉', color: '#334155', confirm: false, steps: [{ type: 'volume', delta: -6 }] },
          { id: 'med-mute', label: 'Mute', icon: '🔇', color: '#64748b', confirm: false, steps: [{ type: 'volume', mute: true }] },
          { id: 'med-vol-u', label: 'Vol +', icon: '🔊', color: '#334155', confirm: false, steps: [{ type: 'volume', delta: 6 }] },
        ],
      },
    ],
  };
}

export function loadMacros(macrosPath, allowedAppsMap) {
  if (existsSync(macrosPath)) {
    try {
      const parsed = JSON.parse(readFileSync(macrosPath, 'utf8'));
      const validated = validateMacrosPayload(parsed, allowedAppsMap);
      if (validated.ok) return validated.data;
    } catch {
      // Fall through to seed defaults.
    }
  }
  const defaults = getDefaultMacros();
  saveMacrosAtomic(macrosPath, defaults);
  return defaults;
}

export function saveMacrosAtomic(macrosPath, data) {
  const tmpPath = `${macrosPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, macrosPath);
}
