import { initDeck } from './deck.js';
import { initFiles } from './files.js';
import { initClipboardUI } from './clipboard-ui.js';
import { initSystemUI } from './system-ui.js';
import { H264Player, probeH264Support } from './h264-player.js';

(() => {
  const TOKEN_KEY = 'macremote_token';
  const PREFS_KEY = 'macremote_prefs';

  // Read token from URL on first open, persist, and strip from URL bar.
  const urlParams = new URLSearchParams(window.location.search);
  const urlToken = urlParams.get('token');
  if (urlToken) {
    localStorage.setItem(TOKEN_KEY, urlToken.trim());
    urlParams.delete('token');
    const qs = urlParams.toString();
    const cleanUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    window.history.replaceState(null, '', cleanUrl);
  }

  let token = localStorage.getItem(TOKEN_KEY) || '';

  // Load persisted trackpad preferences.
  const defaultPrefs = {
    sensitivity: 1.5,
    acceleration: true,
    naturalScroll: true,
  };
  let prefs = { ...defaultPrefs };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    prefs = { ...defaultPrefs, ...saved };
  } catch {
    prefs = { ...defaultPrefs };
  }
  function savePrefs() {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  }

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const statusDot = $('statusDot');
  const statusText = $('statusText');
  const latencyBadge = $('latencyBadge');
  const wakeLockBtn = $('wakeLockBtn');
  const accessBanner = $('accessBanner');
  const accessDismiss = $('accessDismiss');
  const trackpad = $('trackpad');
  const btnDragLock = $('btnDragLock');
  const tokenOverlay = $('tokenOverlay');
  const tokenForm = $('tokenForm');
  const tokenInput = $('tokenInput');
  const tokenError = $('tokenError');
  const toastEl = $('toast');

  // Toast helper
  let toastTimer = null;
  function showToast(msg, ms = 1800) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  function haptic(ms = 10) {
    if (typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(ms);
      } catch {
        // Ignore blocked vibrate calls.
      }
    }
  }

  // Prevent iOS Safari gesture pinch-zoom outside the Screen canvas.
  document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
  document.addEventListener('gesturechange', (e) => e.preventDefault(), { passive: false });

  // Keep layout synced with visualViewport so iOS/Android soft keyboards never cover UI.
  function syncViewportHeight() {
    const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    document.documentElement.style.setProperty('--vv-height', `${Math.round(h)}px`);
  }
  syncViewportHeight();
  window.visualViewport?.addEventListener('resize', syncViewportHeight);
  window.addEventListener('resize', syncViewportHeight);

  // Tab navigation
  let activeTab = 'pad';
  const tabBtns = document.querySelectorAll('.tab-btn');
  const views = {
    pad: $('view-pad'),
    screen: $('view-screen'),
    deck: $('view-deck'),
    files: $('view-files'),
    keys: $('view-keys'),
  };
  let onScreenTabActive = () => {};
  let onScreenTabInactive = () => {};
  let filesCtrl = null;
  let clipCtrl = null;
  let sysCtrl = null;

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      const prev = activeTab;
      activeTab = target;
      tabBtns.forEach((b) => b.classList.toggle('active', b === btn));
      Object.entries(views).forEach(([k, el]) => {
        el.classList.toggle('active', k === target);
      });
      if (target === 'screen' && prev !== 'screen') onScreenTabActive();
      else if (prev === 'screen' && target !== 'screen') onScreenTabInactive();
      if (target === 'files') filesCtrl?.open();
      if (target === 'keys') clipCtrl?.load();
      haptic(8);
    });
  });

  // Trackpad settings drawer
  const padSettingsToggle = $('padSettingsToggle');
  const padSettings = $('padSettings');
  const sensSlider = $('sensSlider');
  const sensVal = $('sensVal');
  const accelToggle = $('accelToggle');
  const naturalScrollToggle = $('naturalScrollToggle');

  sensSlider.value = String(prefs.sensitivity);
  sensVal.textContent = `${Number(prefs.sensitivity).toFixed(1)}x`;
  accelToggle.checked = Boolean(prefs.acceleration);
  naturalScrollToggle.checked = Boolean(prefs.naturalScroll);

  padSettingsToggle.addEventListener('click', () => {
    const hidden = padSettings.classList.toggle('hidden');
    padSettingsToggle.classList.toggle('active', !hidden);
    padSettingsToggle.setAttribute('aria-expanded', String(!hidden));
  });
  sensSlider.addEventListener('input', () => {
    prefs.sensitivity = Number(sensSlider.value);
    sensVal.textContent = `${prefs.sensitivity.toFixed(1)}x`;
    savePrefs();
  });
  accelToggle.addEventListener('change', () => {
    prefs.acceleration = accelToggle.checked;
    savePrefs();
  });
  naturalScrollToggle.addEventListener('change', () => {
    prefs.naturalScroll = naturalScrollToggle.checked;
    savePrefs();
  });

  // Wake Lock API
  let wakeLock = null;
  let wakeDesired = false;

  async function applyWakeLock() {
    if (!('wakeLock' in navigator)) {
      wakeLockBtn.style.opacity = '0.4';
      return false;
    }
    try {
      if (wakeDesired) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLockBtn.classList.remove('active');
        });
        wakeLockBtn.classList.add('active');
      } else if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
        wakeLockBtn.classList.remove('active');
      }
      return true;
    } catch {
      wakeLockBtn.classList.remove('active');
      return false;
    }
  }

  wakeLockBtn.addEventListener('click', async () => {
    if (!('wakeLock' in navigator)) {
      showToast('Wake Lock not supported in this browser');
      return;
    }
    wakeDesired = !wakeDesired;
    const ok = await applyWakeLock();
    if (wakeDesired && ok) showToast('Screen awake enabled');
    else if (!wakeDesired) showToast('Screen awake disabled');
    else showToast('Could not acquire Wake Lock');
    haptic(8);
  });

  // Connection & Heartbeat State
  let ws = null;
  let reconnectTimer = null;
  let reconnectDelay = 500;
  let heartbeatTimer = null;
  let lastPingSentAt = 0;
  let awaitingPong = false;
  let dragLocked = false;
  let accessDismissed = false;
  let macSleeping = false;
  let authRejected = false;
  let deckCtrl = null;

  function setStatus(state, label) {
    statusDot.className = `status-dot ${state}`;
    statusText.textContent = label;
  }

  function resetDragVisual() {
    dragLocked = false;
    btnDragLock.classList.remove('drag-active');
    btnDragLock.setAttribute('aria-pressed', 'false');
    trackpad.classList.remove('dragging');
  }

  function send(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function showTokenOverlay(message = '') {
    tokenOverlay.classList.remove('hidden');
    if (message) {
      tokenError.textContent = message;
      tokenError.classList.remove('hidden');
    } else {
      tokenError.classList.add('hidden');
    }
    tokenInput.value = token;
    setStatus('disconnected', 'Pair Required');
    latencyBadge.textContent = '-- ms';
  }

  function hideTokenOverlay() {
    tokenOverlay.classList.add('hidden');
    tokenError.classList.add('hidden');
  }

  tokenForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const entered = tokenInput.value.trim();
    if (!entered) return;
    token = entered;
    localStorage.setItem(TOKEN_KEY, token);
    authRejected = false;
    reconnectDelay = 500;
    hideTokenOverlay();
    connectNow();
  });

  accessDismiss.addEventListener('click', () => {
    accessDismissed = true;
    accessBanner.classList.add('hidden');
  });

  async function checkHealth() {
    if (!token) return null;
    try {
      const res = await fetch('/api/health', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (res.status === 401) {
        authRejected = true;
        showTokenOverlay('Token rejected. Check your Mac Terminal and re-enter it.');
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      if (!accessDismissed) {
        accessBanner.classList.toggle('hidden', data.accessibility !== false);
      }
      return data;
    } catch {
      return null;
    }
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    awaitingPong = false;
  }

  function startHeartbeat() {
    stopHeartbeat();
    const ping = () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (awaitingPong) {
        // Stale connection detected; force reconnect.
        ws.close();
        return;
      }
      awaitingPong = true;
      lastPingSentAt = performance.now();
      send({ op: 'ping' });
    };
    ping();
    heartbeatTimer = setInterval(ping, 8000);
  }

  function scheduleReconnect() {
    if (authRejected || !token) return;
    clearTimeout(reconnectTimer);
    setStatus(macSleeping ? 'sleep' : 'reconnecting', macSleeping ? 'Mac Sleep' : 'Reconnecting');
    reconnectTimer = setTimeout(() => {
      connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.8, 10000);
  }

  function connectNow() {
    clearTimeout(reconnectTimer);
    reconnectDelay = 500;
    connect();
  }

  function connect() {
    if (!token) {
      showTokenOverlay();
      return;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
    setStatus('reconnecting', 'Connecting');

    try {
      ws = new WebSocket(wsUrl);
    } catch {
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      macSleeping = false;
      authRejected = false;
      reconnectDelay = 500;
      hideTokenOverlay();
      setStatus('connected', 'Connected');
      sysCtrl?.setVisible(true);
      startHeartbeat();
      send({ op: 'status' });
      checkHealth();
      deckCtrl?.load();
    });

    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.op === 'pong') {
          awaitingPong = false;
          const rtt = Math.max(1, Math.round(performance.now() - lastPingSentAt));
          latencyBadge.textContent = `${rtt} ms`;
        } else if (msg.op === 'status') {
          if (!accessDismissed) {
            accessBanner.classList.toggle('hidden', msg.accessibility !== false);
          }
        } else if (msg.type === 'activeApp') {
          deckCtrl?.handleActiveApp(msg.name, msg.bundleId);
        } else if (msg.type === 'macroStatus') {
          deckCtrl?.handleMacroStatus(msg);
        } else if (msg.type === 'clipboardChanged') {
          clipCtrl?.handleClipboardChanged(msg.item);
        } else if (msg.type === 'systemHealth') {
          sysCtrl?.handleHealth(msg.data);
        } else if (msg.op === 'error' && msg.error) {
          showToast(msg.error);
        }
      } catch {
        // Ignore malformed server frame.
      }
    });

    ws.addEventListener('close', async (event) => {
      stopHeartbeat();
      resetDragVisual();
      sysCtrl?.setVisible(false);
      latencyBadge.textContent = '-- ms';
      ws = null;

      if (event.code === 4001) {
        authRejected = true;
        showTokenOverlay('Token rejected (4001). Enter the current pairing token.');
        return;
      }

      // Probe /api/health to differentiate HTTP 401 rejection from network drops.
      const health = await checkHealth();
      if (authRejected) return;
      if (!health && !macSleeping) {
        setStatus('disconnected', 'Disconnected');
      }
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnect / auth probe.
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (wakeDesired) applyWakeLock();
      if (!authRejected && token && (!ws || ws.readyState !== WebSocket.OPEN)) {
        connectNow();
      }
      if (activeTab === 'screen') onScreenTabActive();
    } else {
      // Cancel pending pointer rAF and release any held drag when app moves to background.
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      moveAccumX = 0;
      moveAccumY = 0;
      scrollAccumX = 0;
      scrollAccumY = 0;
      if (dragLocked) {
        send({ op: 'releaseAll' });
        resetDragVisual();
      }
      if (activeTab === 'screen') onScreenTabInactive();
    }
  });

  window.addEventListener('online', () => {
    if (!authRejected && token) connectNow();
  });

  // -------------------------------------------------------------------------
  // Trackpad Gesture Engine (rAF batched)
  // -------------------------------------------------------------------------
  let moveAccumX = 0;
  let moveAccumY = 0;
  let scrollAccumX = 0;
  let scrollAccumY = 0;
  let rafId = null;

  function flushPointer() {
    rafId = null;
    if (moveAccumX !== 0 || moveAccumY !== 0) {
      const dx = moveAccumX;
      const dy = moveAccumY;
      moveAccumX = 0;
      moveAccumY = 0;
      send({ op: 'move', dx: Number(dx.toFixed(2)), dy: Number(dy.toFixed(2)) });
    }
    if (scrollAccumX !== 0 || scrollAccumY !== 0) {
      const sx = scrollAccumX;
      const sy = scrollAccumY;
      scrollAccumX = 0;
      scrollAccumY = 0;
      send({ op: 'scroll', dx: Math.round(sx), dy: Math.round(sy) });
    }
  }

  function scheduleFlush() {
    if (rafId === null) {
      rafId = requestAnimationFrame(flushPointer);
    }
  }

  function spawnRipple(clientX, clientY) {
    const rect = trackpad.getBoundingClientRect();
    const r = document.createElement('span');
    r.className = 'ripple';
    r.style.left = `${clientX - rect.left}px`;
    r.style.top = `${clientY - rect.top}px`;
    trackpad.appendChild(r);
    setTimeout(() => r.remove(), 450);
  }

  function applyPointerCurve(dx, dy) {
    const sens = prefs.sensitivity;
    if (!prefs.acceleration) {
      return [dx * sens, dy * sens];
    }
    const speed = Math.hypot(dx, dy);
    const boost = 1 + Math.min(speed / 18, 1.35);
    return [dx * sens * boost, dy * sens * boost];
  }

  const activeTouches = new Map();
  let gestureState = {
    maxFingers: 0,
    startTime: 0,
    totalMove: 0,
    lastCentroidX: 0,
    lastCentroidY: 0,
    swipeStartX: 0,
    swipeStartY: 0,
    swipeFired: false,
  };
  let lastTapTime = 0;

  function computeCentroid(touches) {
    let sx = 0;
    let sy = 0;
    for (const t of touches) {
      sx += t.x;
      sy += t.y;
    }
    const n = touches.length || 1;
    return { x: sx / n, y: sy / n };
  }

  trackpad.addEventListener('touchstart', (e) => {
    e.preventDefault();
    const now = performance.now();
    for (const t of e.changedTouches) {
      activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
    const count = activeTouches.size;
    const c = computeCentroid([...activeTouches.values()]);

    if (count === e.changedTouches.length) {
      gestureState = {
        maxFingers: count,
        startTime: now,
        totalMove: 0,
        lastCentroidX: c.x,
        lastCentroidY: c.y,
        swipeStartX: c.x,
        swipeStartY: c.y,
        swipeFired: false,
      };
    } else {
      gestureState.maxFingers = Math.max(gestureState.maxFingers, count);
      gestureState.lastCentroidX = c.x;
      gestureState.lastCentroidY = c.y;
      gestureState.swipeStartX = c.x;
      gestureState.swipeStartY = c.y;
      gestureState.swipeFired = false;
    }
  }, { passive: false });

  trackpad.addEventListener('touchmove', (e) => {
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (activeTouches.has(t.identifier)) {
        activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
    }
    const count = activeTouches.size;
    const c = computeCentroid([...activeTouches.values()]);
    const dx = c.x - gestureState.lastCentroidX;
    const dy = c.y - gestureState.lastCentroidY;
    gestureState.lastCentroidX = c.x;
    gestureState.lastCentroidY = c.y;
    gestureState.totalMove += Math.hypot(dx, dy);

    if (count === 1) {
      const [mx, my] = applyPointerCurve(dx, dy);
      moveAccumX += mx;
      moveAccumY += my;
      scheduleFlush();
    } else if (count === 2) {
      const dir = prefs.naturalScroll ? 1 : -1;
      scrollAccumX += dx * 2.1 * dir;
      scrollAccumY += dy * 2.1 * dir;
      scheduleFlush();
    } else if (count >= 3 && !gestureState.swipeFired) {
      const sdx = c.x - gestureState.swipeStartX;
      const sdy = c.y - gestureState.swipeStartY;
      const threshold = 48;
      if (Math.abs(sdx) > threshold || Math.abs(sdy) > threshold) {
        gestureState.swipeFired = true;
        if (Math.abs(sdy) >= Math.abs(sdx)) {
          send({ op: 'gesture', action: sdy < 0 ? 'mission' : 'expose' });
        } else {
          send({ op: 'gesture', action: sdx < 0 ? 'spaceRight' : 'spaceLeft' });
        }
        haptic(14);
      }
    }
  }, { passive: false });

  function handleTouchEnd(e) {
    e.preventDefault();
    let lastClientX = gestureState.lastCentroidX;
    let lastClientY = gestureState.lastCentroidY;
    for (const t of e.changedTouches) {
      lastClientX = t.clientX;
      lastClientY = t.clientY;
      activeTouches.delete(t.identifier);
    }

    if (activeTouches.size === 0) {
      const duration = performance.now() - gestureState.startTime;
      const isTap = duration < 240 && gestureState.totalMove < 12;

      if (isTap && gestureState.maxFingers === 1) {
        const now = performance.now();
        if (now - lastTapTime < 280) {
          send({ op: 'click', button: 'left', double: true });
          lastTapTime = 0;
        } else {
          send({ op: 'click', button: 'left' });
          lastTapTime = now;
        }
        spawnRipple(lastClientX, lastClientY);
        haptic(8);
      } else if (isTap && gestureState.maxFingers === 2) {
        send({ op: 'click', button: 'right' });
        spawnRipple(lastClientX, lastClientY);
        haptic(12);
      }

      gestureState.maxFingers = 0;
      gestureState.swipeFired = false;
    }
  }

  trackpad.addEventListener('touchend', handleTouchEnd, { passive: false });
  trackpad.addEventListener('touchcancel', handleTouchEnd, { passive: false });

  // Desktop mouse fallback for quick local testing.
  let mouseDownOnPad = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  trackpad.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    mouseDownOnPad = true;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
  });
  window.addEventListener('pointermove', (e) => {
    if (!mouseDownOnPad || e.pointerType !== 'mouse') return;
    const dx = e.clientX - lastMouseX;
    const dy = e.clientY - lastMouseY;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    const [mx, my] = applyPointerCurve(dx, dy);
    moveAccumX += mx;
    moveAccumY += my;
    scheduleFlush();
  });
  window.addEventListener('pointerup', () => {
    mouseDownOnPad = false;
  });

  // Mouse strip buttons
  $('btnLeftClick').addEventListener('click', () => {
    send({ op: 'click', button: 'left' });
    haptic(8);
  });
  $('btnRightClick').addEventListener('click', () => {
    send({ op: 'click', button: 'right' });
    haptic(10);
  });
  $('btnDoubleClick').addEventListener('click', () => {
    send({ op: 'click', button: 'left', double: true });
    haptic(12);
  });
  btnDragLock.addEventListener('click', () => {
    dragLocked = !dragLocked;
    btnDragLock.classList.toggle('drag-active', dragLocked);
    btnDragLock.setAttribute('aria-pressed', String(dragLocked));
    trackpad.classList.toggle('dragging', dragLocked);
    send({ op: dragLocked ? 'down' : 'up', button: 'left' });
    haptic(14);
  });

  // -------------------------------------------------------------------------
  // Keys, Typing, Clipboard & System Controls
  // -------------------------------------------------------------------------
  const typeBox = $('typeBox');
  const modAutoClear = $('modAutoClear');
  const activeMods = new Set();
  const modButtons = document.querySelectorAll('.mod-btn');

  function updateModButtons() {
    modButtons.forEach((btn) => {
      btn.classList.toggle('mod-active', activeMods.has(btn.dataset.mod));
    });
  }

  modButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const mod = btn.dataset.mod;
      if (activeMods.has(mod)) activeMods.delete(mod);
      else activeMods.add(mod);
      updateModButtons();
      haptic(8);
    });
  });

  $('btnTypeLive').addEventListener('click', () => {
    const text = typeBox.value;
    if (!text) return;
    if (send({ op: 'type', text })) {
      typeBox.value = '';
      showToast('Typed on Mac');
      haptic(10);
    } else {
      showToast('Not connected');
    }
  });

  async function pushClipboard(text, paste = false) {
    try {
      const res = await fetch('/api/clipboard', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-remote-token': token,
        },
        body: JSON.stringify({ text, paste }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      showToast(paste ? 'Sent & pasted ⌘V' : 'Copied to Mac clipboard');
      haptic(10);
      return true;
    } catch {
      showToast('Clipboard push failed');
      return false;
    }
  }

  $('btnSendPaste').addEventListener('click', async () => {
    const text = typeBox.value;
    if (!text) return;
    if (await pushClipboard(text, true)) {
      typeBox.value = '';
    }
  });

  $('btnClipPush').addEventListener('click', async () => {
    let text = typeBox.value;
    if (!text && navigator.clipboard?.readText) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        // Browser may deny clipboard read.
      }
    }
    if (!text) {
      showToast('Nothing to push (type text above first)');
      return;
    }
    await pushClipboard(text, false);
  });

  $('btnClipPull').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/clipboard', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      typeBox.value = data.text || '';
      if (navigator.clipboard?.writeText && data.text) {
        try {
          await navigator.clipboard.writeText(data.text);
        } catch {
          // Ignore write denial; text is in the box anyway.
        }
      }
      showToast(data.truncated ? 'Pulled (truncated)' : 'Pulled from Mac');
      haptic(10);
    } catch {
      showToast('Clipboard pull failed');
    }
  });

  document.querySelectorAll('.key-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      const mods = [...activeMods];
      send({ op: 'key', key, mods });
      if (modAutoClear.checked && activeMods.size > 0) {
        activeMods.clear();
        updateModButtons();
      }
      haptic(8);
    });
  });

  document.querySelectorAll('.shortcut-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      const mods = btn.dataset.mods ? btn.dataset.mods.split(',') : [];
      send({ op: 'key', key, mods });
      haptic(10);
    });
  });

  document.querySelectorAll('.gesture-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      send({ op: 'gesture', action: btn.dataset.gesture });
      haptic(12);
    });
  });

  document.querySelectorAll('.vol-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.mute === 'true') {
        send({ op: 'volume', mute: true });
      } else {
        send({ op: 'volume', delta: Number(btn.dataset.delta || 0) });
      }
      haptic(8);
    });
  });

  document.querySelectorAll('.media-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      send({ op: 'media', action: btn.dataset.action });
      haptic(10);
    });
  });

  document.querySelectorAll('.app-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const app = btn.dataset.app;
      send({ op: 'open', app });
      showToast(`Opening ${btn.textContent}`);
      haptic(10);
    });
  });

  // Two-tap confirmation guard for Sleep & Lock.
  function setupGuardedAction(btn, defaultLabel, armedLabel, onConfirm) {
    let armed = false;
    let timer = null;
    btn.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        btn.classList.add('armed');
        btn.textContent = armedLabel;
        haptic(12);
        timer = setTimeout(() => {
          armed = false;
          btn.classList.remove('armed');
          btn.textContent = defaultLabel;
        }, 3000);
      } else {
        clearTimeout(timer);
        armed = false;
        btn.classList.remove('armed');
        btn.textContent = defaultLabel;
        haptic(20);
        onConfirm();
      }
    });
  }

  setupGuardedAction($('btnSleep'), 'Sleep Display', 'Confirm Sleep?', () => {
    send({ op: 'sleep' });
    macSleeping = true;
    setStatus('sleep', 'Mac Sleep');
    showToast('Sleeping Mac display');
  });

  setupGuardedAction($('btnLock'), 'Lock Mac', 'Confirm Lock?', () => {
    send({ op: 'lock' });
    showToast('Mac locked');
  });

  // -------------------------------------------------------------------------
  // Phase 3: Interactive Screen Viewer
  // -------------------------------------------------------------------------
  const screenView = $('view-screen');
  const screenStage = $('screenStage');
  const screenZoomLayer = $('screenZoomLayer');
  const screenCanvas = $('screenCanvas');
  const screenCanvasCtx = screenCanvas.getContext('2d');
  const screenImg = $('screenImg');
  const screenTapDot = $('screenTapDot');
  const screenStatusChip = $('screenStatusChip');
  const screenPreset = $('screenPreset');
  const screenFps = $('screenFps');
  const screenStreamCodec = $('screenStreamCodec');
  const screenStreamRes = $('screenStreamRes');
  const screenStreamFps = $('screenStreamFps');
  const screenStreamQual = $('screenStreamQual');
  const screenNotice = $('screenNotice');
  const screenDisplay = $('screenDisplay');
  const screenSnapRefreshBtn = $('screenSnapRefreshBtn');
  const screenFullscreenBtn = $('screenFullscreenBtn');
  const screenPermOverlay = $('screenPermOverlay');
  const screenPermText = $('screenPermText');
  const screenRetryBtn = $('screenRetryBtn');

  const SCREEN_MODE_KEY = 'macremote_screen_transport';
  let screenMode = 'click';
  let screenTransport = localStorage.getItem(SCREEN_MODE_KEY) || 'snapshot'; // 'stream' | 'snap' | 'snapshot'
  if (!['stream', 'snap', 'snapshot'].includes(screenTransport)) screenTransport = 'snapshot';
  let screenDisplays = [];
  let selectedDisplayIndex = 1;
  let selectedDisplayId = undefined;
  let screenPollTimer = null;
  let snapDebounceTimer = null;
  let screenFetching = false;
  let screenAbort = null;
  let currentObjectUrl = null;
  let screenActive = false;
  let screenPermBlocked = false;
  let streamWs = null;
  let streamFrameCount = 0;
  let streamFpsWindowStart = 0;
  let streamStatsVisible = true;
  let lastStreamBytes = 0;
  let streamTotalBytes = 0;
  let activeStreamCodec = 'jpeg';
  let h264SessionDisabled = false;
  let h264Player = null;
  let noticeTimer = null;
  // Serialized canvas decode state (at most one decode in flight).
  let pendingStreamBuf = null;
  let streamDecoding = false;
  let canvasFallbackToImg = typeof createImageBitmap !== 'function' || !screenCanvasCtx;

  screenStatusChip.addEventListener('click', () => {
    streamStatsVisible = !streamStatsVisible;
    screenStatusChip.style.opacity = streamStatsVisible ? '1' : '0.35';
    if (!streamStatsVisible) screenStatusChip.textContent = 'Stats';
  });

  function activeScreenSurface() {
    if (!screenCanvas.classList.contains('hidden')) return screenCanvas;
    if (!screenImg.classList.contains('hidden')) return screenImg;
    return null;
  }

  function scheduleSnapOnTap() {
    if (!screenActive || screenTransport !== 'snap' || screenPermBlocked) return;
    clearTimeout(snapDebounceTimer);
    snapDebounceTimer = setTimeout(() => {
      if (screenActive && screenTransport === 'snap' && !screenFetching) {
        fetchScreenFrame({ singleShot: true });
      }
    }, 200);
  }

  function showScreenNotice(msg, ms = 5000) {
    screenNotice.textContent = msg;
    screenNotice.classList.remove('hidden');
    clearTimeout(noticeTimer);
    if (ms > 0) {
      noticeTimer = setTimeout(() => screenNotice.classList.add('hidden'), ms);
    }
  }

  function hideScreenNotice() {
    clearTimeout(noticeTimer);
    screenNotice.classList.add('hidden');
  }

  function updateTransportUI() {
    const isStream = screenTransport === 'stream';
    const isSnap = screenTransport === 'snap';
    document.querySelectorAll('.screen-transport-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.transport === screenTransport);
    });
    screenPreset.classList.toggle('hidden', isStream);
    screenFps.classList.toggle('hidden', isStream || isSnap);
    screenSnapRefreshBtn.classList.toggle('hidden', !isSnap);
    screenStreamCodec.classList.toggle('hidden', !isStream);
    screenStreamRes.classList.toggle('hidden', !isStream);
    screenStreamFps.classList.toggle('hidden', !isStream);
    screenStreamQual.classList.toggle('hidden', !isStream);
    if (!isStream) {
      screenCanvas.classList.add('hidden');
    }
  }

  function stopStreamSocket() {
    if (h264Player) {
      h264Player.close();
      h264Player = null;
    }
    if (!streamWs) return;
    const s = streamWs;
    streamWs = null;
    try {
      if (s.readyState === WebSocket.OPEN) {
        s.send(JSON.stringify({ op: 'stop' }));
      }
      s.close();
    } catch {
      // Ignore close errors.
    }
  }

  function sendStreamStart() {
    if (!streamWs || streamWs.readyState !== WebSocket.OPEN) return;
    const maxW = Number(screenStreamRes.value) || 1280;
    const bitrate = maxW >= 1920 ? 5000 : (maxW <= 960 ? 1800 : 3000);
    streamWs.send(JSON.stringify({
      op: 'start',
      codec: activeStreamCodec,
      displayId: selectedDisplayId,
      maxW,
      fps: Number(screenStreamFps.value) || (activeStreamCodec === 'h264' ? 30 : 15),
      quality: Number(screenStreamQual.value) || 0.62,
      bitrate,
    }));
  }

  async function resolveStreamCodec() {
    const pref = screenStreamCodec.value;
    if (pref === 'jpeg') return 'jpeg';
    if (h264SessionDisabled) return 'jpeg';
    const support = await probeH264Support();
    if (support.supported) return 'h264';
    if (pref === 'h264') {
      showScreenNotice('H.264 WebCodecs requires HTTPS (Tailscale) and browser support; using JPEG.');
    }
    return 'jpeg';
  }

  function fallbackToSnapshot(message, code) {
    stopStreamSocket();
    screenTransport = 'snapshot';
    updateTransportUI();
    if (code === 'SCREEN_PERMISSION') {
      screenPermBlocked = true;
      screenPermText.textContent = message;
      screenPermOverlay.classList.remove('hidden');
      screenStatusChip.textContent = 'Permission needed';
      return;
    }
    showScreenNotice(message || 'Switched to Snapshot Fallback mode.');
    if (screenActive && !screenPermBlocked && Number(screenFps.value) > 0) {
      fetchScreenFrame();
    }
  }

  function sendStreamAck(s) {
    if (s && s.readyState === WebSocket.OPEN) {
      try {
        s.send(JSON.stringify({ op: 'ack' }));
      } catch {
        // Ignore closed socket.
      }
    }
  }

  function renderImgBlobFallback(blob, onDone) {
    const nextUrl = URL.createObjectURL(blob);
    const prevUrl = currentObjectUrl;
    const finish = () => {
      if (prevUrl && prevUrl !== nextUrl) URL.revokeObjectURL(prevUrl);
      onDone();
    };
    screenImg.onload = finish;
    screenImg.onerror = finish;
    currentObjectUrl = nextUrl;
    screenCanvas.classList.add('hidden');
    screenImg.src = nextUrl;
    screenImg.classList.remove('hidden');
    screenPermOverlay.classList.add('hidden');
  }

  async function drainStreamDecode(s) {
    if (streamDecoding || !pendingStreamBuf || streamWs !== s) return;
    streamDecoding = true;
    const buf = pendingStreamBuf;
    pendingStreamBuf = null;
    lastStreamBytes = buf.byteLength;

    const blob = new Blob([buf], { type: 'image/jpeg' });
    const afterPaint = () => {
      streamFrameCount += 1;
      const now = performance.now();
      if (now - streamFpsWindowStart >= 1000) {
        const actualFps = Math.round((streamFrameCount * 1000) / (now - streamFpsWindowStart));
        if (streamStatsVisible) {
          screenStatusChip.textContent = `${actualFps} fps · ${Math.round(lastStreamBytes / 1024)} KB · ack`;
        }
        streamFrameCount = 0;
        streamFpsWindowStart = now;
      }
      sendStreamAck(s);
      streamDecoding = false;
      if (pendingStreamBuf && streamWs === s) {
        drainStreamDecode(s);
      }
    };

    if (!canvasFallbackToImg) {
      try {
        // No resizeWidth/resizeHeight options (avoids Safari slowdown/quirks).
        const bitmap = await createImageBitmap(blob);
        if (streamWs !== s) {
          bitmap.close();
          streamDecoding = false;
          return;
        }
        if (screenCanvas.width !== bitmap.width || screenCanvas.height !== bitmap.height) {
          screenCanvas.width = bitmap.width;
          screenCanvas.height = bitmap.height;
        }
        screenCanvasCtx.drawImage(bitmap, 0, 0);
        bitmap.close();
        screenImg.classList.add('hidden');
        screenCanvas.classList.remove('hidden');
        screenPermOverlay.classList.add('hidden');
        afterPaint();
        return;
      } catch {
        canvasFallbackToImg = true;
      }
    }

    renderImgBlobFallback(blob, afterPaint);
  }

  async function startStreamSocket() {
    if (!screenActive || screenPermBlocked || !token) return;
    stopStreamSocket();
    clearTimeout(screenPollTimer);
    clearTimeout(snapDebounceTimer);
    if (screenAbort) {
      screenAbort.abort();
      screenAbort = null;
    }
    pendingStreamBuf = null;
    streamDecoding = false;
    streamTotalBytes = 0;
    activeStreamCodec = await resolveStreamCodec();
    if (!screenActive || screenTransport !== 'stream') return;

    screenStatusChip.textContent = `Starting ${activeStreamCodec.toUpperCase()}...`;
    streamFrameCount = 0;
    streamFpsWindowStart = performance.now();

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws-stream?codec=${encodeURIComponent(activeStreamCodec)}&token=${encodeURIComponent(token)}`;
    const s = new WebSocket(url);
    s.binaryType = 'arraybuffer';
    streamWs = s;

    if (activeStreamCodec === 'h264') {
      h264Player = new H264Player({
        canvas: screenCanvas,
        onFirstFrame: () => {
          screenImg.classList.add('hidden');
          screenCanvas.classList.remove('hidden');
          screenPermOverlay.classList.add('hidden');
        },
        onRequestKeyframe: () => {
          if (streamWs === s && s.readyState === WebSocket.OPEN) {
            try { s.send(JSON.stringify({ op: 'requestKeyframe' })); } catch {}
          }
        },
        onFatalError: (msg) => {
          h264SessionDisabled = true;
          showScreenNotice(msg || 'WebCodecs unavailable; switched to JPEG.');
          if (streamWs === s && screenActive && screenTransport === 'stream') {
            startStreamSocket();
          }
        },
      });
    }

    s.addEventListener('open', () => {
      if (streamWs !== s) return;
      hideScreenNotice();
      sendStreamStart();
    });

    s.addEventListener('message', (event) => {
      if (streamWs !== s) return;
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.op === 'streamReady') {
            if (Number.isFinite(msg.displayId)) selectedDisplayId = msg.displayId;
            if (streamStatsVisible) {
              screenStatusChip.textContent = `${(msg.codec || activeStreamCodec).toUpperCase()} · ${msg.width}×${msg.height}`;
            }
            screenPermOverlay.classList.add('hidden');
          } else if (msg.op === 'fallback') {
            fallbackToSnapshot(msg.message, msg.code);
          }
        } catch {
          // Ignore malformed JSON.
        }
        return;
      }

      if (event.data instanceof ArrayBuffer) {
        if (activeStreamCodec === 'h264' && h264Player) {
          const res = h264Player.pushPacket(event.data);
          if (res.ok) {
            streamFrameCount += 1;
            streamTotalBytes += res.bytes;
            const now = performance.now();
            const elapsed = now - streamFpsWindowStart;
            if (elapsed >= 1000) {
              const fps = Math.round((streamFrameCount * 1000) / elapsed);
              const mbps = ((streamTotalBytes * 8) / (elapsed / 1000) / 1_000_000).toFixed(2);
              if (streamStatsVisible) {
                screenStatusChip.textContent = `H.264 · ${fps} fps · ${mbps} Mbps`;
              }
              streamFrameCount = 0;
              streamTotalBytes = 0;
              streamFpsWindowStart = now;
            }
          }
          return;
        }
        pendingStreamBuf = event.data;
        drainStreamDecode(s);
      }
    });

    s.addEventListener('close', () => {
      if (streamWs === s) {
        streamWs = null;
        if (h264Player) {
          h264Player.close();
          h264Player = null;
        }
        pendingStreamBuf = null;
        streamDecoding = false;
        if (screenActive && screenTransport === 'stream' && !screenPermBlocked) {
          fallbackToSnapshot('Live Stream disconnected. Switched to Snapshot mode.');
        }
      }
    });

    s.addEventListener('error', () => {
      // Close event handles fallback.
    });
  }

  // Zoom / pan transform state
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;

  function applyZoomTransform() {
    if (zoomScale <= 1.01) {
      zoomScale = 1;
      panX = 0;
      panY = 0;
    } else {
      const stageW = screenStage.offsetWidth;
      const stageH = screenStage.offsetHeight;
      const minPanX = -Math.max(0, stageW * (zoomScale - 1));
      const minPanY = -Math.max(0, stageH * (zoomScale - 1));
      panX = Math.max(minPanX, Math.min(0, panX));
      panY = Math.max(minPanY, Math.min(0, panY));
    }
    screenZoomLayer.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
  }

  function revokeCurrentBlob() {
    if (currentObjectUrl) {
      URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = null;
    }
  }

  function updateDisplaySelect() {
    screenDisplay.innerHTML = '';
    if (screenDisplays.length <= 1) {
      screenDisplay.classList.add('hidden');
      if (screenDisplays[0]) {
        selectedDisplayIndex = screenDisplays[0].index;
        selectedDisplayId = screenDisplays[0].id;
      }
      return;
    }
    screenDisplays.forEach((d) => {
      const opt = document.createElement('option');
      opt.value = String(d.index);
      opt.textContent = `Display ${d.index}${d.isMain ? ' (Main)' : ''} · ${d.width}×${d.height}`;
      if (d.index === selectedDisplayIndex) opt.selected = true;
      screenDisplay.appendChild(opt);
    });
    screenDisplay.classList.remove('hidden');
  }

  async function loadDisplays() {
    if (!token) return;
    try {
      const res = await fetch('/api/displays', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.displays)) {
        screenDisplays = data.displays;
        const found = screenDisplays.find((d) => d.index === selectedDisplayIndex) || screenDisplays[0];
        if (found) {
          selectedDisplayIndex = found.index;
          selectedDisplayId = found.id;
        }
        updateDisplaySelect();
      }
    } catch {
      // Ignore transient error.
    }
  }

  async function fetchScreenFrame({ singleShot = false } = {}) {
    if (!screenActive || screenPermBlocked || screenFetching || !token) return;
    if (!singleShot) {
      const fps = Number(screenFps.value);
      if (fps <= 0) {
        screenStatusChip.textContent = 'Paused';
        return;
      }
    }

    screenFetching = true;
    const started = performance.now();
    const preset = screenPreset.value;
    const maxW = preset === 'crisp' ? 1440 : 960;
    const controller = new AbortController();
    screenAbort = controller;

    try {
      const url = `/api/screen?display=${encodeURIComponent(selectedDisplayIndex)}&maxW=${maxW}&quality=${preset}&_=${Date.now()}`;
      const res = await fetch(url, {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
        signal: controller.signal,
      });

      if (res.status === 429) {
        return;
      }

      if (res.status === 403) {
        let errText = 'Screen & System Audio Recording permission is required. Enable Terminal (or node) in System Settings → Privacy & Security → Screen & System Audio Recording, then retry.';
        try {
          const j = await res.json();
          if (j.error) errText = j.error;
        } catch {
          // Keep default message.
        }
        screenPermBlocked = true;
        screenPermText.textContent = errText;
        screenPermOverlay.classList.remove('hidden');
        screenStatusChip.textContent = 'Permission needed';
        return;
      }

      if (!res.ok) {
        screenStatusChip.textContent = `HTTP ${res.status}`;
        return;
      }

      const dId = Number(res.headers.get('X-Display-Id'));
      if (Number.isFinite(dId) && dId > 0) {
        selectedDisplayId = dId;
      }

      const blob = await res.blob();
      const nextUrl = URL.createObjectURL(blob);
      const prevUrl = currentObjectUrl;
      currentObjectUrl = nextUrl;

      screenImg.onload = () => {
        if (prevUrl && prevUrl !== nextUrl) URL.revokeObjectURL(prevUrl);
      };
      screenImg.onerror = () => {
        if (prevUrl && prevUrl !== nextUrl) URL.revokeObjectURL(prevUrl);
      };
      screenCanvas.classList.add('hidden');
      screenImg.src = nextUrl;
      screenImg.classList.remove('hidden');
      screenPermOverlay.classList.add('hidden');

      const elapsed = Math.round(performance.now() - started);
      if (streamStatsVisible) {
        screenStatusChip.textContent = `${screenTransport === 'snap' ? 'Snap · ' : ''}${Math.round(blob.size / 1024)} KB · ${elapsed} ms`;
      }
    } catch (err) {
      if (err?.name !== 'AbortError') {
        screenStatusChip.textContent = 'Offline';
      }
    } finally {
      screenFetching = false;
      screenAbort = null;
      if (screenActive && !screenPermBlocked && screenTransport === 'snapshot') {
        const nextFps = Number(screenFps.value);
        if (nextFps > 0) {
          const targetMs = Math.round(1000 / nextFps);
          const spent = performance.now() - started;
          const waitMs = Math.max(80, targetMs - spent);
          clearTimeout(screenPollTimer);
          screenPollTimer = setTimeout(fetchScreenFrame, waitMs);
        }
      }
    }
  }

  function startScreenPolling() {
    if (screenActive) return;
    screenActive = true;
    loadDisplays();
    clearTimeout(screenPollTimer);
    clearTimeout(snapDebounceTimer);
    updateTransportUI();
    if (screenTransport === 'stream') {
      startStreamSocket();
    } else if (screenTransport === 'snap') {
      fetchScreenFrame({ singleShot: true });
    } else if (Number(screenFps.value) > 0) {
      fetchScreenFrame();
    } else {
      screenStatusChip.textContent = 'Paused';
    }
  }

  function stopScreenPolling() {
    screenActive = false;
    stopStreamSocket();
    pendingStreamBuf = null;
    streamDecoding = false;
    clearTimeout(screenPollTimer);
    clearTimeout(snapDebounceTimer);
    screenPollTimer = null;
    snapDebounceTimer = null;
    if (screenAbort) {
      screenAbort.abort();
      screenAbort = null;
    }
    revokeCurrentBlob();
    screenImg.removeAttribute('src');
    screenImg.classList.add('hidden');
    screenCanvas.classList.add('hidden');
  }

  onScreenTabActive = startScreenPolling;
  onScreenTabInactive = stopScreenPolling;

  // Transport switcher: Live Stream vs Snap on Tap vs Snapshot
  document.querySelectorAll('.screen-transport-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.transport;
      if (next === screenTransport) return;
      screenTransport = next;
      localStorage.setItem(SCREEN_MODE_KEY, next);
      screenPermBlocked = false;
      screenPermOverlay.classList.add('hidden');
      hideScreenNotice();
      clearTimeout(screenPollTimer);
      clearTimeout(snapDebounceTimer);
      updateTransportUI();
      if (next === 'stream') {
        if (screenActive) startStreamSocket();
      } else if (next === 'snap') {
        stopStreamSocket();
        if (screenActive) fetchScreenFrame({ singleShot: true });
      } else {
        stopStreamSocket();
        if (screenActive && Number(screenFps.value) > 0) fetchScreenFrame();
      }
      haptic(10);
    });
  });

  screenSnapRefreshBtn.addEventListener('click', () => {
    if (screenActive && !screenPermBlocked) {
      fetchScreenFrame({ singleShot: true });
      haptic(6);
    }
  });

  screenStreamCodec.addEventListener('change', () => {
    h264SessionDisabled = false;
    if (screenActive && screenTransport === 'stream') {
      startStreamSocket();
    }
  });

  [screenStreamRes, screenStreamFps, screenStreamQual].forEach((el) => {
    el.addEventListener('change', () => {
      if (screenActive && screenTransport === 'stream') {
        sendStreamStart();
      }
    });
  });

  // Mode buttons
  document.querySelectorAll('.screen-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      screenMode = btn.dataset.mode;
      document.querySelectorAll('.screen-mode-btn').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      haptic(8);
    });
  });

  screenPreset.addEventListener('change', () => {
    if (screenActive && Number(screenFps.value) > 0) {
      clearTimeout(screenPollTimer);
      fetchScreenFrame();
    }
  });

  screenFps.addEventListener('change', () => {
    clearTimeout(screenPollTimer);
    if (Number(screenFps.value) <= 0) {
      screenStatusChip.textContent = 'Paused';
    } else if (screenActive) {
      fetchScreenFrame();
    }
  });

  screenDisplay.addEventListener('change', () => {
    selectedDisplayIndex = Number(screenDisplay.value) || 1;
    const found = screenDisplays.find((d) => d.index === selectedDisplayIndex);
    selectedDisplayId = found?.id;
    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyZoomTransform();
    if (screenActive) {
      if (screenTransport === 'stream') {
        sendStreamStart();
      } else if (Number(screenFps.value) > 0) {
        clearTimeout(screenPollTimer);
        fetchScreenFrame();
      }
    }
  });

  screenRetryBtn.addEventListener('click', () => {
    screenPermBlocked = false;
    screenPermOverlay.classList.add('hidden');
    screenStatusChip.textContent = 'Retrying...';
    if (screenTransport === 'stream') {
      startStreamSocket();
    } else {
      fetchScreenFrame();
    }
  });

  screenFullscreenBtn.addEventListener('click', () => {
    const expanded = screenView.classList.toggle('screen-expanded');
    screenFullscreenBtn.classList.toggle('active', expanded);
    screenFullscreenBtn.textContent = expanded ? 'Exit' : 'Full';
    if (expanded && screenView.requestFullscreen) {
      screenView.requestFullscreen().catch(() => {});
    } else if (!expanded && document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyZoomTransform();
  });

  // Coordinate mapping relative to the actual rendered <canvas>/<img> box (excluding letterboxing).
  function clientToNormalized(clientX, clientY) {
    const surface = activeScreenSurface();
    if (!surface) return null;
    const rect = surface.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    if (
      clientX < rect.left ||
      clientX > rect.right ||
      clientY < rect.top ||
      clientY > rect.bottom
    ) {
      return null;
    }
    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    return {
      nx: Math.max(0, Math.min(1, nx)),
      ny: Math.max(0, Math.min(1, ny)),
    };
  }

  function showTapIndicator(clientX, clientY) {
    const stageRect = screenStage.getBoundingClientRect();
    screenTapDot.style.left = `${clientX - stageRect.left}px`;
    screenTapDot.style.top = `${clientY - stageRect.top}px`;
    screenTapDot.classList.remove('hidden');
    // Restart CSS animation
    void screenTapDot.offsetWidth;
    screenTapDot.style.animation = 'none';
    void screenTapDot.offsetWidth;
    screenTapDot.style.animation = '';
  }

  // Touch handling: pinch-to-zoom (1x-4x), pan when zoomed, tap/double-tap/long-press/drag
  const sTouches = new Map();
  let sGesture = {
    startedAt: 0,
    moved: 0,
    wasMulti: false,
    lastTapAt: 0,
    longPressTimer: null,
    longPressFired: false,
    pinchStartDist: 0,
    pinchStartScale: 1,
    pinchMidX: 0,
    pinchMidY: 0,
    panStartX: 0,
    panStartY: 0,
    lastX: 0,
    lastY: 0,
    draggingRemote: false,
  };

  function distBetween(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function clearLongPress() {
    if (sGesture.longPressTimer) {
      clearTimeout(sGesture.longPressTimer);
      sGesture.longPressTimer = null;
    }
  }

  screenStage.addEventListener('touchstart', (e) => {
    if (screenPermBlocked) return;
    if (e.target.closest('button')) return;
    e.preventDefault();

    for (const t of e.changedTouches) {
      sTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
    }

    if (sTouches.size === 1) {
      const only = [...sTouches.values()][0];
      sGesture.startedAt = performance.now();
      sGesture.moved = 0;
      sGesture.wasMulti = false;
      sGesture.longPressFired = false;
      sGesture.lastX = only.x;
      sGesture.lastY = only.y;
      sGesture.panStartX = panX;
      sGesture.panStartY = panY;

      if (screenMode === 'drag') {
        const coords = clientToNormalized(only.x, only.y);
        if (coords) {
          sGesture.draggingRemote = true;
          send({ op: 'tapAbs', nx: coords.nx, ny: coords.ny, displayId: selectedDisplayId, click: false });
          send({ op: 'down', button: 'left' });
          showTapIndicator(only.x, only.y);
        }
      } else if (screenMode === 'click') {
        clearLongPress();
        sGesture.longPressTimer = setTimeout(() => {
          if (sTouches.size === 1 && sGesture.moved < 10 && !sGesture.wasMulti) {
            const coords = clientToNormalized(only.x, only.y);
            if (coords) {
              sGesture.longPressFired = true;
              send({ op: 'tapAbs', nx: coords.nx, ny: coords.ny, displayId: selectedDisplayId, click: true, button: 'right' });
              showTapIndicator(only.x, only.y);
              haptic(18);
            }
          }
        }, 480);
      }
    } else if (sTouches.size === 2) {
      clearLongPress();
      sGesture.wasMulti = true;
      if (sGesture.draggingRemote) {
        send({ op: 'up', button: 'left' });
        sGesture.draggingRemote = false;
      }
      const [a, b] = [...sTouches.values()];
      sGesture.pinchStartDist = Math.max(10, distBetween(a, b));
      sGesture.pinchStartScale = zoomScale;
      const stageRect = screenStage.getBoundingClientRect();
      sGesture.pinchMidX = (a.x + b.x) / 2 - stageRect.left;
      sGesture.pinchMidY = (a.y + b.y) / 2 - stageRect.top;
      sGesture.panStartX = panX;
      sGesture.panStartY = panY;
    }
  }, { passive: false });

  screenStage.addEventListener('touchmove', (e) => {
    if (screenPermBlocked) return;
    if (e.target.closest('button')) return;
    e.preventDefault();

    for (const t of e.changedTouches) {
      if (sTouches.has(t.identifier)) {
        sTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
      }
    }

    if (sTouches.size === 2) {
      const [a, b] = [...sTouches.values()];
      const d = distBetween(a, b);
      const nextScale = Math.max(1, Math.min(4, sGesture.pinchStartScale * (d / sGesture.pinchStartDist)));
      const ratio = nextScale / sGesture.pinchStartScale;
      panX = sGesture.pinchMidX - (sGesture.pinchMidX - sGesture.panStartX) * ratio;
      panY = sGesture.pinchMidY - (sGesture.pinchMidY - sGesture.panStartY) * ratio;
      zoomScale = nextScale;
      applyZoomTransform();
    } else if (sTouches.size === 1) {
      const only = [...sTouches.values()][0];
      const dx = only.x - sGesture.lastX;
      const dy = only.y - sGesture.lastY;
      sGesture.lastX = only.x;
      sGesture.lastY = only.y;
      sGesture.moved += Math.hypot(dx, dy);
      if (sGesture.moved > 10) clearLongPress();

      if (sGesture.draggingRemote) {
        const coords = clientToNormalized(only.x, only.y);
        if (coords) {
          send({ op: 'tapAbs', nx: coords.nx, ny: coords.ny, displayId: selectedDisplayId, click: false });
        }
      } else if (zoomScale > 1.02 && !sGesture.wasMulti) {
        panX += dx;
        panY += dy;
        applyZoomTransform();
      }
    }
  }, { passive: false });

  function handleScreenTouchEnd(e) {
    if (e.target.closest('button')) return;
    clearLongPress();
    for (const t of e.changedTouches) {
      sTouches.delete(t.identifier);
    }

    if (sTouches.size === 0) {
      if (sGesture.draggingRemote) {
        send({ op: 'up', button: 'left' });
        sGesture.draggingRemote = false;
        scheduleSnapOnTap();
        return;
      }

      const elapsed = performance.now() - sGesture.startedAt;
      const isTap = !sGesture.wasMulti && !sGesture.longPressFired && sGesture.moved < 10 && elapsed < 300;
      if (isTap) {
        const coords = clientToNormalized(sGesture.lastX, sGesture.lastY);
        if (coords) {
          if (screenMode === 'move') {
            send({ op: 'tapAbs', nx: coords.nx, ny: coords.ny, displayId: selectedDisplayId, click: false });
          } else if (screenMode === 'right') {
            send({ op: 'tapAbs', nx: coords.nx, ny: coords.ny, displayId: selectedDisplayId, click: true, button: 'right' });
          } else {
            const now = performance.now();
            const isDouble = now - sGesture.lastTapAt < 280;
            send({
              op: 'tapAbs',
              nx: coords.nx,
              ny: coords.ny,
              displayId: selectedDisplayId,
              click: true,
              button: 'left',
              double: isDouble,
            });
            sGesture.lastTapAt = isDouble ? 0 : now;
          }
          showTapIndicator(sGesture.lastX, sGesture.lastY);
          haptic(10);
          scheduleSnapOnTap();
        }
      }
    }
  }

  screenStage.addEventListener('touchend', handleScreenTouchEnd, { passive: false });
  screenStage.addEventListener('touchcancel', handleScreenTouchEnd, { passive: false });

  // Desktop click fallback for local browser testing
  screenStage.addEventListener('click', (e) => {
    if (screenPermBlocked || e.target.closest('button')) return;
    // Touch devices already handled via touchend
    if (e.sourceCapabilities?.firesTouchEvents) return;
    const coords = clientToNormalized(e.clientX, e.clientY);
    if (!coords) return;
    send({
      op: 'tapAbs',
      nx: coords.nx,
      ny: coords.ny,
      displayId: selectedDisplayId,
      click: screenMode !== 'move',
      button: screenMode === 'right' ? 'right' : 'left',
    });
    showTapIndicator(e.clientX, e.clientY);
  });

  // Register minimal safe Service Worker for static shell caching only.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Ignore SW registration failure (e.g. insecure LAN context).
      });
    });
  }

  deckCtrl = initDeck({
    getToken: () => token,
    send,
    showToast,
    haptic,
  });

  filesCtrl = initFiles({
    getToken: () => token,
    showToast,
    haptic,
  });

  clipCtrl = initClipboardUI({
    getToken: () => token,
    showToast,
    haptic,
  });

  sysCtrl = initSystemUI({
    getToken: () => token,
    send,
    showToast,
    haptic,
    onSwitchTab: (tab) => {
      const btn = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
      btn?.click();
    },
  });

  // Boot
  if (token) {
    connect();
  } else {
    showTokenOverlay();
  }
})();
