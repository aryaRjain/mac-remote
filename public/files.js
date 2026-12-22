function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function initFiles({ getToken, showToast, haptic }) {
  const $ = (id) => document.getElementById(id);
  const rootChips = $('filesRootChips');
  const breadcrumb = $('filesBreadcrumb');
  const refreshBtn = $('filesRefreshBtn');
  const uploadCard = $('filesUploadCard');
  const uploadInput = $('filesUploadInput');
  const uploadPickBtn = $('filesUploadPickBtn');
  const uploadProgressWrap = $('filesUploadProgressWrap');
  const uploadLabel = $('filesUploadLabel');
  const uploadBarFill = $('filesUploadBarFill');
  const uploadCancelBtn = $('filesUploadCancelBtn');
  const listEl = $('filesList');
  const previewModal = $('filePreviewModal');
  const previewTitle = $('filePreviewTitle');
  const previewBody = $('filePreviewBody');
  const previewCloseBtn = $('filePreviewCloseBtn');

  let roots = [];
  let currentRoot = 'inbox';
  let currentPath = '';
  let activeXhr = null;
  let cancelQueue = false;
  let armedDeletePath = null;
  let armedDeleteTimer = null;

  function currentRootMeta() {
    return roots.find((r) => r.id === currentRoot) || { id: 'inbox', label: 'Inbox', writable: true, deletable: true };
  }

  function renderRoots() {
    rootChips.innerHTML = '';
    for (const r of roots) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `deck-chip${r.id === currentRoot ? ' active' : ''}`;
      btn.textContent = r.label;
      btn.addEventListener('click', () => {
        currentRoot = r.id;
        currentPath = '';
        renderRoots();
        loadList();
        haptic(6);
      });
      rootChips.appendChild(btn);
    }
    uploadCard.classList.toggle('hidden', !currentRootMeta().writable);
  }

  function renderBreadcrumb() {
    breadcrumb.innerHTML = '';
    const meta = currentRootMeta();
    const rootBtn = document.createElement('button');
    rootBtn.type = 'button';
    rootBtn.className = 'crumb-btn';
    rootBtn.textContent = meta.label;
    rootBtn.addEventListener('click', () => {
      currentPath = '';
      loadList();
    });
    breadcrumb.appendChild(rootBtn);

    const parts = currentPath ? currentPath.split('/') : [];
    let acc = '';
    parts.forEach((p) => {
      acc = acc ? `${acc}/${p}` : p;
      const target = acc;
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-btn';
      btn.textContent = p;
      btn.addEventListener('click', () => {
        currentPath = target;
        loadList();
      });
      breadcrumb.append(sep, btn);
    });
  }

  async function issueTicket(relPath, inline = false) {
    const token = getToken();
    const res = await fetch('/api/files/ticket', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-remote-token': token,
      },
      body: JSON.stringify({ root: currentRoot, path: relPath, inline }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data.ticket;
  }

  async function triggerDownload(entry) {
    try {
      const ticket = await issueTicket(entry.relPath, false);
      const url = `/api/files/download?ticket=${encodeURIComponent(ticket)}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      showToast(`Downloading ${entry.name}`);
      haptic(8);
    } catch (err) {
      showToast(err.message || 'Download failed');
    }
  }

  function closePreview() {
    previewModal.classList.add('hidden');
    previewBody.innerHTML = '';
  }

  previewCloseBtn.addEventListener('click', closePreview);
  previewModal.addEventListener('click', (e) => {
    if (e.target === previewModal) closePreview();
  });

  async function openPreview(entry) {
    try {
      const ticket = await issueTicket(entry.relPath, true);
      const url = `/api/files/download?ticket=${encodeURIComponent(ticket)}&inline=1`;
      previewTitle.textContent = entry.name;
      previewBody.innerHTML = '';

      const mime = entry.mimeType || '';
      if (mime.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = entry.name;
        img.className = 'preview-img';
        previewBody.appendChild(img);
      } else if (mime === 'application/pdf') {
        const iframe = document.createElement('iframe');
        iframe.src = url;
        iframe.className = 'preview-frame';
        previewBody.appendChild(iframe);
      } else {
        const textRes = await fetch(url, { cache: 'no-store' });
        const text = await textRes.text();
        const pre = document.createElement('pre');
        pre.className = 'preview-text';
        pre.textContent = text.slice(0, 30_000);
        previewBody.appendChild(pre);
      }
      previewModal.classList.remove('hidden');
      haptic(8);
    } catch (err) {
      showToast(err.message || 'Preview failed');
    }
  }

  async function callFilePost(endpoint, relPath, okMsg) {
    const token = getToken();
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-remote-token': token,
        },
        body: JSON.stringify({ root: currentRoot, path: relPath }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(okMsg);
      haptic(8);
    } catch (err) {
      showToast(err.message || 'Action failed');
    }
  }

  async function deleteEntry(entry) {
    const token = getToken();
    try {
      const res = await fetch(`/api/files?root=${encodeURIComponent(currentRoot)}&path=${encodeURIComponent(entry.relPath)}`, {
        method: 'DELETE',
        headers: { 'x-remote-token': token },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      showToast(`Deleted ${entry.name}`);
      haptic(12);
      loadList();
    } catch (err) {
      showToast(err.message || 'Delete failed');
    }
  }

  function renderEntries(entries, truncated) {
    listEl.innerHTML = '';
    if (entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'small-note';
      empty.style.padding = '20px 8px';
      empty.style.textAlign = 'center';
      empty.textContent = 'This folder is empty.';
      listEl.appendChild(empty);
      return;
    }

    const canDelete = currentRootMeta().deletable;

    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'file-row';

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'file-main';
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = entry.isDir ? '📁' : (entry.mimeType?.startsWith('image/') ? '🖼️' : '📄');

      const info = document.createElement('div');
      info.className = 'file-info';
      const name = document.createElement('div');
      name.className = 'file-name';
      name.textContent = entry.name;
      const meta = document.createElement('div');
      meta.className = 'file-meta';
      meta.textContent = entry.isDir ? 'Folder' : `${formatBytes(entry.size)} · ${formatDate(entry.mtime)}`;
      info.append(name, meta);
      main.append(icon, info);

      main.addEventListener('click', () => {
        if (entry.isDir) {
          currentPath = entry.relPath;
          loadList();
          haptic(6);
        } else if (entry.previewable) {
          openPreview(entry);
        } else {
          triggerDownload(entry);
        }
      });

      row.appendChild(main);

      if (!entry.isDir) {
        const actions = document.createElement('div');
        actions.className = 'file-actions';

        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'chip-btn';
        dlBtn.textContent = 'Save';
        dlBtn.addEventListener('click', () => triggerDownload(entry));
        actions.appendChild(dlBtn);

        if (entry.previewable) {
          const prevBtn = document.createElement('button');
          prevBtn.type = 'button';
          prevBtn.className = 'chip-btn';
          prevBtn.textContent = 'View';
          prevBtn.addEventListener('click', () => openPreview(entry));
          actions.appendChild(prevBtn);
        }

        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'chip-btn';
        revBtn.textContent = 'Finder';
        revBtn.addEventListener('click', () => callFilePost('/api/files/reveal', entry.relPath, 'Revealed in Finder'));
        actions.appendChild(revBtn);

        const cpBtn = document.createElement('button');
        cpBtn.type = 'button';
        cpBtn.className = 'chip-btn';
        cpBtn.textContent = 'Path';
        cpBtn.addEventListener('click', () => callFilePost('/api/files/copy-path', entry.relPath, 'Path copied to Mac'));
        actions.appendChild(cpBtn);

        if (canDelete) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'chip-btn danger-chip';
          const isArmed = armedDeletePath === entry.relPath;
          delBtn.textContent = isArmed ? 'Confirm?' : 'Del';
          delBtn.addEventListener('click', () => {
            if (armedDeletePath !== entry.relPath) {
              armedDeletePath = entry.relPath;
              clearTimeout(armedDeleteTimer);
              renderEntries(entries, truncated);
              haptic(10);
              armedDeleteTimer = setTimeout(() => {
                armedDeletePath = null;
                renderEntries(entries, truncated);
              }, 3000);
              return;
            }
            clearTimeout(armedDeleteTimer);
            armedDeletePath = null;
            deleteEntry(entry);
          });
          actions.appendChild(delBtn);
        }

        row.appendChild(actions);
      }

      listEl.appendChild(row);
    }

    if (truncated) {
      const note = document.createElement('div');
      note.className = 'small-note';
      note.style.padding = '8px';
      note.style.textAlign = 'center';
      note.textContent = 'Showing first 500 items.';
      listEl.appendChild(note);
    }
  }

  async function loadRoots() {
    const token = getToken();
    if (!token) return;
    try {
      const res = await fetch('/api/files/roots', {
        headers: { 'x-remote-token': token },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = await res.json();
      roots = data.roots || [];
      if (!roots.some((r) => r.id === currentRoot)) {
        currentRoot = roots[0]?.id || 'inbox';
      }
      renderRoots();
      loadList();
    } catch {
      // Ignore transient failure.
    }
  }

  async function loadList() {
    const token = getToken();
    if (!token) return;
    renderBreadcrumb();
    try {
      const res = await fetch(
        `/api/files/list?root=${encodeURIComponent(currentRoot)}&path=${encodeURIComponent(currentPath)}`,
        { headers: { 'x-remote-token': token }, cache: 'no-store' }
      );
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'Failed to load files');
        return;
      }
      renderEntries(data.entries || [], Boolean(data.truncated));
    } catch {
      showToast('Failed to load files');
    }
  }

  function uploadOneFile(file, index, total) {
    return new Promise((resolve) => {
      const token = getToken();
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('POST', '/api/files/upload');
      xhr.setRequestHeader('x-remote-token', token);
      xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));

      xhr.upload.addEventListener('progress', (e) => {
        if (!e.lengthComputable) return;
        const pct = Math.min(100, Math.round((e.loaded / e.total) * 100));
        uploadBarFill.style.width = `${pct}%`;
        uploadLabel.textContent = `Uploading ${index}/${total}: ${pct}% (${formatBytes(e.loaded)} / ${formatBytes(e.total)})`;
      });

      xhr.addEventListener('load', () => {
        activeXhr = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({ ok: true });
        } else {
          let err = `HTTP ${xhr.status}`;
          try {
            const j = JSON.parse(xhr.responseText);
            if (j.error) err = j.error;
          } catch {
            // Keep default.
          }
          resolve({ ok: false, error: err });
        }
      });

      xhr.addEventListener('error', () => {
        activeXhr = null;
        resolve({ ok: false, error: 'Network error' });
      });

      xhr.addEventListener('abort', () => {
        activeXhr = null;
        resolve({ ok: false, aborted: true });
      });

      xhr.send(file);
    });
  }

  uploadPickBtn.addEventListener('click', () => uploadInput.click());

  uploadCancelBtn.addEventListener('click', () => {
    cancelQueue = true;
    if (activeXhr) activeXhr.abort();
  });

  uploadInput.addEventListener('change', async () => {
    const files = [...(uploadInput.files || [])];
    uploadInput.value = '';
    if (files.length === 0) return;

    cancelQueue = false;
    uploadProgressWrap.classList.remove('hidden');
    let okCount = 0;

    for (let i = 0; i < files.length; i += 1) {
      if (cancelQueue) break;
      uploadBarFill.style.width = '0%';
      uploadLabel.textContent = `Uploading ${i + 1}/${files.length}: ${files[i].name}`;
      const res = await uploadOneFile(files[i], i + 1, files.length);
      if (res.ok) okCount += 1;
      else if (res.aborted) break;
      else showToast(`Failed: ${res.error}`);
    }

    uploadProgressWrap.classList.add('hidden');
    if (okCount > 0) {
      showToast(`Uploaded ${okCount} file${okCount > 1 ? 's' : ''} to Inbox`);
      if (currentRoot === 'inbox') loadList();
      haptic(12);
    } else if (cancelQueue) {
      showToast('Upload cancelled');
    }
  });

  refreshBtn.addEventListener('click', () => {
    loadList();
    haptic(6);
  });

  return {
    open() {
      if (roots.length === 0) loadRoots();
      else loadList();
    },
  };
}
