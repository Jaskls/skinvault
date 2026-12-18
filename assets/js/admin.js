/* ==========================================================================
   SkinVault — skin manager
   Static admin: publish switches, manual skin uploads (cover + download link),
   and direct commits to GitHub when the tab is unlocked with an admin key.
   ========================================================================== */
(() => {
  'use strict';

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
  };

  const esc = (value = '') => String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));
  const fmt = (value) => Number(value || 0).toLocaleString('en-US');
  const hex = (value, fallback) => (/^#[0-9a-f]{6}$/i.test(value || '') ? value : fallback);
  const palVars = (pal = {}) => `--a:${hex(pal.accent, '#5fdcc8')};--b:${hex(pal.glow, '#116b5f')};--c:${hex(pal.base, '#07211f')}`;
  const sizeLabel = (bytes) => {
    if (!bytes) return '';
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  };

  const slugify = (value = '') => {
    const ascii = String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    return ascii.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'skin';
  };
  const tierFor = (rarity) => {
    if (!rarity || rarity === 'Skin') return null;
    return String(rarity).toLowerCase().replace(/[^a-z0-9]+/g, '');
  };

  const effective = (skin) => {
    const override = state.overrides[skin.id];
    return typeof override === 'boolean' ? override : Boolean(skin.pub);
  };
  const isChanged = (skin) => effective(skin) !== Boolean(skin.pub);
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
    const size = Number(raw.size) > 0 ? Math.round(Number(raw.size)) : 0;
    const out = {};
    if (url) out.url = url;
    if (gate) out.gate = gate;
    if (size) out.size = size;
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
    if (zip) parts.push('ZIP' + (zip.gate ? ' ? Safelinku' : ''));
    if (v3105) parts.push('3105' + (v3105.gate ? ' ? Safelinku' : ''));
    const packLabel = parts.length ? parts.join(' + ') : 'No file yet';
    const size = (zip && zip.size) || (v3105 && v3105.size) || 0;
    return `
    <div class="admin-row${published ? ' is-published' : ''}${changed ? ' is-changed' : ''}${skin.custom ? ' is-custom' : ''}" data-id="${esc(skin.id)}">
      <span class="admin-thumb" style="${palVars(skin.pal)}">
        ${skin.img ? `<img src="${esc(skin.img)}" alt="" width="44" height="58" loading="lazy" decoding="async">` : ''}
      </span>
      <div class="admin-row__name">
        <strong>${esc(skin.name)}</strong>
        <span>${skin.custom ? '<em class="admin-tag">Custom</em> ' : ''}${esc(skin.heroName)} ? ${esc(skin.rarity || 'Common')}${skin.release ? ` ? ${esc(skin.release)}` : ''}</span>
      </div>
      <div class="admin-row__pack${parts.length ? '' : ' is-missing'}">
        <b>${packLabel}</b>
        <span>${parts.length ? (size ? sizeLabel(size) : 'linked') : 'add ZIP / 3105 link'}</span>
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

  const publishRemote = async ({ silent = false } = {}) => {
    const availDirty = overridesKey() !== overridesKey(state.saved);
    const customDirty = libraryKey() !== state.savedLibrary;
    if (availDirty) {
      const avail = new Blob([`${manifest()}\n`], { type: 'application/json' });
      await ghPut('data/availability.json', avail, 'chore: update publish state');
    }
    if (customDirty) {
      const custom = new Blob([`${JSON.stringify(libraryPayload(), null, 2)}\n`], { type: 'application/json' });
      await ghPut('data/custom-skins.json', custom, 'chore: update custom skins');
    }
    state.saved = { ...state.overrides };
    state.savedLibrary = libraryKey();
    updateStats();
    if (!silent) {
      toast(availDirty || customDirty
        ? 'Published - your site will refresh in about a minute'
        : 'Everything was already up to date');
    }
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
    $('#addPublished').checked = true;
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
    let zipSizeMb = parseFloat($('#addZipSize')?.value);
    let v3105Url = ($('#add3105Url')?.value || '').trim();
    let v3105Gate = ($('#add3105Gate')?.value || '').trim();
    let v3105SizeMb = parseFloat($('#add3105Size')?.value);
    const packFile = $('#addPackFile').files?.[0] || null;
    const published = $('#addPublished').checked;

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
          if (!Number.isFinite(zipSizeMb) || zipSizeMb <= 0) zipSizeMb = packFile.size / 1048576;
        } else if (state.folder) {
          const saved = await writePack(packFile, id);
          zipUrl = zipUrl || saved || zipUrl;
          if (!Number.isFinite(zipSizeMb) || zipSizeMb <= 0) zipSizeMb = packFile.size / 1048576;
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
        zip: { url: zipUrl, gate: zipGate, size: Number.isFinite(zipSizeMb) && zipSizeMb > 0 ? Math.round(zipSizeMb * 1048576) : 0 },
        '3105': { url: v3105Url, gate: v3105Gate, size: Number.isFinite(v3105SizeMb) && v3105SizeMb > 0 ? Math.round(v3105SizeMb * 1048576) : 0 },
      });
      const primarySize = (links?.zip?.size || links?.['3105']?.size || null);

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
        size: primarySize,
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
      toast(state.token
        ? (saved ? `${name} published` : `${name} added - publish failed, try Save`)
        : state.folder
          ? `${name} added and saved to the project folder`
          : `${name} added - unlock to publish`);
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
    $('#linkZipSize').value = zip.size ? (zip.size / 1048576).toFixed(1) : '';
    $('#link3105Url').value = v3105.url || '';
    $('#link3105Gate').value = v3105.gate || '';
    $('#link3105Size').value = v3105.size ? (v3105.size / 1048576).toFixed(1) : '';
    openDialog($('#linkDialog'));
    $('#linkZipGate')?.focus();
  };

  const saveLink = (event) => {
    event.preventDefault();
    const id = state.linkTarget;
    if (!id) return;
    if (!ensureAuth()) return;

    const read = (prefix, label) => {
      const rawUrl = ($(`#${prefix}Url`).value || '').trim();
      const rawGate = ($(`#${prefix}Gate`).value || '').trim();
      const sizeMb = parseFloat($(`#${prefix}Size`).value);
      const url = safeUrl(rawUrl);
      if (rawUrl && !url) { toast(`${label} direct link must start with https:// or assets/`); return null; }
      const gate = safeUrl(rawGate);
      if (rawGate && (!gate || !/^https:\/\//i.test(gate))) { toast(`${label} Safelinku link must start with https://`); return null; }
      return {
        url: url || '',
        gate: gate || '',
        size: Number.isFinite(sizeMb) && sizeMb > 0 ? Math.round(sizeMb * 1048576) : 0,
      };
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
    const primarySize = links?.zip?.size || links?.['3105']?.size || null;
    if (skin) {
      skin.file = primaryUrl;
      skin.gate = primaryGate;
      skin.size = primarySize || skin.size || null;
      skin.links = links || null;
    }
    if (lib) {
      lib.file = primaryUrl;
      lib.gate = primaryGate;
      lib.size = primarySize || lib.size || null;
      lib.links = links || null;
    }

    closeDialog($('#linkDialog'));
    updateStats();
    render();
    autoSave();
    toast(links ? 'Download links saved' : 'Download links removed');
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
        const links = normalizeSkinLinks(raw.links || (state.library.links[raw.id]) || { url: raw.file, gate: raw.gate, size: raw.size });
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
          pub: raw.pub !== false,
          size: raw.size || links?.zip?.size || links?.['3105']?.size || null,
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
      ['#saveBtn', '#copyBtn', '#addBtn'].forEach((sel) => $(sel)?.removeAttribute('disabled'));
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
        if (effective(skin) === false) delete state.overrides[skin.id];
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
    if (publishDirty || libraryDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  load();
})();
