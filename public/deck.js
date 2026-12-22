const STEP_TYPES = [
  'key',
  'type',
  'paste',
  'open',
  'url',
  'volume',
  'media',
  'gesture',
  'sys',
  'delay',
];

const APP_OPTIONS = [
  'finder', 'safari', 'chrome', 'arc', 'firefox', 'terminal',
  'vscode', 'spotify', 'music', 'notes', 'messages', 'mail',
  'calendar', 'settings', 'activity monitor',
];

export function initDeck({ getToken, send, showToast, haptic }) {
  const $ = (id) => document.getElementById(id);
  const deckActiveApp = $('deckActiveApp');
  const deckAutoBtn = $('deckAutoBtn');
  const deckEditBtn = $('deckEditBtn');
  const deckRunBar = $('deckRunBar');
  const deckRunText = $('deckRunText');
  const deckStopBtn = $('deckStopBtn');
  const deckChips = $('deckChips');
  const deckGrid = $('deckGrid');
  const deckEditorPanel = $('deckEditorPanel');

  const deckNameInput = $('deckNameInput');
  const deckMatchInput = $('deckMatchInput');
  const deckMoveLeftBtn = $('deckMoveLeftBtn');
  const deckMoveRightBtn = $('deckMoveRightBtn');
  const deckAddDeckBtn = $('deckAddDeckBtn');
  const deckDelDeckBtn = $('deckDelDeckBtn');
  const deckAddMacroBtn = $('deckAddMacroBtn');
  const deckSaveAllBtn = $('deckSaveAllBtn');
  const deckExportBtn = $('deckExportBtn');
  const deckImportBtn = $('deckImportBtn');
  const deckImportFile = $('deckImportFile');
  const deckResetBtn = $('deckResetBtn');

  const macroEditorCard = $('macroEditorCard');
  const macroIconInput = $('macroIconInput');
  const macroLabelInput = $('macroLabelInput');
  const macroColorInput = $('macroColorInput');
  const macroConfirmInput = $('macroConfirmInput');
  const macroMoveUpBtn = $('macroMoveUpBtn');
  const macroMoveDownBtn = $('macroMoveDownBtn');
  const macroDelBtn = $('macroDelBtn');
  const stepAddBtn = $('stepAddBtn');
  const stepList = $('stepList');
  const macroApplyBtn = $('macroApplyBtn');
  const macroCloseBtn = $('macroCloseBtn');

  let state = { autoSwitch: true, decks: [] };
  let activeDeckId = null;
  let editMode = false;
  let editingMacroId = null;
  let editingSteps = [];
  let runningMacroId = null;
  let manualOverrideUntil = 0;
  let armedMacroId = null;
  let armedTimer = null;

  function uid(prefix) {
    return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function currentDeck() {
    return state.decks.find((d) => d.id === activeDeckId) || state.decks[0] || null;
  }

  function matchDeckForApp(name, bundleId) {
    const n = String(name || '').toLowerCase();
    const b = String(bundleId || '').toLowerCase();
    for (const d of state.decks) {
      if (!Array.isArray(d.match) || d.match.length === 0) continue;
      for (const pat of d.match) {
        const p = pat.toLowerCase();
        if ((b && b.includes(p)) || (n && n.includes(p))) return d;
      }
    }
    return state.decks[0] || null;
  }

  function renderChips() {
    deckChips.innerHTML = '';
    for (const d of state.decks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `deck-chip${d.id === activeDeckId ? ' active' : ''}`;
      btn.textContent = d.name;
      btn.addEventListener('click', () => {
        activeDeckId = d.id;
        editingMacroId = null;
        macroEditorCard.classList.add('hidden');
        manualOverrideUntil = Date.now() + 20_000;
        render();
        haptic(6);
      });
      deckChips.appendChild(btn);
    }
  }

  function renderGrid() {
    deckGrid.innerHTML = '';
    const deck = currentDeck();
    if (!deck) return;

    for (const m of deck.macros) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isArmed = armedMacroId === m.id;
      const isRunning = runningMacroId === m.id;
      btn.className = `macro-tile${isRunning ? ' running' : ''}${isArmed ? ' armed' : ''}${editMode ? ' editing' : ''}`;
      btn.style.setProperty('--tile-accent', m.color || '#6366f1');

      if (m.steps.length > 1) {
        const badge = document.createElement('span');
        badge.className = 'macro-badge';
        badge.textContent = `${m.steps.length}×`;
        btn.appendChild(badge);
      }

      const icon = document.createElement('span');
      icon.className = 'macro-icon';
      icon.textContent = m.icon || '⚡';
      btn.appendChild(icon);

      const label = document.createElement('span');
      label.className = 'macro-label';
      label.textContent = isArmed ? 'Tap to confirm' : m.label;
      btn.appendChild(label);

      btn.addEventListener('click', () => {
        if (editMode) {
          openMacroEditor(m);
          return;
        }
        if (m.confirm) {
          if (armedMacroId !== m.id) {
            armedMacroId = m.id;
            clearTimeout(armedTimer);
            renderGrid();
            haptic(12);
            armedTimer = setTimeout(() => {
              armedMacroId = null;
              renderGrid();
            }, 3000);
            return;
          }
          clearTimeout(armedTimer);
          armedMacroId = null;
          renderGrid();
        }
        send({ op: 'runMacro', id: m.id });
        haptic(12);
      });
      deckGrid.appendChild(btn);
    }
  }

  function renderDeckEditorFields() {
    const deck = currentDeck();
    if (!deck) return;
    deckNameInput.value = deck.name;
    deckMatchInput.value = (deck.match || []).join(', ');
  }

  function renderSteps() {
    stepList.innerHTML = '';
    editingSteps.forEach((step, idx) => {
      const row = document.createElement('div');
      row.className = 'step-row';

      const head = document.createElement('div');
      head.className = 'step-row-head';

      const typeSel = document.createElement('select');
      typeSel.className = 'mini-select';
      typeSel.style.maxWidth = '130px';
      for (const t of STEP_TYPES) {
        const opt = document.createElement('option');
        opt.value = t;
        opt.textContent = t;
        if (t === step.type) opt.selected = true;
        typeSel.appendChild(opt);
      }
      typeSel.addEventListener('change', () => {
        const t = typeSel.value;
        if (t === 'key') editingSteps[idx] = { type: 'key', key: 'c', mods: ['cmd'] };
        else if (t === 'type') editingSteps[idx] = { type: 'type', text: 'hello' };
        else if (t === 'paste') editingSteps[idx] = { type: 'paste', text: 'hello', submitEnter: false };
        else if (t === 'open') editingSteps[idx] = { type: 'open', app: 'safari' };
        else if (t === 'url') editingSteps[idx] = { type: 'url', url: 'https://example.com' };
        else if (t === 'volume') editingSteps[idx] = { type: 'volume', delta: 6 };
        else if (t === 'media') editingSteps[idx] = { type: 'media', action: 'playpause' };
        else if (t === 'gesture') editingSteps[idx] = { type: 'gesture', name: 'mission' };
        else if (t === 'sys') editingSteps[idx] = { type: 'sys', action: 'lock' };
        else if (t === 'delay') editingSteps[idx] = { type: 'delay', ms: 300 };
        renderSteps();
      });

      const ctrls = document.createElement('div');
      ctrls.className = 'step-row-controls';
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'chip-btn';
      upBtn.textContent = '↑';
      upBtn.disabled = idx === 0;
      upBtn.addEventListener('click', () => {
        if (idx === 0) return;
        [editingSteps[idx - 1], editingSteps[idx]] = [editingSteps[idx], editingSteps[idx - 1]];
        renderSteps();
      });
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'chip-btn danger-chip';
      rmBtn.textContent = '✕';
      rmBtn.addEventListener('click', () => {
        editingSteps.splice(idx, 1);
        renderSteps();
      });
      ctrls.append(upBtn, rmBtn);
      head.append(typeSel, ctrls);
      row.appendChild(head);

      const body = document.createElement('div');
      body.className = 'editor-fields';

      if (step.type === 'key') {
        const k = document.createElement('input');
        k.className = 'editor-input';
        k.placeholder = 'Key (e.g. c, tab, space, /)';
        k.value = step.key || '';
        k.addEventListener('input', () => { step.key = k.value.trim(); });
        const m = document.createElement('input');
        m.className = 'editor-input';
        m.placeholder = 'Mods comma-separated (cmd, shift, ctrl, opt)';
        m.value = (step.mods || []).join(', ');
        m.addEventListener('input', () => {
          step.mods = m.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        });
        body.append(k, m);
      } else if (step.type === 'type' || step.type === 'paste') {
        const inp = document.createElement('input');
        inp.className = 'editor-input';
        inp.placeholder = 'Text';
        inp.value = step.text || '';
        inp.addEventListener('input', () => { step.text = inp.value; });
        body.append(inp);
        if (step.type === 'paste') {
          const chkWrap = document.createElement('label');
          chkWrap.className = 'editor-check';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = Boolean(step.submitEnter);
          chk.addEventListener('change', () => { step.submitEnter = chk.checked; });
          chkWrap.append(chk, document.createTextNode('Press Enter after paste'));
          body.append(chkWrap);
        }
      } else if (step.type === 'open') {
        const sel = document.createElement('select');
        sel.className = 'mini-select';
        for (const a of APP_OPTIONS) {
          const o = document.createElement('option');
          o.value = a;
          o.textContent = a;
          if (a === step.app) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('change', () => { step.app = sel.value; });
        body.append(sel);
      } else if (step.type === 'url') {
        const inp = document.createElement('input');
        inp.className = 'editor-input';
        inp.placeholder = 'https://...';
        inp.value = step.url || '';
        inp.addEventListener('input', () => { step.url = inp.value.trim(); });
        body.append(inp);
      } else if (step.type === 'volume') {
        const chkWrap = document.createElement('label');
        chkWrap.className = 'editor-check';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = Boolean(step.mute);
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.className = 'editor-input';
        inp.min = '-25';
        inp.max = '25';
        inp.value = String(step.delta ?? 6);
        inp.disabled = Boolean(step.mute);
        chk.addEventListener('change', () => {
          if (chk.checked) {
            step.mute = true;
            delete step.delta;
            inp.disabled = true;
          } else {
            delete step.mute;
            step.delta = Number(inp.value) || 6;
            inp.disabled = false;
          }
        });
        inp.addEventListener('input', () => { step.delta = Number(inp.value) || 6; });
        chkWrap.append(chk, document.createTextNode('Mute toggle'));
        body.append(chkWrap, inp);
      } else if (step.type === 'media') {
        const sel = document.createElement('select');
        sel.className = 'mini-select';
        for (const a of ['playpause', 'next', 'prev']) {
          const o = document.createElement('option');
          o.value = a;
          o.textContent = a;
          if (a === step.action) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('change', () => { step.action = sel.value; });
        body.append(sel);
      } else if (step.type === 'gesture') {
        const sel = document.createElement('select');
        sel.className = 'mini-select';
        for (const g of ['mission', 'expose', 'spaceLeft', 'spaceRight']) {
          const o = document.createElement('option');
          o.value = g;
          o.textContent = g;
          if (g === step.name) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('change', () => { step.name = sel.value; });
        body.append(sel);
      } else if (step.type === 'sys') {
        const sel = document.createElement('select');
        sel.className = 'mini-select';
        for (const s of ['lock', 'sleep']) {
          const o = document.createElement('option');
          o.value = s;
          o.textContent = s;
          if (s === step.action) o.selected = true;
          sel.appendChild(o);
        }
        sel.addEventListener('change', () => { step.action = sel.value; });
        body.append(sel);
      } else if (step.type === 'delay') {
        const inp = document.createElement('input');
        inp.type = 'number';
        inp.className = 'editor-input';
        inp.min = '50';
        inp.max = '5000';
        inp.value = String(step.ms || 300);
        inp.addEventListener('input', () => { step.ms = Math.round(Number(inp.value) || 300); });
        body.append(inp);
      }

      row.appendChild(body);
      stepList.appendChild(row);
    });
  }

  function openMacroEditor(m) {
    editingMacroId = m.id;
    macroIconInput.value = m.icon || '';
    macroLabelInput.value = m.label || '';
    macroColorInput.value = m.color || '#6366f1';
    macroConfirmInput.checked = Boolean(m.confirm);
    editingSteps = JSON.parse(JSON.stringify(m.steps || []));
    renderSteps();
    macroEditorCard.classList.remove('hidden');
  }

  function render() {
    deckAutoBtn.classList.toggle('active', Boolean(state.autoSwitch));
    deckAutoBtn.setAttribute('aria-pressed', String(Boolean(state.autoSwitch)));
    deckEditBtn.classList.toggle('active', editMode);
    deckEditBtn.setAttribute('aria-pressed', String(editMode));
    deckEditorPanel.classList.toggle('hidden', !editMode);
    renderChips();
    renderGrid();
    if (editMode) renderDeckEditorFields();
  }

  async function load() {
    const token = getToken();
    if (!token) return;
    try {
      const res = await fetch('/api/macros', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      state = { autoSwitch: Boolean(data.autoSwitch), decks: data.decks || [] };
      if (!state.decks.some((d) => d.id === activeDeckId)) {
        activeDeckId = state.decks[0]?.id || null;
      }
      render();
    } catch {
      // Ignore transient failure.
    }
  }

  async function persist(nextState = state) {
    const token = getToken();
    if (!token) return false;
    try {
      const res = await fetch('/api/macros', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-remote-token': token,
        },
        body: JSON.stringify(nextState),
      });
      const json = await res.json();
      if (!res.ok) {
        showToast(json.error || 'Save failed');
        return false;
      }
      state = { autoSwitch: Boolean(json.autoSwitch), decks: json.decks };
      if (!state.decks.some((d) => d.id === activeDeckId)) {
        activeDeckId = state.decks[0]?.id || null;
      }
      render();
      showToast('Decks saved');
      return true;
    } catch {
      showToast('Save failed');
      return false;
    }
  }

  deckAutoBtn.addEventListener('click', () => {
    state.autoSwitch = !state.autoSwitch;
    render();
    persist();
  });

  deckEditBtn.addEventListener('click', () => {
    editMode = !editMode;
    if (!editMode) {
      editingMacroId = null;
      macroEditorCard.classList.add('hidden');
    }
    render();
  });

  deckStopBtn.addEventListener('click', () => {
    send({ op: 'cancelMacro' });
    haptic(10);
  });

  deckNameInput.addEventListener('input', () => {
    const d = currentDeck();
    if (d) d.name = deckNameInput.value;
    renderChips();
  });

  deckMatchInput.addEventListener('input', () => {
    const d = currentDeck();
    if (d) {
      d.match = deckMatchInput.value.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    }
  });

  deckMoveLeftBtn.addEventListener('click', () => {
    const idx = state.decks.findIndex((d) => d.id === activeDeckId);
    if (idx > 0) {
      [state.decks[idx - 1], state.decks[idx]] = [state.decks[idx], state.decks[idx - 1]];
      render();
    }
  });

  deckMoveRightBtn.addEventListener('click', () => {
    const idx = state.decks.findIndex((d) => d.id === activeDeckId);
    if (idx >= 0 && idx < state.decks.length - 1) {
      [state.decks[idx], state.decks[idx + 1]] = [state.decks[idx + 1], state.decks[idx]];
      render();
    }
  });

  deckAddDeckBtn.addEventListener('click', () => {
    const newDeck = { id: uid('deck'), name: 'New Deck', match: [], macros: [] };
    state.decks.push(newDeck);
    activeDeckId = newDeck.id;
    render();
  });

  deckDelDeckBtn.addEventListener('click', () => {
    if (state.decks.length <= 1) {
      showToast('Keep at least one deck');
      return;
    }
    state.decks = state.decks.filter((d) => d.id !== activeDeckId);
    activeDeckId = state.decks[0]?.id || null;
    editingMacroId = null;
    macroEditorCard.classList.add('hidden');
    render();
  });

  deckAddMacroBtn.addEventListener('click', () => {
    const deck = currentDeck();
    if (!deck) return;
    const m = {
      id: uid('mac'),
      label: 'New Action',
      icon: '⚡',
      color: '#6366f1',
      confirm: false,
      steps: [{ type: 'key', key: 'space', mods: ['cmd'] }],
    };
    deck.macros.push(m);
    renderGrid();
    openMacroEditor(m);
  });

  deckSaveAllBtn.addEventListener('click', () => persist());

  stepAddBtn.addEventListener('click', () => {
    if (editingSteps.length >= 20) {
      showToast('Max 20 steps per macro');
      return;
    }
    editingSteps.push({ type: 'delay', ms: 250 });
    renderSteps();
  });

  macroApplyBtn.addEventListener('click', async () => {
    const deck = currentDeck();
    if (!deck) return;
    const m = deck.macros.find((x) => x.id === editingMacroId);
    if (!m) return;
    m.icon = macroIconInput.value.trim().slice(0, 8);
    m.label = macroLabelInput.value.trim() || 'Action';
    m.color = macroColorInput.value || '#6366f1';
    m.confirm = macroConfirmInput.checked;
    m.steps = JSON.parse(JSON.stringify(editingSteps));
    await persist();
    macroEditorCard.classList.add('hidden');
  });

  macroCloseBtn.addEventListener('click', () => {
    macroEditorCard.classList.add('hidden');
  });

  macroMoveUpBtn.addEventListener('click', () => {
    const deck = currentDeck();
    if (!deck) return;
    const idx = deck.macros.findIndex((x) => x.id === editingMacroId);
    if (idx > 0) {
      [deck.macros[idx - 1], deck.macros[idx]] = [deck.macros[idx], deck.macros[idx - 1]];
      renderGrid();
    }
  });

  macroMoveDownBtn.addEventListener('click', () => {
    const deck = currentDeck();
    if (!deck) return;
    const idx = deck.macros.findIndex((x) => x.id === editingMacroId);
    if (idx >= 0 && idx < deck.macros.length - 1) {
      [deck.macros[idx], deck.macros[idx + 1]] = [deck.macros[idx + 1], deck.macros[idx]];
      renderGrid();
    }
  });

  macroDelBtn.addEventListener('click', async () => {
    const deck = currentDeck();
    if (!deck) return;
    deck.macros = deck.macros.filter((x) => x.id !== editingMacroId);
    editingMacroId = null;
    macroEditorCard.classList.add('hidden');
    await persist();
  });

  deckExportBtn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'macremote-macros.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  deckImportBtn.addEventListener('click', () => deckImportFile.click());
  deckImportFile.addEventListener('change', async () => {
    const file = deckImportFile.files?.[0];
    deckImportFile.value = '';
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      await persist(parsed);
    } catch {
      showToast('Invalid JSON file');
    }
  });

  deckResetBtn.addEventListener('click', async () => {
    const token = getToken();
    if (!token) return;
    try {
      const res = await fetch('/api/macros/reset', {
        method: 'POST',
        headers: { 'x-remote-token': token },
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      state = { autoSwitch: Boolean(data.autoSwitch), decks: data.decks };
      activeDeckId = state.decks[0]?.id || null;
      editingMacroId = null;
      macroEditorCard.classList.add('hidden');
      render();
      showToast('Restored default decks');
    } catch {
      showToast('Reset failed');
    }
  });

  return {
    load,
    handleActiveApp(name, bundleId) {
      deckActiveApp.textContent = name || bundleId || 'Mac';
      if (state.autoSwitch && !editMode && Date.now() > manualOverrideUntil) {
        const matched = matchDeckForApp(name, bundleId);
        if (matched && matched.id !== activeDeckId) {
          activeDeckId = matched.id;
          render();
        }
      }
    },
    handleMacroStatus(msg) {
      if (msg.status === 'running') {
        runningMacroId = msg.id;
        if (msg.total > 1) {
          deckRunText.textContent = `Running step ${(msg.stepIndex ?? 0) + 1}/${msg.total}…`;
          deckRunBar.classList.remove('hidden');
        }
        renderGrid();
      } else {
        runningMacroId = null;
        deckRunBar.classList.add('hidden');
        renderGrid();
        if (msg.status === 'cancelled') showToast('Workflow cancelled');
        else if (msg.status === 'error') showToast(msg.error || 'Macro failed');
      }
    },
  };
}
