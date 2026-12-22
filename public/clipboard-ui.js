function relativeTime(ts) {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function initClipboardUI({ getToken, showToast, haptic }) {
  const $ = (id) => document.getElementById(id);
  const searchInput = $('clipSearchInput');
  const filterAllBtn = $('clipFilterAllBtn');
  const filterPinBtn = $('clipFilterPinBtn');
  const pauseBtn = $('clipPauseBtn');
  const persistBtn = $('clipPersistBtn');
  const clearBtn = $('clipClearBtn');
  const listEl = $('clipHistoryList');
  const pausedBadge = $('clipPausedBadge');

  let pinnedOnly = false;
  let settings = { paused: false, persist: true };
  let items = [];
  let expandedId = null;
  let clearArmed = false;
  let clearTimer = null;
  let searchTimer = null;

  function renderSettings() {
    pauseBtn.classList.toggle('active', settings.paused);
    pauseBtn.textContent = settings.paused ? 'Resume' : 'Pause';
    pausedBadge.classList.toggle('hidden', !settings.paused);
    persistBtn.classList.toggle('active', settings.persist);
    persistBtn.textContent = settings.persist ? 'Save: Mac' : 'Session Only';
    filterAllBtn.classList.toggle('active', !pinnedOnly);
    filterPinBtn.classList.toggle('active', pinnedOnly);
  }

  function renderItems() {
    listEl.innerHTML = '';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'small-note';
      empty.style.padding = '12px 0';
      empty.style.textAlign = 'center';
      empty.textContent = pinnedOnly ? 'No pinned items.' : 'No clipboard history yet.';
      listEl.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement('div');
      card.className = `clip-item${item.pinned ? ' pinned' : ''}`;

      const top = document.createElement('div');
      top.className = 'clip-item-meta';
      const badge = document.createElement('span');
      badge.className = `clip-source ${item.source}`;
      badge.textContent = item.source === 'phone' ? 'Phone' : 'Mac';
      const metaText = document.createElement('span');
      metaText.textContent = `${relativeTime(item.ts)} · ${item.length ?? item.text.length} chars`;
      top.append(badge, metaText);

      const body = document.createElement('div');
      body.className = `clip-item-text${expandedId === item.id ? ' expanded' : ''}`;
      body.textContent = item.text;
      body.addEventListener('click', () => {
        expandedId = expandedId === item.id ? null : item.id;
        renderItems();
      });

      const actions = document.createElement('div');
      actions.className = 'clip-item-actions';

      const phoneBtn = document.createElement('button');
      phoneBtn.type = 'button';
      phoneBtn.className = 'chip-btn';
      phoneBtn.textContent = 'Copy';
      phoneBtn.addEventListener('click', async () => {
        if (navigator.clipboard?.writeText) {
          try {
            await navigator.clipboard.writeText(item.text);
            showToast('Copied to phone');
            haptic(8);
            return;
          } catch {
            // Fall through to execCommand fallback.
          }
        }
        try {
          const ta = document.createElement('textarea');
          ta.value = item.text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          ta.setSelectionRange(0, ta.value.length);
          const ok = document.execCommand('copy');
          ta.remove();
          if (ok) {
            showToast('Copied to phone');
            haptic(8);
            return;
          }
        } catch {
          // Fall through to typeBox fallback.
        }
        const typeBox = document.getElementById('typeBox');
        if (typeBox) typeBox.value = item.text;
        showToast('Placed in text box');
      });

      const toMacBtn = document.createElement('button');
      toMacBtn.type = 'button';
      toMacBtn.className = 'chip-btn';
      toMacBtn.textContent = 'To Mac';
      toMacBtn.addEventListener('click', () => copyToMac(item.id, false));

      const pasteBtn = document.createElement('button');
      pasteBtn.type = 'button';
      pasteBtn.className = 'chip-btn';
      pasteBtn.textContent = 'Paste ⌘V';
      pasteBtn.addEventListener('click', () => copyToMac(item.id, true));

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = `chip-btn${item.pinned ? ' active' : ''}`;
      pinBtn.textContent = item.pinned ? 'Unpin' : 'Pin';
      pinBtn.addEventListener('click', () => togglePin(item));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'chip-btn danger-chip';
      delBtn.textContent = 'Del';
      delBtn.addEventListener('click', () => removeItem(item.id));

      actions.append(phoneBtn, toMacBtn, pasteBtn, pinBtn, delBtn);
      card.append(top, body, actions);
      listEl.appendChild(card);
    }
  }

  async function load() {
    const token = getToken();
    if (!token) return;
    const q = searchInput.value.trim();
    try {
      const url = `/api/clipboard/history?q=${encodeURIComponent(q)}&pinned=${pinnedOnly ? '1' : '0'}&limit=100`;
      const res = await fetch(url, {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      items = data.items || [];
      if (data.settings) settings = data.settings;
      renderSettings();
      renderItems();
    } catch {
      // Ignore transient error.
    }
  }

  async function copyToMac(id, paste) {
    const token = getToken();
    try {
      const res = await fetch(`/api/clipboard/history/${encodeURIComponent(id)}/copy`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-remote-token': token },
        body: JSON.stringify({ paste }),
      });
      if (!res.ok) throw new Error();
      showToast(paste ? 'Pasted on Mac ⌘V' : 'Copied to Mac clipboard');
      haptic(8);
    } catch {
      showToast('Copy failed');
    }
  }

  async function togglePin(item) {
    const token = getToken();
    try {
      const res = await fetch(`/api/clipboard/history/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-remote-token': token },
        body: JSON.stringify({ pinned: !item.pinned }),
      });
      if (!res.ok) throw new Error();
      load();
      haptic(6);
    } catch {
      showToast('Pin update failed');
    }
  }

  async function removeItem(id) {
    const token = getToken();
    try {
      const res = await fetch(`/api/clipboard/history/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'x-remote-token': token },
      });
      if (!res.ok) throw new Error();
      load();
      haptic(8);
    } catch {
      showToast('Delete failed');
    }
  }

  async function updateSettings(patch) {
    const token = getToken();
    try {
      const res = await fetch('/api/clipboard/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-remote-token': token },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      settings = data.settings;
      renderSettings();
      haptic(6);
    } catch {
      showToast('Settings update failed');
    }
  }

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(load, 150);
  });

  filterAllBtn.addEventListener('click', () => {
    pinnedOnly = false;
    renderSettings();
    load();
  });

  filterPinBtn.addEventListener('click', () => {
    pinnedOnly = true;
    renderSettings();
    load();
  });

  pauseBtn.addEventListener('click', () => updateSettings({ paused: !settings.paused }));
  persistBtn.addEventListener('click', () => updateSettings({ persist: !settings.persist }));

  clearBtn.addEventListener('click', async () => {
    if (!clearArmed) {
      clearArmed = true;
      clearBtn.textContent = 'Confirm?';
      clearBtn.classList.add('armed');
      haptic(10);
      clearTimer = setTimeout(() => {
        clearArmed = false;
        clearBtn.textContent = 'Clear';
        clearBtn.classList.remove('armed');
      }, 3000);
      return;
    }
    clearTimeout(clearTimer);
    clearArmed = false;
    clearBtn.textContent = 'Clear';
    clearBtn.classList.remove('armed');
    const token = getToken();
    try {
      const res = await fetch('/api/clipboard/history', {
        method: 'DELETE',
        headers: { 'x-remote-token': token },
      });
      if (!res.ok) throw new Error();
      load();
      showToast('Cleared unpinned history');
    } catch {
      showToast('Clear failed');
    }
  });

  return {
    load,
    handleClipboardChanged() {
      load();
    },
  };
}
