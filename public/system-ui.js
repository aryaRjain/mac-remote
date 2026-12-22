function formatGb(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 GB';
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function initSystemUI({ getToken, send, showToast, haptic, onSwitchTab }) {
  const $ = (id) => document.getElementById(id);
  const strip = $('healthStrip');
  const hBatt = $('hBatt');
  const hCpu = $('hCpu');
  const hRam = $('hRam');
  const hDisk = $('hDisk');
  const hNet = $('hNet');
  const hVol = $('hVol');

  const sheet = $('systemSheet');
  const sheetCloseBtn = $('sysSheetCloseBtn');
  const sheetCards = $('sysHealthCards');
  const volSlider = $('sysVolSlider');
  const volMuteBtn = $('sysVolMuteBtn');
  const sysSleepBtn = $('sysSleepBtn');
  const sysLockBtn = $('sysLockBtn');

  const appsRefreshBtn = $('sysAppsRefreshBtn');
  const appsCount = $('sysAppsCount');
  const appsFilter = $('sysAppsFilter');
  const appsList = $('sysAppsList');

  let sheetOpen = false;
  let appsPollTimer = null;
  let latestHealth = null;
  let cachedApps = [];
  let armedQuitKey = null;
  let armedQuitTimer = null;
  let lastGracefulQuitKey = null;

  function renderStrip(d) {
    if (!d) return;
    latestHealth = d;

    if (d.battery?.present && typeof d.battery.percent === 'number') {
      const bolt = d.battery.state === 'charging' ? '⚡' : '';
      hBatt.textContent = `${bolt}${d.battery.percent}%`;
      hBatt.className = `h-chip${d.battery.percent <= 15 ? ' err' : d.battery.percent <= 25 ? ' warn' : ''}`;
    } else {
      hBatt.textContent = 'AC';
      hBatt.className = 'h-chip';
    }

    hCpu.textContent = `CPU ${d.cpu?.percent ?? 0}%`;
    hRam.textContent = `RAM ${d.memory?.usedPercent ?? 0}%`;
    hDisk.textContent = `${Math.round((d.storage?.freeBytes || 0) / (1024 ** 3))}G`;

    const net = d.network || {};
    if (net.kind === 'offline') {
      hNet.textContent = 'Offline';
      hNet.className = 'h-chip err';
    } else {
      const tsDot = net.tailscaleIp ? ' • TS' : '';
      hNet.textContent = `${net.kind === 'wifi' ? 'Wi-Fi' : 'LAN'}${tsDot}`;
      hNet.className = `h-chip${net.tailscaleIp ? ' ok' : ''}`;
    }

    const vol = d.volume || {};
    if (vol.muted) {
      hVol.textContent = 'Muted';
      hVol.className = 'h-chip warn';
    } else {
      hVol.textContent = `Vol ${vol.level ?? '—'}`;
      hVol.className = 'h-chip';
    }

    if (sheetOpen) renderSheetCards(d);
  }

  function renderSheetCards(d) {
    if (!d) return;
    const b = d.battery || {};
    const c = d.cpu || {};
    const m = d.memory || {};
    const s = d.storage || {};
    const n = d.network || {};

    const battVal = b.present ? `${b.percent}%` : 'AC Power';
    const battSub = b.present
      ? `${b.state}${b.timeRemaining ? ` · ${b.timeRemaining}` : ''}${b.lowPowerMode ? ' · Low Power' : ''}`
      : (b.lowPowerMode ? 'Low Power Mode' : 'No battery detected');

    const netSub = [
      n.ssid || (n.kind === 'wifi' ? 'Connected Wi-Fi' : n.kind),
      n.localIp || null,
      n.tailscaleIp ? `TS ${n.tailscaleIp}` : null,
    ].filter(Boolean).join(' · ');

    sheetCards.innerHTML = `
      <div class="sys-metric">
        <div class="sys-metric-label">Battery</div>
        <div class="sys-metric-val">${battVal}</div>
        <div class="sys-metric-sub">${battSub}</div>
      </div>
      <div class="sys-metric">
        <div class="sys-metric-label">CPU (${c.cores || '?'} cores)</div>
        <div class="sys-metric-val">${c.percent ?? 0}%</div>
        <div class="sys-metric-sub">Load: ${(c.load || []).join(' / ')}</div>
      </div>
      <div class="sys-metric">
        <div class="sys-metric-label">Memory</div>
        <div class="sys-metric-val">${m.usedPercent ?? 0}%</div>
        <div class="sys-metric-sub">${formatGb(m.usedBytes)} / ${formatGb(m.totalBytes)} · ${m.pressure || 'normal'}</div>
      </div>
      <div class="sys-metric">
        <div class="sys-metric-label">Storage</div>
        <div class="sys-metric-val">${formatGb(s.freeBytes)} free</div>
        <div class="sys-metric-sub">${s.usedPercent ?? 0}% used of ${formatGb(s.totalBytes)}</div>
      </div>
      <div class="sys-metric wide">
        <div class="sys-metric-label">Network</div>
        <div class="sys-metric-val">${n.kind === 'wifi' ? 'Wi-Fi' : n.kind === 'ethernet' ? 'Ethernet' : 'Offline'}</div>
        <div class="sys-metric-sub">${netSub || 'Unavailable'}</div>
      </div>
    `;

    if (typeof d.volume?.level === 'number') {
      volSlider.value = String(d.volume.level);
    }
    volMuteBtn.classList.toggle('active', Boolean(d.volume?.muted));
    volMuteBtn.textContent = d.volume?.muted ? 'Unmute' : 'Mute';
  }

  function renderApps() {
    const q = appsFilter.value.trim().toLowerCase();
    appsFilter.classList.toggle('hidden', cachedApps.length <= 6);
    const filtered = q
      ? cachedApps.filter((a) => a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q))
      : cachedApps;

    appsCount.textContent = String(cachedApps.length);
    appsList.innerHTML = '';

    for (const app of filtered) {
      const row = document.createElement('div');
      row.className = 'sys-app-row';

      const info = document.createElement('div');
      info.className = 'sys-app-info';
      const name = document.createElement('div');
      name.className = 'sys-app-name';
      name.textContent = app.name;

      const meta = document.createElement('div');
      meta.className = 'sys-app-meta';
      const badges = [];
      if (app.isFront) badges.push('Active');
      if (app.protected) badges.push('System');
      if (app.isHostApp) badges.push('Hosts Server');
      meta.textContent = badges.length > 0 ? badges.join(' · ') : `PID ${app.pid}`;
      info.append(name, meta);

      const actions = document.createElement('div');
      actions.className = 'sys-app-actions';

      const swBtn = document.createElement('button');
      swBtn.type = 'button';
      swBtn.className = 'chip-btn';
      swBtn.textContent = 'Switch';
      swBtn.addEventListener('click', () => switchApp(app));
      actions.appendChild(swBtn);

      if (app.canQuit) {
        const key = `${app.bundleId}:${app.pid}`;
        const quitBtn = document.createElement('button');
        quitBtn.type = 'button';
        quitBtn.className = 'chip-btn danger-chip';
        const isArmed = armedQuitKey === key;
        quitBtn.textContent = isArmed ? 'Confirm?' : 'Quit';
        quitBtn.addEventListener('click', () => {
          if (armedQuitKey !== key) {
            armedQuitKey = key;
            clearTimeout(armedQuitTimer);
            renderApps();
            haptic(10);
            armedQuitTimer = setTimeout(() => {
              armedQuitKey = null;
              renderApps();
            }, 3000);
            return;
          }
          clearTimeout(armedQuitTimer);
          armedQuitKey = null;
          quitApp(app, false);
        });
        actions.appendChild(quitBtn);

        if (lastGracefulQuitKey === key && !app.isHostApp) {
          const forceBtn = document.createElement('button');
          forceBtn.type = 'button';
          forceBtn.className = 'chip-btn danger-chip';
          forceBtn.textContent = 'Force';
          forceBtn.addEventListener('click', () => quitApp(app, true));
          actions.appendChild(forceBtn);
        }
      }

      row.append(info, actions);
      appsList.appendChild(row);
    }
  }

  async function loadApps() {
    const token = getToken();
    if (!token) return;
    try {
      const res = await fetch('/api/system/apps', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      cachedApps = data.apps || [];
      renderApps();
    } catch {
      // Ignore transient failure.
    }
  }

  async function switchApp(app) {
    const token = getToken();
    try {
      const res = await fetch('/api/system/apps/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-remote-token': token },
        body: JSON.stringify({ bundleId: app.bundleId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Switch failed');
      showToast(`Switched to ${app.name}`);
      haptic(8);
      loadApps();
      if (onSwitchTab) onSwitchTab('pad');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function quitApp(app, force) {
    const token = getToken();
    const key = `${app.bundleId}:${app.pid}`;
    try {
      const res = await fetch('/api/system/apps/quit', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-remote-token': token },
        body: JSON.stringify({ bundleId: app.bundleId, pid: app.pid, force }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Quit failed');
      showToast(`${force ? 'Force-quit' : 'Sent quit to'} ${app.name}`);
      if (!force) {
        lastGracefulQuitKey = key;
      } else {
        lastGracefulQuitKey = null;
      }
      haptic(12);
      setTimeout(loadApps, 700);
    } catch (err) {
      showToast(err.message);
    }
  }

  function openSheet() {
    sheetOpen = true;
    sheet.classList.remove('hidden');
    if (latestHealth) renderSheetCards(latestHealth);
    loadApps();
    clearInterval(appsPollTimer);
    appsPollTimer = setInterval(loadApps, 2500);
    haptic(6);
  }

  function closeSheet() {
    sheetOpen = false;
    sheet.classList.add('hidden');
    clearInterval(appsPollTimer);
    appsPollTimer = null;
  }

  strip.addEventListener('click', openSheet);
  sheetCloseBtn.addEventListener('click', closeSheet);
  sheet.addEventListener('click', (e) => {
    if (e.target === sheet) closeSheet();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sheetOpen) closeSheet();
  });

  appsRefreshBtn.addEventListener('click', loadApps);
  appsFilter.addEventListener('input', renderApps);

  let volTimer = null;
  volSlider.addEventListener('input', () => {
    clearTimeout(volTimer);
    const level = Number(volSlider.value);
    volTimer = setTimeout(() => {
      send({ op: 'volume', level });
    }, 100);
  });

  volMuteBtn.addEventListener('click', () => {
    send({ op: 'volume', mute: true });
    haptic(8);
  });

  // Two-tap guard for Sleep & Lock inside sheet
  function guardBtn(btn, label, armedLabel, fn) {
    let armed = false;
    let timer = null;
    btn.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        btn.classList.add('armed');
        btn.textContent = armedLabel;
        timer = setTimeout(() => {
          armed = false;
          btn.classList.remove('armed');
          btn.textContent = label;
        }, 3000);
        return;
      }
      clearTimeout(timer);
      armed = false;
      btn.classList.remove('armed');
      btn.textContent = label;
      fn();
    });
  }

  guardBtn(sysSleepBtn, 'Sleep Display', 'Confirm Sleep?', () => {
    send({ op: 'sleep' });
    showToast('Sleeping Mac display');
    closeSheet();
  });

  guardBtn(sysLockBtn, 'Lock Mac', 'Confirm Lock?', () => {
    send({ op: 'lock' });
    showToast('Mac locked');
    closeSheet();
  });

  return {
    handleHealth(data) {
      renderStrip(data);
    },
    setVisible(visible) {
      strip.classList.toggle('hidden', !visible);
    },
  };
}
