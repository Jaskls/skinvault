/* ==========================================================================
   JayScript — skin manager
   Static admin: publish switches, manual skin uploads (cover + download link),
   and direct commits to GitHub when the tab is unlocked with an admin key.
   ========================================================================== */
(() => {
  'use strict';

  // Local-only guard: admin must not run on a public website.
  const host = String(location.hostname || '').toLowerCase();
  const allowed = location.protocol === 'file:' || host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (!allowed) {
    document.documentElement.innerHTML = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Access denied</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#071311;color:#e9f7f4;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif"><main style="max-width:560px;padding:32px"><h1 style="margin:0 0 10px;font-size:28px">Access denied</h1><p style="margin:0;color:#9dc7bf">This admin page is local-only and cannot be used from a public site.</p></main></body>';
    throw new Error('Admin blocked on non-local host');
  }

  // Never run inside a frame: another site must not be able to clickjack publishing.
  if (window.top !== window.self) {
    document.body.textContent = 'Open the skin manager in its own tab.';
    return;
  }

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));
  const root = document.documentElement;

  const CATALOG_URL = 'data/catalog.json';
  const AVAIL_URL = 'data/availability.json';
  const CUSTOM_URL = 'data/custom-skins.json';
  const REPO = 'Jaskls/skinvault';
  const BRANCH = 'main';
  const API_ROOT = 'https://api.github.com';
  const TOKEN_KEY = 'sv-admin-token';
  const MAX_COVER = 15 * 1024 * 1024;
  const MAX_PACK = 40 * 1024 * 1024;
  const PACK_EXT = new Set(['zip', '7z', 'rar', 'apk', 'bin', 'skin', 'pak']);
  const PAGE = 80;

  const state = {
    cat: null,
    overrides: {},
    saved: {},
    library: { skins: [], links: {} },
    savedLibrary: '',
    query: '',
    status: 'all',
    hero: 'all',
    limit: PAGE,
    folder: null,
    linkTarget: null,
    cover: { file: null, dataUrl: '', url: '' },
    coverPal: null,
    token: '',
    login: '',
    publishing: false,
    needsDeploy: false,
    pendingAssets: [],
  };

  const BATCH_RARITIES = ['Collector', 'Legend', 'Supreme', 'Grand', 'Epic', 'Starlight', 'Exquisite', 'Deluxe', 'Exceptional', 'Common', 'Skin'];
  const BATCH_OFFLINE_NOTE = 'Open admin with the <b>JayScript Admin</b> desktop shortcut to use batch upload. The local launcher handles MediaFire and SafelinkU safely.';
  const batch = {
    online: false,
    status: null,
    scan: null,
    job: null,
    pollTimer: 0,
    pollBusy: false,
    pollErrors: 0,
    applying: false,
    appliedJobId: '',
  };
  const batchAppliedStore = {
    key: 'sv-batch-applied',
    list() {
      try {
        const raw = JSON.parse(localStorage.getItem(this.key) || '[]');
        return Array.isArray(raw) ? raw : [];
      } catch (error) { return []; }
    },
    has(id) { return this.list().includes(id); },
    add(id) {
      const list = this.list().filter((item) => item !== id);
      list.push(id);
      try { localStorage.setItem(this.key, JSON.stringify(list.slice(-100))); } catch (error) { /* blocked */ }
    },
    remove(id) {
      try { localStorage.setItem(this.key, JSON.stringify(this.list().filter((item) => item !== id))); } catch (error) { /* blocked */ }
    },
  };

  const esc = (value = '') => String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));
  const fmt = (value) => Number(value || 0).toLocaleString('en-US');
  const hex = (value, fallback) => (/^#[0-9a-f]{6}$/i.test(value || '') ? value : fallback);
  const palVars = (pal = {}) => `--a:${hex(pal.accent, '#5fdcc8')};--b:${hex(pal.glow, '#116b5f')};--c:${hex(pal.base, '#07211f')}`;


  const slugify = (value = '') => {
    const ascii = String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return ascii.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'skin';
  };
  const tierFor = (rarity) => {
    if (!rarity || rarity === 'Skin') return null;
    return String(rarity).toLowerCase().replace(/[^a-z0-9]+/g, '');
  };

  const effectiveWith = (skin, overrides) => {
    const override = overrides[skin.id];
    return typeof override === 'boolean' ? override : Boolean(skin.pub);
  };
  const effective = (skin) => effectiveWith(skin, state.overrides);
  const isChanged = (skin) => effectiveWith(skin, state.overrides) !== effectiveWith(skin, state.saved);
  const libraryPayload = () => ({
    updatedAt: state.library.updatedAt || null,
    skins: state.library.skins,
    links: state.library.links,
  });
  const libraryKey = () => JSON.stringify({ skins: state.library.skins, links: state.library.links });
  const overridesKey = (source = state.overrides) => JSON.stringify(
    Object.keys(source).sort().map((id) => [id, source[id]]),
  );

  /* ---------- Theme ---------- */
  const themeButtons = $$('[data-theme-toggle]');
  const setTheme = (theme) => {
    root.dataset.theme = theme;
    try { localStorage.setItem('sv-theme', theme); } catch (err) { /* blocked */ }
    themeButtons.forEach((btn) => {
      btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    });
  };
  setTheme(root.dataset.theme === 'dark' ? 'dark' : 'light');
  themeButtons.forEach((btn) => btn.addEventListener('click', () => {
    setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark');
  }));

  /* ---------- Toast ---------- */
  const toastEl = $('#toast');
  let toastTimer = null;
  const toast = (message) => {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('is-visible'), 3200);
  };

  /* ---------- Tiny IndexedDB store for the folder handle ---------- */
  const idb = {
    _promise: null,
    open() {
      if (this._promise) return this._promise;
      this._promise = new Promise((resolve, reject) => {
        const request = indexedDB.open('skinvault-admin', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('kv');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return this._promise;
    },
    async get(key) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const request = db.transaction('kv').objectStore('kv').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    },
    async set(key, value) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async del(key) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };

  /* ---------- Folder access ---------- */
  const canWriteFolders = () => 'showDirectoryPicker' in window;
  const setFolderUI = (connected) => {
    const label = $('#connectLabel');
    if (label) label.textContent = connected ? 'Folder connected' : 'Connect folder';
    const btn = $('#connectBtn');
    if (btn) btn.classList.toggle('is-connected', connected);
  };

  const connectFolder = async () => {
    if (!canWriteFolders()) {
      toast('Folder saving needs Chrome or Edge. Use Save library to download the JSON instead.');
      return;
    }
    try {
      const handle = await window.showDirectoryPicker({ id: 'skinvault', mode: 'readwrite' });
      if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        toast('Write permission was not granted');
        return;
      }
      state.folder = handle;
      await idb.set('folder', handle).catch(() => {});
      setFolderUI(true);
      toast('Folder connected — edits now save into your project');
    } catch (error) {
      if (error.name !== 'AbortError') toast('Could not open that folder');
    }
  };

  const restoreFolder = async () => {
    if (!canWriteFolders()) return;
    try {
      const handle = await idb.get('folder');
      if (!handle) return;
      if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') {
        state.folder = handle;
        setFolderUI(true);
      }
    } catch (error) { /* ignore */ }
  };

  const writeFile = async (path, text) => {
    if (!state.folder) throw new Error('No folder connected');
    const parts = path.split('/');
    const name = parts.pop();
    let dir = state.folder;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(text);
    await writable.close();
  };

  const writeImage = async (file, id) => {
    if (!state.folder) return null;
    const match = /\.([a-z0-9]+)$/i.exec(file.name || '');
    const ext = (match ? match[1] : 'webp').toLowerCase().replace('jpeg', 'jpg');
    const parts = ['assets', 'art', 'custom'];
    let dir = state.folder;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const name = `${id}.${ext}`;
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(file);
    await writable.close();
    return `assets/art/custom/${name}`;
  };

  const writePack = async (file, id) => {
    if (!state.folder) return null;
    const match = /\.([a-z0-9]+)$/i.exec(file.name || '');
    const ext = (match ? match[1] : 'zip').toLowerCase();
    let dir = state.folder;
    for (const part of ['assets', 'packs']) dir = await dir.getDirectoryHandle(part, { create: true });
    const name = `${id}.${ext}`;
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(file);
    await writable.close();
    return `assets/packs/${name}`;
  };

  /* ---------- Secure GitHub publishing ---------- */
  const tokenStore = {
    get() { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch (error) { return ''; } },
    set(value) {
      try {
        if (value) sessionStorage.setItem(TOKEN_KEY, value);
        else sessionStorage.removeItem(TOKEN_KEY);
      } catch (error) { /* storage blocked */ }
    },
  };

  const safeUrl = (value) => {
    const url = String(value || '').trim();
    if (!url) return '';
    if (/^https:\/\/[^\s]+$/i.test(url)) return url;
    if (/^assets\/[a-z0-9][a-z0-9/_.-]*$/i.test(url)) return url;
    return '';
  };

  const normalizeLink = (raw = {}) => {
    const url = safeUrl(raw.url);
    const gate = safeUrl(raw.gate);
    const out = {};
    if (url) out.url = url;
    if (gate) out.gate = gate;
    return Object.keys(out).length ? out : null;
  };

  const normalizeSkinLinks = (raw = {}) => {
    const zip = normalizeLink(raw.zip || (raw.url || raw.gate ? { url: raw.url, gate: raw.gate, size: raw.size } : {}));
    const v3105 = normalizeLink(raw['3105'] || raw.v3105 || {});
    const out = {};
    if (zip) out.zip = zip;
    if (v3105) out['3105'] = v3105;
    return Object.keys(out).length ? out : null;
  };

  const skinLinkRecord = (id) => normalizeSkinLinks(state.library.links[id] || {});
  const getLink = (id, kind) => (state.library.links[id] || {})[kind] || null;
  const setLinkField = (id, kind, field, value) => {
    const rec = normalizeSkinLinks(state.library.links[id] || {}) || {};
    const entry = { ...(rec[kind] || {}) };
    if (value) entry[field] = value; else delete entry[field];
    const clean = normalizeLink(entry);
    if (clean) rec[kind] = clean; else delete rec[kind];
    const normalized = normalizeSkinLinks(rec);
    if (normalized) state.library.links[id] = normalized;
    else delete state.library.links[id];
    return normalized;
  };
  const linkFor = (skin) => skinLinkRecord(skin.id);

  const setAuthUI = () => {
    const unlocked = Boolean(state.token);
    const button = $('#lockBtn');
    const label = $('#lockLabel');
    if (button) button.classList.toggle('is-connected', unlocked);
    if (label) label.textContent = unlocked ? 'Lock' : 'Unlock';
    if (button) {
      button.title = unlocked
        ? `Signed in as ${state.login || 'admin'} - click to lock`
        : 'Unlock publishing';
    }
  };

  const api = async (path, options = {}, token = state.token) => {
    const res = await fetch(`${API_ROOT}${path}`, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.headers || {}),
      },
    });
    let body = null;
    const text = await res.text();
    if (text) { try { body = JSON.parse(text); } catch (error) { body = null; } }
    const getMiss = (!options.method || options.method === 'GET') && res.status === 404;
    if (!res.ok && !getMiss) {
      throw new Error((body && body.message) || `Request failed (${res.status})`);
    }
    return { status: res.status, body };
  };

  const encodePath = (path) => String(path).split('/').map(encodeURIComponent).join('/');

  const decodeBase64 = (value) => {
    const binary = atob(String(value || '').replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  };

  const blobBase64 = async (blob) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  };

  const ghFile = async (path) => {
    const { status, body } = await api(`/repos/${REPO}/contents/${encodePath(path)}?ref=${BRANCH}`);
    if (status === 404 || !body || !body.sha) return null;
    return { sha: body.sha, text: decodeBase64(body.content) };
  };

  // Every write checks the current blob SHA, so concurrent edits fail loudly
  // instead of silently overwriting someone else's commit.
  const ghPut = async (path, blob, message) => {
    const existing = await ghFile(path);
    const content = await blobBase64(blob);
    const { body } = await api(`/repos/${REPO}/contents/${encodePath(path)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        content,
        branch: BRANCH,
        ...(existing && existing.sha ? { sha: existing.sha } : {}),
      }),
    });
    if (/^assets\/(?:art\/custom|packs)\//.test(path)) {
      if (!state.pendingAssets.includes(path)) state.pendingAssets.push(path);
      state.needsDeploy = true;
    }
    return body;
  };

  const ghDelete = async (path, message) => {
    const existing = await ghFile(path);
    if (!existing) return false;
    await api(`/repos/${REPO}/contents/${encodePath(path)}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, sha: existing.sha, branch: BRANCH }),
    });
    return true;
  };

  const verifyKey = async (token) => {
    const user = await api('/user', {}, token);
    const login = (user.body && user.body.login) || '';
    if (!login) throw new Error('That key was not recognized');
    const repo = await api(`/repos/${REPO}`, {}, token);
    if (repo.status === 404 || !repo.body) throw new Error(`That key cannot see ${REPO}`);
    if (repo.body.permissions && repo.body.permissions.push === false) {
      throw new Error('That key has read-only access. Give it Contents: Read and write.');
    }
    return login;
  };

  const openAuth = (message = '') => {
    const input = $('#authToken');
    if (input) input.value = '';
    const note = $('#authNote');
    if (note) {
      note.textContent = message;
      note.className = `admin-field${message ? ' is-error' : ''}`;
    }
    openDialog($('#authDialog'));
    input?.focus();
  };

  const ensureAuth = () => {
    if (state.token || state.folder) return true;
    openAuth('Unlock first to save your Safelinku links.');
    return false;
  };

  const unlock = async (event) => {
    event.preventDefault();
    const input = $('#authToken');
    const note = $('#authNote');
    const submit = $('#authSubmit');
    const token = (input?.value || '').trim();
    if (!/^(github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,})$/.test(token)) {
      if (note) { note.textContent = 'That does not look like a valid admin key.'; note.className = 'admin-field is-error'; }
      return;
    }
    if (submit) { submit.disabled = true; submit.textContent = 'Checking…'; }
    try {
      const login = await verifyKey(token);
      state.token = token;
      state.login = login;
      tokenStore.set(token);
      setAuthUI();
      closeDialog($('#authDialog'));
      toast(`Unlocked as ${login} — you can publish now`);
    } catch (error) {
      if (note) { note.textContent = error.message; note.className = 'admin-field is-error'; }
    } finally {
      if (submit) { submit.disabled = false; submit.innerHTML = '<svg class="ic"><use href="#icon-lock"/></svg>Unlock'; }
    }
  };

  const restoreKey = async () => {
    state.token = tokenStore.get();
    if (!state.token) { setAuthUI(); return; }
    try {
      const user = await api('/user');
      state.login = (user.body && user.body.login) || '';
      setAuthUI();
    } catch (error) {
      state.token = '';
      state.login = '';
      tokenStore.set('');
      setAuthUI();
    }
  };

  const lock = () => {
    state.token = '';
    state.login = '';
    tokenStore.set('');
    setAuthUI();
    toast('Locked. This tab can no longer publish.');
  };

  /* ---------- Image handling ---------- */
  const toCoverBlob = (file) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 480;
        canvas.height = 780;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#0b1f1d';
        ctx.fillRect(0, 0, 480, 780);
        const scale = Math.max(480 / image.width, 780 / image.height);
        const width = image.width * scale;
        const height = image.height * scale;
        ctx.drawImage(image, (480 - width) / 2, (780 - height) * 0.34, width, height);
        URL.revokeObjectURL(url);
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Could not encode that image'));
        }, 'image/webp', 0.85);
      } catch (error) {
        URL.revokeObjectURL(url);
        reject(error);
      }
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not read that image'));
    };
    image.src = url;
  });

  /* ---------- Palettes ---------- */
  const rgbToHsv = (r, g, b) => {
    const max = Math.max(r, g, b); const min = Math.min(r, g, b); const d = max - min;
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
      if (h < 0) h += 1;
    }
    return [h, max ? d / max : 0, max];
  };
  const hsvToHex = (h, s, v) => {
    let r; let g; let b;
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    switch (i % 6) {
      case 0: r = v; g = t; b = p; break;
      case 1: r = q; g = v; b = p; break;
      case 2: r = p; g = v; b = t; break;
      case 3: r = p; g = q; b = v; break;
      case 4: r = t; g = p; b = v; break;
      default: r = v; g = p; b = q;
    }
    const to = (n) => Math.round(n * 255).toString(16).padStart(2, '0');
    return `#${to(r)}${to(g)}${to(b)}`;
  };
  const paletteFromSource = (src) => new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 56; canvas.height = 56;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 56, 56);
        const { data } = ctx.getImageData(0, 0, 56, 56);
        const bins = new Array(36).fill(0);
        const hues = new Array(36).fill(0);
        const sats = new Array(36).fill(0);
        for (let i = 0; i < data.length; i += 4) {
          const [h, s, v] = rgbToHsv(data[i] / 255, data[i + 1] / 255, data[i + 2] / 255);
          if (s < 0.16 || v < 0.10 || v > 0.97) continue;
          const bin = Math.floor(h * 36) % 36;
          const weight = s * (1 - Math.abs(v - 0.55));
          bins[bin] += weight; hues[bin] += h * weight; sats[bin] += s * weight;
        }
        let h; let s;
        const top = Math.max(...bins);
        if (top <= 0.01) {
          let r = 0; let g = 0; let b = 0;
          for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; }
          const n = data.length / 4;
          const hsv = rgbToHsv(r / n / 255, g / n / 255, b / n / 255);
          h = hsv[0]; s = Math.max(hsv[1], 0.35);
        } else {
          const bin = bins.indexOf(top);
          h = hues[bin] / bins[bin];
          s = Math.min(0.85, sats[bin] / bins[bin] + 0.12);
        }
        const tone = (l) => hsvToHex(h, s, l);
        resolve({ base: tone(0.14), glow: tone(0.33), accent: tone(0.62) });
      } catch (error) { reject(error); }
    };
    img.onerror = reject;
    img.src = src;
  });

  /* ---------- Row markup ---------- */
  const rowHTML = (skin) => {
    const published = effective(skin);
    const changed = isChanged(skin);
    const rec = linkFor(skin) || {};
    const zip = rec.zip;
    const v3105 = rec['3105'];
    const parts = [];
    if (zip) parts.push('ZIP' + (zip.gate ? ' · Safelinku' : ''));
    if (v3105) parts.push('3105' + (v3105.gate ? ' · Safelinku' : ''));
    const packLabel = parts.length ? parts.join(' + ') : 'No file yet';
    return `
    <div class="admin-row${published ? ' is-published' : ''}${changed ? ' is-changed' : ''}${skin.custom ? ' is-custom' : ''}" data-id="${esc(skin.id)}">
      <span class="admin-thumb" style="${palVars(skin.pal)}">
        ${skin.img ? `<img src="${esc(skin.img)}" alt="" width="44" height="58" loading="lazy" decoding="async">` : ''}
      </span>
      <div class="admin-row__name">
        <strong>${esc(skin.name)}</strong>
        <span>${skin.custom ? '<em class="admin-tag">Custom</em> ' : ''}${esc(skin.heroName)} · ${esc(skin.rarity || 'Common')}${skin.release ? ` · ${esc(skin.release)}` : ''}</span>
      </div>
      <div class="admin-row__pack${parts.length ? '' : ' is-missing'}">
        <b>${packLabel}</b>
        <span>${parts.length ? 'link ready' : 'add ZIP / 3105 link'}</span>
        <button class="admin-link-btn" type="button" data-link-edit="${esc(skin.id)}"><svg class="ic"><use href="#icon-link"/></svg>${parts.length ? 'Edit links' : 'Attach links'}</button>
      </div>
      <div class="admin-row__state${published ? ' is-on' : ''}">${published ? 'Live' : 'Hidden'}${changed ? ' *' : ''}</div>
      <div class="admin-row__actions">
        <label class="switch" title="${published ? 'Unpublish this skin' : 'Publish this skin'}">
          <input type="checkbox" data-toggle="${esc(skin.id)}" ${published ? 'checked' : ''} aria-label="Publish ${esc(skin.heroName)} ${esc(skin.name)}">
          <span aria-hidden="true"></span>
        </label>
        ${skin.custom ? `<button class="icon-btn icon-btn--sm" type="button" data-remove="${esc(skin.id)}" title="Remove this custom skin" aria-label="Remove ${esc(skin.name)}"><svg class="ic"><use href="#icon-trash"/></svg></button>` : ''}
      </div>
    </div>`;
  }

  /* ---------- Stats ---------- */
  const updateStats = () => {
    if (!state.cat) return;
    const skins = state.cat.skins;
    const published = skins.filter(effective).length;
    const changed = skins.filter(isChanged).length + (libraryKey() !== state.savedLibrary ? 1 : 0);
    const set = (sel, value) => { const el = $(sel); if (el) el.textContent = value; };
    set('#statTotal', fmt(skins.length));
    set('#statPublished', fmt(published));
    set('#statHidden', fmt(skins.length - published));
    set('#statChanged', fmt(changed));

    const indicator = $('#adminState');
    if (indicator) {
      indicator.classList.toggle('is-dirty', changed > 0);
      const label = indicator.querySelector('span');
      if (label) label.textContent = changed ? `${fmt(changed)} unsaved ${changed === 1 ? 'change' : 'changes'}` : 'All changes saved';
    }
  };

  /* ---------- Filtering ---------- */
  const filtered = () => {
    const q = state.query.trim().toLowerCase();
    return state.cat.skins.filter((skin) => {
      if (state.hero !== 'all' && skin.hero !== state.hero) return false;
      if (q && !`${skin.name} ${skin.heroName} ${skin.rarity || ''}`.toLowerCase().includes(q)) return false;
      if (state.status === 'published' && !effective(skin)) return false;
      if (state.status === 'hidden' && effective(skin)) return false;
      if (state.status === 'changed' && !isChanged(skin)) return false;
      return true;
    });
  };

  const render = (append = false) => {
    const list = filtered();
    const shown = Math.min(state.limit, list.length);
    const container = $('#adminList');
    if (!container) return;

    if (!append) container.innerHTML = '';
    const existing = append ? container.childElementCount : 0;
    if (shown > existing) {
      container.insertAdjacentHTML('beforeend', list.slice(existing, shown).map(rowHTML).join(''));
    }
    if (!list.length) {
      container.innerHTML = '<p class="admin-empty">No skins match those filters.</p>';
    }
    container.setAttribute('aria-busy', 'false');

    const counter = $('#adminCount');
    if (counter) {
      counter.textContent = `${fmt(shown)} of ${fmt(list.length)} skins shown · click a switch to publish or hide`;
    }
    const more = $('#adminMore');
    if (more) more.hidden = shown >= list.length;
  };

  /* ---------- Saving ---------- */
  const manifest = () => JSON.stringify({
    downloadsEnabled: false,
    updatedAt: new Date().toISOString(),
    overrides: Object.keys(state.overrides).sort().reduce((out, id) => {
      out[id] = state.overrides[id];
      return out;
    }, {}),
  }, null, 2);

  const download = (name, text) => {
    const blob = new Blob([`${text}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  let saveTimer = null;

  const setPublishing = (on) => {
    const button = $('#saveBtn');
    if (!button) return;
    button.disabled = on;
    button.textContent = on ? 'Publishing…' : 'Save library';
  };

  const deployLive = async (files = {}) => {
    const payload = { ...files };
    if (state.pendingAssets.length) payload.assets = state.pendingAssets.slice();
    return localFetch('/api/site/deploy', { method: 'POST', body: payload });
  };

  const publishRemote = async ({ silent = false } = {}) => {
    const availDirty = overridesKey() !== overridesKey(state.saved);
    const customDirty = libraryKey() !== state.savedLibrary;
    const availText = availDirty ? `${manifest()}\n` : '';
    const customText = customDirty ? `${JSON.stringify(libraryPayload(), null, 2)}\n` : '';
    if (availDirty) {
      const avail = new Blob([availText], { type: 'application/json' });
      await ghPut('data/availability.json', avail, 'chore: update publish state');
      state.needsDeploy = true;
    }
    if (customDirty) {
      const custom = new Blob([customText], { type: 'application/json' });
      await ghPut('data/custom-skins.json', custom, 'chore: update custom skins');
      state.needsDeploy = true;
    }
    state.saved = { ...state.overrides };
    state.savedLibrary = libraryKey();
    updateStats();
    if (!state.needsDeploy) {
      if (!silent) toast('Everything was already up to date');
      return true;
    }
    try {
      await deployLive({
        ...(availText ? { availability: availText } : {}),
        ...(customText ? { custom: customText } : {}),
      });
      state.needsDeploy = false;
      state.pendingAssets = [];
      if (!silent) toast('Published - live site updated');
    } catch (error) {
      toast(`Saved to GitHub, but the live site did not update: ${error.message}`);
    }
    return true;
  };

  const saveAll = async ({ silent = false } = {}) => {
    if (state.publishing) return false;
    if (!ensureAuth()) return false;
    state.library.updatedAt = new Date().toISOString();
    const avail = manifest();
    const custom = JSON.stringify(libraryPayload(), null, 2);
    if (state.token) {
      state.publishing = true;
      setPublishing(true);
      try {
        await publishRemote({ silent });
        return true;
      } catch (error) {
        toast(`Publish failed: ${error.message}`);
        return false;
      } finally {
        state.publishing = false;
        setPublishing(false);
      }
    }
    if (state.folder) {
      try {
        await writeFile('data/availability.json', avail);
        await writeFile('data/custom-skins.json', custom);
        state.saved = { ...state.overrides };
        state.savedLibrary = libraryKey();
        updateStats();
        if (!silent) toast('Saved availability.json + custom-skins.json');
        return true;
      } catch (error) {
        toast(`Save failed: ${error.message}`);
        return false;
      }
    }
    download('availability.json', avail);
    window.setTimeout(() => download('custom-skins.json', custom), 400);
    state.saved = { ...state.overrides };
    state.savedLibrary = libraryKey();
    updateStats();
    toast('Downloaded both JSON files — replace them inside data/');
    return true;
  };

  const autoSave = () => {
    if (!state.token && !state.folder) { updateStats(); return; }
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => saveAll({ silent: true }), 350);
  };

  /* ---------- Dialogs ---------- */
  const openDialog = (dialog) => {
    if (!dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  };
  const closeDialog = (dialog) => {
    if (!dialog) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  };

  /* ---------- Add skin ---------- */
  const resetAddForm = () => {
    const form = $('#addForm');
    form?.reset();
    state.cover = { file: null, dataUrl: '', url: '' };
    state.coverPal = null;
    const preview = $('#addCoverPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
    $('#addCoverEmpty')?.removeAttribute('hidden');
    $('#addCoverUrl').value = '';
    ['#addZipUrl','#addZipGate','#addZipSize','#add3105Url','#add3105Gate','#add3105Size'].forEach((id) => { const el = $(id); if (el) el.value = ''; });
    const pub = $('#addPublished'); if (pub) pub.checked = false;
    $('#addNote').textContent = state.token
      ? 'Ready to publish.'
      : state.folder
        ? 'Saves to your connected project folder.'
        : 'Unlock first to publish.';
    const hero = $('#addHero');
    if (hero && !hero.value) hero.value = state.cat?.heroes[0]?.id || '';
  };

  const showCoverPreview = async (src) => {
    const preview = $('#addCoverPreview');
    if (!preview) return;
    preview.src = src;
    preview.hidden = false;
    $('#addCoverEmpty')?.setAttribute('hidden', '');
    try { state.coverPal = await paletteFromSource(src); } catch (error) { state.coverPal = null; }
  };

  const addSkin = async (event) => {
    event.preventDefault();
    if (!state.cat) return;
    const heroId = $('#addHero').value;
    const hero = state.cat.heroes.find((entry) => entry.id === heroId);
    const name = $('#addName').value.trim();
    const rarity = $('#addRarity').value;
    const release = $('#addRelease').value || null;
    let zipUrl = ($('#addZipUrl')?.value || '').trim();
    let zipGate = ($('#addZipGate')?.value || '').trim();
    let v3105Url = ($('#add3105Url')?.value || '').trim();
    let v3105Gate = ($('#add3105Gate')?.value || '').trim();
    const packFile = $('#addPackFile').files?.[0] || null;
    const published = Boolean($('#addPublished')?.checked);

    if (!hero || !name) { toast('Pick a hero and give the skin a name'); return; }
    if (!ensureAuth()) return;
    if (state.cover.file) {
      if (!/^image\/(png|jpe?g|webp|avif)$/i.test(state.cover.file.type)) {
        toast('Cover must be a PNG, JPG, WebP or AVIF image');
        return;
      }
      if (state.cover.file.size > MAX_COVER) {
        toast('Cover is too large - keep it under 15 MB');
        return;
      }
    }

    const readLink = (url, gate, label) => {
      const cleanUrl = url ? safeUrl(url) : '';
      if (url && !cleanUrl) { toast(`${label} direct link must start with https://`); return null; }
      const cleanGate = gate ? safeUrl(gate) : '';
      if (gate && (!cleanGate || !/^https:\/\//i.test(cleanGate))) { toast(`${label} Safelinku link must start with https://`); return null; }
      return { url: cleanUrl, gate: cleanGate };
    };
    const zip = readLink(zipUrl, zipGate, 'ZIP');
    if (!zip) return;
    const v3105 = readLink(v3105Url, v3105Gate, '3105');
    if (!v3105) return;
    zipUrl = zip.url; zipGate = zip.gate;
    v3105Url = v3105.url; v3105Gate = v3105.gate;

    if (packFile) {
      const ext = (packFile.name.split('.').pop() || '').toLowerCase();
      if (!PACK_EXT.has(ext)) {
        toast('Pack must be a .zip, .7z, .rar, .apk, .bin, .skin or .pak file');
        return;
      }
      if (packFile.size > MAX_PACK) {
        toast('Pack is over 40 MB - host it elsewhere and paste the link instead');
        return;
      }
    }

    if (!zipUrl && !zipGate && !v3105Url && !v3105Gate && !packFile) {
      toast('Paste a Safelinku link for ZIP or 3105 (or both)');
      return;
    }

    let id = `custom-${hero.id}-${slugify(name)}`;
    let n = 2;
    const taken = new Set(state.cat.skins.map((skin) => skin.id));
    while (taken.has(id)) { id = `custom-${hero.id}-${slugify(name)}-${n}`; n += 1; }

    const submit = $('#addSubmit');
    if (submit) submit.disabled = true;
    try {
      const coverBlob = state.cover.file ? await toCoverBlob(state.cover.file) : null;

      if (packFile) {
        const ext = (packFile.name.split('.').pop() || 'zip').toLowerCase();
        if (state.token) {
          await ghPut(`assets/packs/${id}.${ext}`, packFile, `feat: add ${hero.name} - ${name} pack`);
          zipUrl = zipUrl || `assets/packs/${id}.${ext}`;
        } else if (state.folder) {
          const saved = await writePack(packFile, id);
          zipUrl = zipUrl || saved || zipUrl;
        }
      }

      let img = hero.img || null;
      if (coverBlob && state.token) {
        img = `assets/art/custom/${id}.webp`;
        await ghPut(img, coverBlob, `feat: add ${hero.name} - ${name} cover`);
      } else if (coverBlob && state.folder) {
        img = await writeImage(new File([coverBlob], `${id}.webp`, { type: 'image/webp' }), id);
      } else if (state.cover.dataUrl) {
        img = state.cover.dataUrl;
      } else if (state.cover.url) {
        img = state.cover.url;
      }

      const links = normalizeSkinLinks({
        zip: { url: zipUrl, gate: zipGate },
        '3105': { url: v3105Url, gate: v3105Gate },
      });

      const entry = {
        id,
        hero: hero.id,
        heroName: hero.name,
        name,
        rarity,
        tier: tierFor(rarity),
        release,
        img,
        pal: state.coverPal || hero.pal,
        pub: published,
        file: links?.zip?.url || links?.['3105']?.url || null,
        links: links || null,
        custom: true,
        addedAt: new Date().toISOString(),
      };

      state.library.skins.push(entry);
      state.cat.skins.unshift(entry);
      if (links) state.library.links[id] = links;
      else delete state.library.links[id];

      updateStats();
      render();
      let saved = false;
      if (state.token || state.folder) saved = await saveAll({ silent: true });
      closeDialog($('#addDialog'));
      resetAddForm();
      if (state.token) {
        if (saved && !state.needsDeploy) toast(`${name} published live`);
        else if (!saved) toast(`${name} added - publish failed, try Save`);
      } else {
        toast(state.folder
          ? `${name} added and saved to the project folder`
          : `${name} added - unlock to publish`);
      }
    } catch (error) {
      toast(`Could not add the skin: ${error.message}`);
    } finally {
      if (submit) submit.disabled = false;
    }
  };

  /* ---------- Link dialog ---------- */
  const openLinkDialog = (id) => {
    const skin = state.cat?.skins.find((entry) => entry.id === id);
    if (!skin) return;
    if (!ensureAuth()) return;
    state.linkTarget = id;
    const rec = linkFor(skin) || {};
    const zip = rec.zip || {};
    const v3105 = rec['3105'] || {};
    $('#linkSubject').textContent = `${skin.heroName} - ${skin.name}`;
    $('#linkZipUrl').value = zip.url || '';
    $('#linkZipGate').value = zip.gate || '';

    $('#link3105Url').value = v3105.url || '';
    $('#link3105Gate').value = v3105.gate || '';

    openDialog($('#linkDialog'));
    $('#linkZipGate')?.focus();
  };

  const saveLink = (event) => {
    event.preventDefault();
    const id = state.linkTarget;
    if (!id) return;
    if (!ensureAuth()) return;

    const read = (prefix, label) => {
      const rawUrl = ($(`#${prefix}Url`)?.value || '').trim();
      const rawGate = ($(`#${prefix}Gate`)?.value || '').trim();
      const url = safeUrl(rawUrl);
      if (rawUrl && !url) { toast(`${label} direct link must start with https:// or assets/`); return null; }
      const gate = safeUrl(rawGate);
      if (rawGate && (!gate || !/^https:\/\//i.test(gate))) { toast(`${label} Safelinku link must start with https://`); return null; }
      return { url: url || '', gate: gate || '' };
    };

    const zip = read('linkZip', 'ZIP');
    if (!zip) return;
    const v3105 = read('link3105', '3105');
    if (!v3105) return;

    const links = normalizeSkinLinks({ zip, '3105': v3105 });
    if (links) state.library.links[id] = links;
    else delete state.library.links[id];

    const skin = state.cat.skins.find((entry) => entry.id === id);
    const lib = state.library.skins.find((entry) => entry.id === id);
    const primaryUrl = links?.zip?.url || links?.['3105']?.url || null;
    const primaryGate = links?.zip?.gate || links?.['3105']?.gate || null;
    if (skin) {
      skin.file = primaryUrl;
      skin.gate = primaryGate;
      skin.links = links || null;
    }
    if (lib) {
      lib.file = primaryUrl;
      lib.gate = primaryGate;
      lib.links = links || null;
    }

    closeDialog($('#linkDialog'));
    updateStats();
    render();
    autoSave();
    toast(links ? 'Download links saved' : 'Download links removed');
  };

  /* ---------- Batch upload (local launcher API) ---------- */
  const localToken = () => {
    const meta = document.querySelector('meta[name="jayscript-local-token"]');
    return meta ? (meta.getAttribute('content') || '') : '';
  };

  const localFetch = async (path, options = {}) => {
    const key = localToken();
    if (!key) throw new Error('Open admin with the JayScript Admin desktop shortcut to use local admin tools.');
    const init = {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: {
        'X-JayScript-Key': key,
        Accept: 'application/json',
      },
    };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch (error) {
      throw new Error('Could not reach the local admin service. Open admin from the JayScript Admin shortcut.');
    }
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch (error) { data = null; } }
    if (!res.ok || !data || data.ok === false) {
      const message = (data && data.error) || (res.status === 403
        ? 'Local admin key is missing or expired. Reload this page from the JayScript Admin shortcut.'
        : `Local service error (${res.status})`);
      throw new Error(message);
    }
    return data;
  };

  const localBlob = async (path) => {
    const key = localToken();
    if (!key) throw new Error('Local admin key is missing. Reload from the desktop shortcut.');
    let res;
    try {
      res = await fetch(path, {
        cache: 'no-store',
        headers: { 'X-JayScript-Key': key },
      });
    } catch (error) {
      throw new Error('Could not reach the local batch service.');
    }
    if (!res.ok) throw new Error(`Could not read cover image (${res.status})`);
    return res.blob();
  };

  const batchActive = (job) => Boolean(job && (job.status === 'queued' || job.status === 'running'));
  const batchCustomId = (heroId, name) => (
    `custom-${slugify(heroId || 'hero').slice(0, 22)}-${slugify(name || 'skin').slice(0, 38)}`
  );

  const setBatchOffline = (message = '') => {
    batch.online = false;
    const note = $('#batchLocalNote');
    if (note) {
      note.hidden = false;
      if (message) note.textContent = message;
      else note.innerHTML = BATCH_OFFLINE_NOTE;
    }
    const status = $('#batchCredStatus');
    if (status) {
      status.textContent = 'Launcher offline';
      status.className = 'batch-cred-status is-bad';
    }
    ['#batchCredSave', '#batchCredClear', '#batchBrowse', '#batchScanBtn', '#batchStartBtn'].forEach((sel) => {
      const el = $(sel);
      if (el) el.disabled = true;
    });
  };

  const renderBatchCredentials = (cred = {}) => {
    const sl = Boolean(cred.safelinku);
    const mf = Boolean(cred.mediafire);
    const status = $('#batchCredStatus');
    if (status) {
      if (sl && mf) {
        status.textContent = 'Saved for this Windows user';
        status.className = 'batch-cred-status is-ok';
      } else {
        const missing = [];
        if (!sl) missing.push('SafelinkU token');
        if (!mf) missing.push('MediaFire details');
        status.textContent = `Missing: ${missing.join(' + ')}`;
        status.className = 'batch-cred-status is-warn';
      }
    }
    const details = $('#batchCredDetails');
    if (details) details.open = !(sl && mf);
    const setPlaceholder = (sel, saved, emptyText) => {
      const el = $(sel);
      if (el) el.placeholder = saved ? 'Saved - leave blank to keep' : emptyText;
    };
    setPlaceholder('#batchSlToken', sl, 'Paste SafelinkU API token');
    setPlaceholder('#batchMfPassword', mf, 'MediaFire password');
    setPlaceholder('#batchMfAppId', mf, 'Application ID');
    setPlaceholder('#batchMfApiKey', mf, 'API key');
    const email = $('#batchMfEmail');
    if (email) {
      email.placeholder = cred.mediafireEmail || 'you@example.com';
      if (!email.value && cred.mediafireEmail) email.value = cred.mediafireEmail;
    }
  };

  const updateBatchScanControls = () => {
    const start = $('#batchStartBtn');
    if (!start) return;
    const running = batchActive(batch.job);
    start.disabled = !batch.online || running || !batch.scan || !(batch.scan.entries || []).length;
  };

  const heroOptionsHTML = (selected) => {
    const heroes = (state.cat?.heroes || []).slice().sort((a, b) => a.name.localeCompare(b.name));
    const options = ['<option value="">Choose hero...</option>'];
    heroes.forEach((hero) => {
      options.push(`<option value="${esc(hero.id)}"${hero.id === selected ? ' selected' : ''}>${esc(hero.name)}</option>`);
    });
    return options.join('');
  };

  const rarityOptionsHTML = (selected) => {
    const value = BATCH_RARITIES.includes(selected) ? selected : 'Skin';
    return BATCH_RARITIES.map((rarity) => (
      `<option value="${esc(rarity)}"${rarity === value ? ' selected' : ''}>${esc(rarity === 'Skin' ? 'Skin (no tier)' : rarity)}</option>`
    )).join('');
  };

  const updateBatchReady = () => {
    if (!batch.scan) return;
    const entries = batch.scan.entries || [];
    const ready = entries.filter((entry) => entry.hero && String(entry.name || '').trim()).length;
    const badge = $('#batchScanReady');
    if (badge) {
      badge.textContent = entries.length ? `${ready} of ${entries.length} ready` : 'Nothing found';
      badge.className = `batch-badge ${entries.length && ready === entries.length ? 'is-ok' : 'is-warn'}`;
    }
    const summary = $('#batchScanSummary');
    if (summary) {
      summary.textContent = `${entries.length} ${entries.length === 1 ? 'skin' : 'skins'} found${batch.scan.usesManifest ? ' from batch.json' : ''}${entries.length ? ' - edit any missing hero or name before uploading.' : '.'}`;
    }
    updateBatchScanControls();
  };

  const batchWarningText = (warnings = []) => warnings.filter((warning) => (
    !/^choose a hero$/i.test(warning) && !/^add a skin name$/i.test(warning)
  ));

  const renderBatchScan = () => {
    const scan = batch.scan;
    const wrap = $('#batchScanWrap');
    const list = $('#batchEntries');
    const warningsEl = $('#batchScanWarnings');
    if (!scan || !wrap || !list) return;
    wrap.hidden = false;
    const warnings = scan.warnings || [];
    if (warningsEl) {
      warningsEl.hidden = !warnings.length;
      warningsEl.innerHTML = warnings.length
        ? `<ul>${warnings.map((warning) => `<li>${esc(warning)}</li>`).join('')}</ul>`
        : '';
    }
    list.innerHTML = (scan.entries || []).map((entry, index) => {
      const files = [entry.autoZip ? 'auto ZIP from 3105' : (entry.zipName || entry.zip), entry.v3105Name || entry['3105'], entry.coverName ? `cover ${entry.coverName}` : '']
        .filter(Boolean)
        .map(esc)
        .join(' + ');
      if (entry.mode === 'existing') {
        const extra = batchWarningText(entry.warnings || []);
        return `
          <div class="batch-entry is-existing" data-batch-index="${index}">
            <div class="batch-entry__top">
              <span class="batch-badge is-ok">Catalog skin</span>
              <strong>${esc(entry.heroName)} - ${esc(entry.name)}</strong>
            </div>
            <p class="batch-entry__note">${esc(entry.rarity || 'Skin')}${entry.release ? ` · ${esc(entry.release)}` : ''} · links attach to this existing skin.${entry.coverName ? ' Catalog art is kept.' : ''}</p>
            <p class="batch-entry__files">${files}</p>
            ${extra.length ? `<p class="batch-entry__warn" data-batch-warn>${esc(extra.join(' · '))}</p>` : ''}
          </div>`;
      }
      const missing = !entry.hero || !String(entry.name || '').trim();
      const extra = batchWarningText(entry.warnings || []);
      const release = /^\d{4}-\d{2}/.test(entry.release || '') ? entry.release.slice(0, 7) : '';
      return `
        <div class="batch-entry${missing ? ' is-invalid' : ''}" data-batch-index="${index}">
          <div class="batch-entry__top">
            <span class="batch-badge ${entry.hero ? 'is-ok' : 'is-warn'}">New skin</span>
            <span class="batch-entry__files">${files}</span>
          </div>
          <div class="batch-entry__fields">
            <label class="admin-field">
              <span>Hero</span>
              <select class="admin-input" data-batch-field="hero">${heroOptionsHTML(entry.hero || '')}</select>
            </label>
            <label class="admin-field">
              <span>Skin name</span>
              <input class="admin-input" type="text" maxlength="80" data-batch-field="name" value="${esc(entry.name || '')}" placeholder="Skin name">
            </label>
            <label class="admin-field">
              <span>Rarity</span>
              <select class="admin-input" data-batch-field="rarity">${rarityOptionsHTML(entry.rarity || 'Skin')}</select>
            </label>
            <label class="admin-field">
              <span>Release</span>
              <input class="admin-input" type="month" data-batch-field="release" value="${esc(release)}">
            </label>
          </div>
          ${extra.length ? `<p class="batch-entry__warn" data-batch-warn>${esc(extra.join(' · '))}</p>` : ''}
        </div>`;
    }).join('');
    updateBatchReady();
  };

  const updateBatchEntry = (index, field, value) => {
    const entry = batch.scan?.entries?.[index];
    if (!entry || entry.mode === 'existing') return;
    if (field === 'hero') {
      const hero = state.cat?.heroes.find((h) => h.id === value);
      entry.hero = hero ? hero.id : null;
      entry.heroName = hero ? hero.name : '';
      entry.warnings = (entry.warnings || []).filter((warning) => !/hero/i.test(warning));
      if (hero) {
        entry.pal = entry.pal || hero.pal || null;
        entry.customId = batchCustomId(hero.id, entry.name || 'skin');
      } else {
        entry.customId = null;
      }
    } else if (field === 'name') {
      entry.name = value;
      entry.warnings = (entry.warnings || []).filter((warning) => !/name/i.test(warning));
      entry.customId = entry.hero ? batchCustomId(entry.hero, value || 'skin') : null;
    } else if (field === 'rarity') {
      entry.rarity = value || 'Skin';
    } else if (field === 'release') {
      entry.release = value || null;
    }
    const row = document.querySelector(`.batch-entry[data-batch-index="${index}"]`);
    if (row) {
      const valid = Boolean(entry.hero && String(entry.name || '').trim());
      row.classList.toggle('is-invalid', !valid);
      const badge = row.querySelector('.batch-badge');
      if (badge) badge.className = `batch-badge ${entry.hero ? 'is-ok' : 'is-warn'}`;
      const warnEl = row.querySelector('[data-batch-warn]');
      if (warnEl) {
        const extra = batchWarningText(entry.warnings || []);
        if (extra.length) warnEl.textContent = extra.join(' · ');
        else warnEl.remove();
      }
    }
    updateBatchReady();
  };

  const refreshBatchStatus = async ({ loadLatest = true } = {}) => {
    if (!localToken()) { setBatchOffline(); return false; }
    try {
      const payload = await localFetch('/api/batch/status');
      batch.online = true;
      batch.status = payload;
      const note = $('#batchLocalNote');
      if (note) note.hidden = true;
      renderBatchCredentials(payload.credentials || {});
      const folderInput = $('#batchFolder');
      if (folderInput && !folderInput.value && payload.hasDefaultFolder && payload.defaultFolder) {
        folderInput.value = payload.defaultFolder;
      }
      ['#batchCredSave', '#batchCredClear', '#batchBrowse', '#batchScanBtn'].forEach((sel) => {
        const el = $(sel);
        if (el) el.disabled = false;
      });
      updateBatchScanControls();
      if (loadLatest && !batch.job && payload.latestJobId) {
        try {
          const res = await localFetch(`/api/batch/jobs/${encodeURIComponent(payload.latestJobId)}`);
          batch.job = res.job;
          batch.appliedJobId = batchAppliedStore.has(res.job.id) ? res.job.id : '';
          renderBatchJob();
          if (batchActive(res.job)) startBatchPolling(res.job.id);
        } catch (error) { /* old job is gone; ignore */ }
      }
      return true;
    } catch (error) {
      setBatchOffline(error.message);
      return false;
    }
  };

  const openBatch = async () => {
    openDialog($('#batchDialog'));
    if (!localToken()) { setBatchOffline(); return; }
    await refreshBatchStatus();
  };

  const saveBatchCredentials = async () => {
    const values = {
      safelinkuToken: ($('#batchSlToken')?.value || '').trim(),
      mediafireEmail: ($('#batchMfEmail')?.value || '').trim(),
      mediafirePassword: ($('#batchMfPassword')?.value || '').trim(),
      mediafireAppId: ($('#batchMfAppId')?.value || '').trim(),
      mediafireApiKey: ($('#batchMfApiKey')?.value || '').trim(),
    };
    const payload = {};
    Object.entries(values).forEach(([key, value]) => { if (value) payload[key] = value; });
    if (!Object.keys(payload).length) { toast('Fill in the API fields you want to save'); return; }
    const button = $('#batchCredSave');
    if (button) { button.disabled = true; button.textContent = 'Saving...'; }
    try {
      const res = await localFetch('/api/batch/config', { method: 'POST', body: payload });
      batch.status = { ...(batch.status || {}), credentials: res.credentials };
      renderBatchCredentials(res.credentials || {});
      ['#batchSlToken', '#batchMfPassword', '#batchMfApiKey'].forEach((sel) => {
        const el = $(sel);
        if (el) el.value = '';
      });
      const cred = res.credentials || {};
      toast(cred.safelinku && cred.mediafire
        ? 'API credentials saved encrypted for this Windows user'
        : 'Saved - some API credentials are still missing');
    } catch (error) {
      toast(error.message);
    } finally {
      if (button) { button.textContent = 'Save credentials'; button.disabled = !batch.online; }
    }
  };

  const clearBatchCredentials = async () => {
    if (!window.confirm('Forget the saved SafelinkU and MediaFire credentials on this PC?')) return;
    const button = $('#batchCredClear');
    if (button) button.disabled = true;
    try {
      const res = await localFetch('/api/batch/config', { method: 'POST', body: { clear: true } });
      batch.status = { ...(batch.status || {}), credentials: res.credentials };
      ['#batchSlToken', '#batchMfEmail', '#batchMfPassword', '#batchMfAppId', '#batchMfApiKey'].forEach((sel) => {
        const el = $(sel);
        if (el) el.value = '';
      });
      renderBatchCredentials(res.credentials || {});
      toast('Saved API credentials removed');
    } catch (error) {
      toast(error.message);
    } finally {
      if (button) button.disabled = !batch.online;
    }
  };

  const runBatchScan = async () => {
    const folder = ($('#batchFolder')?.value || '').trim();
    if (!folder) { toast('Enter or browse to a folder with 3105 files (ZIP + 3105 or batch.json)'); return; }
    const button = $('#batchScanBtn');
    if (button) { button.disabled = true; button.textContent = 'Scanning...'; }
    try {
      const payload = await localFetch('/api/batch/scan', { method: 'POST', body: { folder } });
      batch.scan = payload;
      renderBatchScan();
      toast(`${payload.entries.length} ${payload.entries.length === 1 ? 'skin' : 'skins'} found`);
    } catch (error) {
      toast(error.message);
    } finally {
      if (button) { button.textContent = 'Scan folder'; button.disabled = !batch.online; }
      updateBatchScanControls();
    }
  };

  const browseBatchFolder = async () => {
    const button = $('#batchBrowse');
    if (button) button.disabled = true;
    try {
      const payload = await localFetch('/api/batch/pick-folder', { method: 'POST' });
      if (!payload.cancelled && payload.path) {
        const input = $('#batchFolder');
        if (input) input.value = payload.path;
        await runBatchScan();
      }
    } catch (error) {
      toast(error.message);
    } finally {
      if (button) button.disabled = !batch.online;
    }
  };

  const startBatchJob = async () => {
    if (!batch.scan || !(batch.scan.entries || []).length) { toast('Scan a folder first'); return; }
    const entries = batch.scan.entries;
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry.hero || !String(entry.name || '').trim()) {
        toast(`Row ${index + 1}: choose a hero and skin name`);
        const row = document.querySelector(`.batch-entry[data-batch-index="${index}"]`);
        row?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        row?.querySelector(entry.hero ? '[data-batch-field="name"]' : '[data-batch-field="hero"]')?.focus();
        return;
      }
    }
    const cred = batch.status?.credentials || {};
    if (!cred.safelinku || !cred.mediafire) {
      const details = $('#batchCredDetails');
      if (details) details.open = true;
      details?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      toast('Save SafelinkU and MediaFire API credentials first');
      return;
    }
    const payloadEntries = entries.map((entry) => ({
      key: entry.key,
      mode: entry.mode,
      targetId: entry.targetId || null,
      customId: entry.mode === 'custom' ? entry.customId : null,
      hero: entry.hero,
      heroName: entry.heroName || '',
      name: String(entry.name || '').trim(),
      rarity: entry.rarity || 'Skin',
      release: entry.release || null,
      zip: entry.zip || null,
      autoZip: Boolean(entry.autoZip),
      '3105': entry['3105'],
      cover: entry.cover || null,
    }));
    const button = $('#batchStartBtn');
    if (button) { button.disabled = true; button.textContent = 'Starting...'; }
    try {
      const res = await localFetch('/api/batch/jobs', {
        method: 'POST',
        body: { folder: batch.scan.folder, entries: payloadEntries },
      });
      batch.job = res.job;
      batch.appliedJobId = '';
      renderBatchJob();
      startBatchPolling(res.job.id);
      $('#batchProgressWrap')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      toast('Batch started - uploading to MediaFire and creating SafelinkU links');
    } catch (error) {
      toast(error.message);
    } finally {
      if (button) button.innerHTML = '<svg class="ic"><use href="#icon-upload"/></svg>Upload &amp; create links';
      updateBatchScanControls();
    }
  };

  const startBatchPolling = (jobId) => {
    window.clearTimeout(batch.pollTimer);
    batch.pollErrors = 0;
    const tick = async () => {
      if (batch.pollBusy) {
        batch.pollTimer = window.setTimeout(tick, 900);
        return;
      }
      batch.pollBusy = true;
      try {
        const res = await localFetch(`/api/batch/jobs/${encodeURIComponent(jobId)}`);
        batch.pollErrors = 0;
        batch.job = res.job;
        renderBatchJob();
        if (batchActive(res.job)) {
          batch.pollBusy = false;
          batch.pollTimer = window.setTimeout(tick, 900);
          return;
        }
        if (res.job.status === 'done') toast('Batch upload finished');
        else if (res.job.status === 'failed') toast(res.job.error || 'Batch upload needs attention');
        refreshBatchStatus({ loadLatest: false }).catch(() => {});
      } catch (error) {
        batch.pollErrors += 1;
        if (batch.pollErrors > 5 || /not found/i.test(error.message)) {
          batch.pollBusy = false;
          toast(error.message);
          return;
        }
        batch.pollBusy = false;
        batch.pollTimer = window.setTimeout(tick, 2500);
        return;
      }
      batch.pollBusy = false;
    };
    tick();
  };

  const renderBatchJob = () => {
    const job = batch.job;
    const wrap = $('#batchProgressWrap');
    if (!job || !wrap) return;
    wrap.hidden = false;
    const entries = Array.isArray(job.entries) ? job.entries : [];
    const total = entries.length;
    const done = entries.filter((entry) => entry.status === 'done').length;
    const failed = entries.filter((entry) => entry.status === 'failed').length;
    const pending = entries.filter((entry) => entry.status === 'pending').length;
    const running = entries.filter((entry) => entry.status === 'running').length;
    const active = batchActive(job);

    const badge = $('#batchJobBadge');
    if (badge) {
      const map = {
        queued: ['Queued', ''],
        running: ['Uploading', 'is-running'],
        done: ['Complete', 'is-ok'],
        failed: ['Needs attention', 'is-bad'],
        interrupted: ['Interrupted', 'is-warn'],
      };
      const [label, cls] = map[job.status] || [String(job.status || 'Status'), ''];
      badge.textContent = label;
      badge.className = `batch-badge ${cls}`.trim();
    }
    const summary = $('#batchJobSummary');
    if (summary) {
      const bits = [`${done} of ${total} complete`];
      if (failed) bits.push(`${failed} failed`);
      if (pending) bits.push(`${pending} waiting`);
      if (running) bits.push(`${running} running`);
      summary.textContent = bits.join(' · ');
    }
    const bar = $('#batchProgressBar');
    if (bar) {
      const pct = total ? Math.round(((done + failed) / total) * 100) : 0;
      bar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    }
    const errorEl = $('#batchJobError');
    if (errorEl) {
      errorEl.hidden = !job.error;
      errorEl.textContent = job.error || '';
    }
    const list = $('#batchJobEntries');
    if (list) {
      list.innerHTML = entries.map((entry) => {
        const status = entry.status || 'pending';
        const title = `${entry.heroName || entry.hero || ''} ${entry.name || entry.key || ''}`.trim();
        const detail = status === 'failed'
          ? (entry.error || 'Upload failed')
          : status === 'running'
            ? (entry.stage || 'Working...')
            : status === 'done'
              ? 'MediaFire files uploaded and SafelinkU links created'
              : 'Waiting to start';
        const links = [];
        if (status === 'done' && entry.links) {
          ['zip', '3105'].forEach((kind) => {
            const gate = entry.links?.[kind]?.gate;
            if (/^https:\/\//i.test(gate || '')) {
              links.push(`<a href="${esc(gate)}" target="_blank" rel="noopener noreferrer">${kind === 'zip' ? 'ZIP' : '3105'} link <svg class="ic"><use href="#icon-arrow-up-right"/></svg></a>`);
            }
          });
        }
        const mark = status === 'done' ? '&#10003;' : status === 'failed' ? '!' : '';
        return `
          <div class="batch-job is-${esc(status)}">
            <span class="batch-job__dot" aria-hidden="true">${mark}</span>
            <div class="batch-job__main">
              <strong>${esc(title || 'Untitled skin')} <em class="batch-job__tag">${entry.mode === 'existing' ? 'Catalog' : 'New'}</em></strong>
              <span>${esc(detail)}</span>
            </div>
            <div class="batch-job__links">${links.join('')}</div>
          </div>`;
      }).join('');
    }
    const retryBtn = $('#batchRetryBtn');
    if (retryBtn) {
      retryBtn.hidden = !(!active && (failed > 0 || pending > 0));
      retryBtn.disabled = !batch.online;
    }
    const applyBtn = $('#batchApplyBtn');
    if (applyBtn) {
      const ready = entries.filter((entry) => entry.status === 'done' && entry.links && (entry.links.zip || entry.links['3105'])).length;
      const applied = batch.appliedJobId === job.id;
      applyBtn.hidden = !(!active && ready > 0);
      applyBtn.disabled = applied || batch.applying || !batch.online;
      applyBtn.textContent = applied ? 'Applied' : `Apply ${ready} ${ready === 1 ? 'result' : 'results'}`;
    }
    updateBatchScanControls();
  };

  const retryBatchJob = async () => {
    const job = batch.job;
    if (!job) return;
    const button = $('#batchRetryBtn');
    if (button) button.disabled = true;
    try {
      const res = await localFetch(`/api/batch/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' });
      batch.job = res.job;
      batch.appliedJobId = '';
      batchAppliedStore.remove(res.job.id);
      renderBatchJob();
      startBatchPolling(res.job.id);
      toast('Retrying unfinished uploads');
    } catch (error) {
      toast(error.message);
      if (button) button.disabled = false;
    }
  };

  const applyBatchResults = async () => {
    const job = batch.job;
    if (!job || batch.applying) return;
    const doneEntries = (job.entries || []).filter((entry) => (
      entry.status === 'done' && entry.links && (entry.links.zip || entry.links['3105'])
    ));
    if (!doneEntries.length) { toast('No completed uploads to apply'); return; }
    const publishAfter = Boolean($('#batchPublishApply')?.checked);
    if (publishAfter && !state.token && !state.folder) {
      if (!ensureAuth()) return;
      toast('Unlock or connect the folder first, then click Apply again');
      return;
    }
    if (!state.cat) return;
    batch.applying = true;
    const applyBtn = $('#batchApplyBtn');
    if (applyBtn) applyBtn.disabled = true;
    const warnings = [];
    let applied = 0;
    try {
      for (let index = 0; index < job.entries.length; index += 1) {
        const entry = job.entries[index];
        if (entry.status !== 'done') continue;
        const links = normalizeSkinLinks({ zip: entry.links?.zip || {}, '3105': entry.links?.['3105'] || {} });
        if (!links) continue;
        const primaryUrl = links.zip?.url || links['3105']?.url || null;
        const primaryGate = links.zip?.gate || links['3105']?.gate || null;

        if (entry.mode === 'existing') {
          const id = entry.targetId;
          const skin = state.cat.skins.find((item) => item.id === id);
          if (!id || !skin) {
            warnings.push(`${entry.name || entry.key}: catalog skin not found`);
            continue;
          }
          state.library.links[id] = links;
          skin.file = primaryUrl;
          skin.gate = primaryGate;
          skin.links = links;
          if (publishAfter) state.overrides[id] = true;
          applied += 1;
          continue;
        }

        const hero = state.cat.heroes.find((item) => item.id === entry.hero)
          || state.cat.heroes.find((item) => item.name === entry.heroName);
        if (!hero) {
          warnings.push(`${entry.name || entry.key}: hero not found`);
          continue;
        }
        const taken = new Set(state.cat.skins.map((item) => item.id));
        let id = String(entry.customId || '').trim();
        if (!/^custom-[a-z0-9-]{2,64}$/.test(id) || (taken.has(id) && !state.library.skins.some((item) => item.id === id))) {
          const base = batchCustomId(hero.id, entry.name || entry.key || 'skin');
          id = base;
          let n = 2;
          while (taken.has(id)) { id = `${base}-${n}`; n += 1; }
        }
        const rarity = entry.rarity || 'Skin';
        const lib = state.library.skins.find((item) => item.id === id);
        const catSkin = state.cat.skins.find((item) => item.id === id);
        let img = lib?.img || catSkin?.img || hero.img || null;
        const pal = lib?.pal || catSkin?.pal || entry.pal || hero.pal || null;

        if (entry.cover && (state.token || state.folder)) {
          try {
            const raw = await localBlob(`/api/batch/jobs/${encodeURIComponent(job.id)}/cover/${index}`);
            const blob = await toCoverBlob(raw);
            if (state.token) {
              img = `assets/art/custom/${id}.webp`;
              await ghPut(img, blob, `feat: add ${hero.name} - ${entry.name || 'skin'} cover`);
            } else if (state.folder) {
              img = await writeImage(new File([blob], `${id}.webp`, { type: 'image/webp' }), id);
            }
          } catch (error) {
            warnings.push(`${entry.name || entry.key}: cover not saved (${error.message})`);
          }
        } else if (entry.cover && !state.token && !state.folder) {
          warnings.push(`${entry.name || entry.key}: cover skipped until admin is unlocked`);
        }

        const pub = publishAfter ? true : Boolean(lib ? lib.pub : (catSkin ? catSkin.pub : false));
        const record = {
          id,
          hero: hero.id,
          heroName: hero.name,
          role: hero.roles?.[0] || null,
          name: entry.name || 'Untitled skin',
          rarity,
          tier: tierFor(rarity),
          release: entry.release || null,
          img: img || hero.img || null,
          pal: pal || hero.pal,
          pub,
          file: primaryUrl,
          gate: primaryGate,
          links,
          custom: true,
          addedAt: lib?.addedAt || catSkin?.addedAt || new Date().toISOString(),
        };

        if (catSkin) Object.assign(catSkin, record);
        else state.cat.skins.unshift(record);
        if (lib) Object.assign(lib, record);
        else state.library.skins.push(record);
        state.library.links[id] = links;
        applied += 1;
      }

      if (!applied) {
        toast(warnings[0] || 'Nothing could be applied');
        return;
      }
      batch.appliedJobId = job.id;
      updateStats();
      render();
      renderBatchJob();
      if (publishAfter) {
        const saved = await saveAll({ silent: true });
        if (saved) {
          batchAppliedStore.add(job.id);
          if (!state.needsDeploy) {
            toast(`Applied ${applied} ${applied === 1 ? 'skin' : 'skins'} and published live${warnings.length ? ' - some covers were skipped' : ''}`);
          }
          const unfinished = (job.entries || []).some((entry) => entry.status !== 'done');
          if (!unfinished) closeDialog($('#batchDialog'));
        } else {
          toast(`Applied ${applied} locally - publish failed, click Save to retry`);
        }
      } else {
        toast(`Applied ${applied} ${applied === 1 ? 'skin' : 'skins'} - click Save to publish`);
      }
      if (warnings.length) console.warn('Batch apply warnings:', warnings);
    } catch (error) {
      toast(`Could not apply results: ${error.message}`);
      updateStats();
      render();
    } finally {
      batch.applying = false;
      renderBatchJob();
    }
  };

  /* ---------- Boot ---------- */
  const load = async () => {
    const get = async (url) => {
      const response = await fetch(url, { cache: 'no-cache' });
      if (!response.ok) throw new Error(`${url} → ${response.status}`);
      return response.json();
    };
    try {
      const [catalog, availability, custom] = await Promise.all([
        get(CATALOG_URL),
        get(AVAIL_URL).catch(() => ({ overrides: {} })),
        get(CUSTOM_URL).catch(() => ({ skins: [], links: {} })),
      ]);
      state.cat = catalog;
      state.overrides = { ...((availability && availability.overrides) || {}) };
      state.saved = { ...state.overrides };
      state.library = {
        updatedAt: custom?.updatedAt || null,
        skins: Array.isArray(custom?.skins) ? custom.skins : [],
        links: custom?.links && typeof custom.links === 'object' ? custom.links : {},
      };
      state.savedLibrary = libraryKey();

      // merge custom skins into the working catalog
      state.library.skins.forEach((raw) => {
        if (!raw || !raw.id) return;
        const hero = catalog.heroes.find((entry) => entry.id === raw.hero) || catalog.heroes.find((entry) => entry.name === raw.heroName);
        if (!hero) return;
        if (catalog.skins.some((skin) => skin.id === raw.id)) return;
        const links = normalizeSkinLinks(raw.links || (state.library.links[raw.id]) || { url: raw.file, gate: raw.gate });
        catalog.skins.unshift({
          id: raw.id,
          hero: hero.id,
          heroName: hero.name,
          role: hero.roles?.[0] || null,
          name: raw.name || 'Untitled skin',
          rarity: raw.rarity || 'Skin',
          tier: raw.tier || tierFor(raw.rarity),
          release: raw.release || null,
          img: raw.img || hero.img || null,
          pal: raw.pal || hero.pal,
          pub: raw.pub === true,
          file: raw.file || links?.zip?.url || links?.['3105']?.url || null,
          gate: raw.gate || links?.zip?.gate || links?.['3105']?.gate || null,
          links: links || null,
          custom: true,
          addedAt: raw.addedAt || null,
        });
        if (links) state.library.links[raw.id] = links;
      });

      const options = [...catalog.heroes]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((hero) => `<option value="${esc(hero.id)}">${esc(hero.name)} (${fmt(hero.skinCount)})</option>`)
        .join('');
      const heroSelect = $('#adminHero');
      if (heroSelect) heroSelect.insertAdjacentHTML('beforeend', options);
      const addHero = $('#addHero');
      if (addHero) addHero.innerHTML = options;

      updateStats();
      render();
      await restoreFolder();
      await restoreKey();
      setAuthUI();
      resetAddForm();
      ['#saveBtn', '#copyBtn', '#addBtn', '#batchBtn'].forEach((sel) => $(sel)?.removeAttribute('disabled'));
    } catch (error) {
      console.error('Admin catalog failed to load:', error);
      const list = $('#adminList');
      if (list) {
        list.innerHTML = `<p class="admin-empty">Could not load the catalog. Run a local server from the project folder (for example <code>python -m http.server 4173</code>) and open <code>http://localhost:4173/admin.html</code>.</p>`;
        list.setAttribute('aria-busy', 'false');
      }
      const counter = $('#adminCount');
      if (counter) counter.textContent = 'Catalog unavailable';
    }
  };

  /* ---------- Wiring ---------- */
  $('#adminList')?.addEventListener('change', (event) => {
    const input = event.target.closest('[data-toggle]');
    if (!input) return;
    const id = input.dataset.toggle;
    const skin = state.cat?.skins.find((entry) => entry.id === id);
    if (!skin) return;
    if (!ensureAuth()) { input.checked = !input.checked; return; }
    if (input.checked === Boolean(skin.pub)) delete state.overrides[id];
    else state.overrides[id] = input.checked;
    updateStats();
    render();
    autoSave();
    toast(`${skin.name} ${input.checked ? 'published' : 'hidden'}`);
  });

  $('#adminSearch')?.addEventListener('input', (event) => {
    state.query = event.target.value;
    state.limit = PAGE;
    render();
  });

  $('#adminHero')?.addEventListener('change', (event) => {
    state.hero = event.target.value;
    state.limit = PAGE;
    render();
  });

  $('#adminStatusFilter')?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-status]');
    if (!btn) return;
    state.status = btn.dataset.status;
    state.limit = PAGE;
    $$('[data-status]', btn.parentElement).forEach((chip) => {
      const active = chip === btn;
      chip.classList.toggle('is-active', active);
      chip.setAttribute('aria-pressed', String(active));
    });
    render();
  });

  document.addEventListener('click', (event) => {
    const linkButton = event.target.closest('[data-link-edit]');
    if (linkButton) { openLinkDialog(linkButton.dataset.linkEdit); return; }

    const removeButton = event.target.closest('[data-remove]');
    if (removeButton) {
      const id = removeButton.dataset.remove;
      const skin = state.cat.skins.find((entry) => entry.id === id);
      if (!skin) return;
      if (!ensureAuth()) return;
      if (!window.confirm(`Remove the custom skin “${skin.name}”? Its cover and pack are removed from the repository too.`)) return;
      if (state.token) {
        const cover = /^assets\/art\/custom\//.test(skin.img || '') ? skin.img : '';
        const rec = linkFor(skin) || {};
        const packCandidates = [rec.zip?.url, rec['3105']?.url, skin.file].filter((u) => /^assets\/packs\//.test(u || ''));
        [...new Set(packCandidates)].forEach((pack) => ghDelete(pack, `chore: remove ${skin.name} pack`).catch(() => {}));
        if (cover) ghDelete(cover, `chore: remove ${skin.name} cover`).catch(() => {});
      }
      state.library.skins = state.library.skins.filter((entry) => entry.id !== id);
      delete state.library.links[id];
      state.cat.skins = state.cat.skins.filter((entry) => entry.id !== id);
      delete state.overrides[id];
      updateStats();
      render();
      autoSave();
      toast('Custom skin removed');
      return;
    }

    const close = event.target.closest('[data-close-dialog]');
    if (close) { closeDialog(close.closest('dialog')); return; }

    const bulk = event.target.closest('[data-bulk]');
    if (!bulk) return;
    if (!ensureAuth()) return;
    const action = bulk.dataset.bulk;
    if (action === 'packed') {
      state.cat?.skins.forEach((skin) => {
        if (!linkFor(skin)) return;
        if (Boolean(skin.pub)) delete state.overrides[skin.id];
        else state.overrides[skin.id] = true;
      });
      toast('All skins with a file linked are now published');
    } else if (action === 'hide') {
      state.cat?.skins.forEach((skin) => {
        if (effective(skin)) state.overrides[skin.id] = false;
      });
      toast('Every skin is now hidden — no download buttons');
    } else if (action === 'reset') {
      state.overrides = { ...state.saved };
      toast('Publish overrides reset to the last saved file');
    }
    state.limit = PAGE;
    updateStats();
    render();
    autoSave();
  });

  $('#adminMore')?.addEventListener('click', () => {
    state.limit += PAGE;
    render(true);
  });

  $('#connectBtn')?.addEventListener('click', connectFolder);
  $('#saveBtn')?.addEventListener('click', () => saveAll());
  $('#copyBtn')?.addEventListener('click', async () => {
    const text = `${manifest()}\n`;
    try {
      await navigator.clipboard.writeText(text);
      toast('availability.json copied');
    } catch (error) {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
      toast('availability.json copied');
    }
  });

  $('#addBtn')?.addEventListener('click', () => {
    if (!ensureAuth()) return;
    resetAddForm();
    openDialog($('#addDialog'));
    $('#addName')?.focus();
  });

  $('#batchBtn')?.addEventListener('click', openBatch);
  $('#batchCredSave')?.addEventListener('click', saveBatchCredentials);
  $('#batchCredClear')?.addEventListener('click', clearBatchCredentials);
  $('#batchBrowse')?.addEventListener('click', browseBatchFolder);
  $('#batchScanBtn')?.addEventListener('click', runBatchScan);
  $('#batchFolder')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); runBatchScan(); }
  });
  const onBatchEntryEdit = (event) => {
    const field = event.target.closest('[data-batch-field]');
    const row = event.target.closest('[data-batch-index]');
    if (!field || !row) return;
    updateBatchEntry(Number(row.dataset.batchIndex), field.dataset.batchField, field.value);
  };
  $('#batchEntries')?.addEventListener('input', onBatchEntryEdit);
  $('#batchEntries')?.addEventListener('change', onBatchEntryEdit);
  $('#batchStartBtn')?.addEventListener('click', startBatchJob);
  $('#batchRetryBtn')?.addEventListener('click', retryBatchJob);
  $('#batchApplyBtn')?.addEventListener('click', applyBatchResults);

  $('#lockBtn')?.addEventListener('click', () => {
    if (state.token) lock();
    else openAuth();
  });

  $('#authShow')?.addEventListener('change', (event) => {
    const input = $('#authToken');
    if (input) input.type = event.target.checked ? 'text' : 'password';
  });

  $('#authForm')?.addEventListener('submit', unlock);

  $('#addCoverFile')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!/^image\/(png|jpe?g|webp|avif)$/i.test(file.type)) {
      toast('Cover must be a PNG, JPG, WebP or AVIF image');
      event.target.value = '';
      return;
    }
    if (file.size > MAX_COVER) {
      toast('Cover is too large — keep it under 15 MB');
      event.target.value = '';
      return;
    }
    state.cover.file = file;
    state.cover.dataUrl = '';
    state.cover.url = '';
    $('#addCoverUrl').value = '';
    const reader = new FileReader();
    reader.onload = () => {
      state.cover.dataUrl = String(reader.result || '');
      showCoverPreview(state.cover.dataUrl);
    };
    reader.readAsDataURL(file);
  });

  $('#addCoverUrl')?.addEventListener('change', (event) => {
    const url = event.target.value.trim();
    if (!url) return;
    if (!/^https:\/\/[^\s]+$/i.test(url)) {
      toast('Image URL must start with https://');
      event.target.value = '';
      state.cover.url = '';
      return;
    }
    state.cover.file = null;
    state.cover.dataUrl = '';
    state.cover.url = url;
    const fileInput = $('#addCoverFile');
    if (fileInput) fileInput.value = '';
    showCoverPreview(url);
  });

  $('#addForm')?.addEventListener('submit', addSkin);
  $('#linkForm')?.addEventListener('submit', saveLink);
  $('#linkRemove')?.addEventListener('click', () => {
    if (!state.linkTarget) return;
    if (!ensureAuth()) return;
    delete state.library.links[state.linkTarget];
    const skin = state.cat.skins.find((entry) => entry.id === state.linkTarget);
    const lib = state.library.skins.find((entry) => entry.id === state.linkTarget);
    [skin, lib].forEach((entry) => {
      if (!entry) return;
      entry.file = null;
      entry.gate = null;
      entry.links = null;
      entry.size = entry.size || null;
    });
    closeDialog($('#linkDialog'));
    updateStats();
    render();
    autoSave();
    toast('Download links removed');
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && !/input|textarea|select/i.test(document.activeElement.tagName)) {
      event.preventDefault();
      $('#adminSearch')?.focus();
    }
    if (event.key === 's' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (state.cat) saveAll();
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.cat) return;
    const publishDirty = state.cat.skins.some(isChanged);
    const libraryDirty = libraryKey() !== state.savedLibrary;
    if (publishDirty || libraryDirty || batchActive(batch.job)) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  load();
})();
