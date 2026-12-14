/* ==========================================================================
   SkinVault — skin manager
   Static admin: publish switches, manual skin uploads (cover + download link),
   and direct writes into data/*.json when a project folder is connected.
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));
  const root = document.documentElement;

  const CATALOG_URL = 'data/catalog.json';
  const AVAIL_URL = 'data/availability.json';
  const CUSTOM_URL = 'data/custom-skins.json';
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
    cover: { file: null, dataUrl: '' },
    coverPal: null,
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
  const linkFor = (skin) => {
    const link = state.library.links[skin.id];
    if (link) return link;
    if (skin.file) return { url: skin.file, size: skin.size || 0 };
    return null;
  };
  const libraryPayload = () => ({
    updatedAt: state.library.updatedAt || null,
    skins: state.library.skins,
    links: state.library.links,
  });
  const librarySnapshot = () => JSON.stringify(libraryPayload());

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
    const link = linkFor(skin);
    const packLabel = link ? 'File linked' : 'No file yet';
    return `
    <div class="admin-row${published ? ' is-published' : ''}${changed ? ' is-changed' : ''}${skin.custom ? ' is-custom' : ''}" data-id="${esc(skin.id)}">
      <span class="admin-thumb" style="${palVars(skin.pal)}">
        ${skin.img ? `<img src="${esc(skin.img)}" alt="" width="44" height="58" loading="lazy" decoding="async">` : ''}
      </span>
      <div class="admin-row__name">
        <strong>${esc(skin.name)}</strong>
        <span>${skin.custom ? '<em class="admin-tag">Custom</em> ' : ''}${esc(skin.heroName)} · ${esc(skin.rarity || 'Common')}${skin.release ? ` · ${esc(skin.release)}` : ''}</span>
      </div>
      <div class="admin-row__pack${link ? '' : ' is-missing'}">
        <b>${packLabel}</b>
        <span>${link ? (sizeLabel(link.size) || 'link ready') : 'add a download link'}</span>
        <button class="admin-link-btn" type="button" data-link-edit="${esc(skin.id)}"><svg class="ic"><use href="#icon-link"/></svg>${link ? 'Edit link' : 'Attach link'}</button>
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
  };

  /* ---------- Stats ---------- */
  const updateStats = () => {
    if (!state.cat) return;
    const skins = state.cat.skins;
    const published = skins.filter(effective).length;
    const changed = skins.filter(isChanged).length + (librarySnapshot() !== state.savedLibrary ? 1 : 0);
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
  const saveAll = async ({ silent = false } = {}) => {
    state.library.updatedAt = new Date().toISOString();
    const avail = manifest();
    const custom = JSON.stringify(libraryPayload(), null, 2);
    if (state.folder) {
      try {
        await writeFile('data/availability.json', avail);
        await writeFile('data/custom-skins.json', custom);
        state.saved = { ...state.overrides };
        state.savedLibrary = JSON.stringify(libraryPayload());
        updateStats();
        if (!silent) toast('Saved availability.json + custom-skins.json');
      } catch (error) {
        toast(`Save failed: ${error.message}`);
      }
      return;
    }
    download('availability.json', avail);
    window.setTimeout(() => download('custom-skins.json', custom), 400);
    state.saved = { ...state.overrides };
    state.savedLibrary = JSON.stringify(libraryPayload());
    updateStats();
    toast('Downloaded both JSON files — replace them inside data/');
  };

  const autoSave = () => {
    if (!state.folder) { updateStats(); return; }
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
    state.cover = { file: null, dataUrl: '' };
    state.coverPal = null;
    const preview = $('#addCoverPreview');
    if (preview) { preview.hidden = true; preview.removeAttribute('src'); }
    $('#addCoverEmpty')?.removeAttribute('hidden');
    $('#addCoverUrl').value = '';
    $('#addPublished').checked = true;
    $('#addNote').textContent = state.folder
      ? 'The cover is saved to assets/art/custom and the library updates automatically.'
      : 'No folder connected yet: the cover will be embedded in the JSON. Connect a folder to save real image files.';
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
    let fileUrl = $('#addFile').value.trim();
    let sizeMb = parseFloat($('#addSize').value);
    const packFile = $('#addPackFile').files?.[0] || null;
    const published = $('#addPublished').checked;

    if (!hero || !name) { toast('Pick a hero and give the skin a name'); return; }
    if (packFile && !state.folder) {
      toast('Connect the site folder first so the pack can be stored in assets/packs');
      return;
    }

    let id = `custom-${hero.id}-${slugify(name)}`;
    let n = 2;
    const taken = new Set(state.cat.skins.map((skin) => skin.id));
    while (taken.has(id)) { id = `custom-${hero.id}-${slugify(name)}-${n}`; n += 1; }

    const submit = $('#addSubmit');
    if (submit) submit.disabled = true;
    try {
      if (packFile) {
        fileUrl = await writePack(packFile, id) || fileUrl;
        if (!Number.isFinite(sizeMb) || sizeMb <= 0) sizeMb = packFile.size / 1048576;
      }
      let img = hero.img || null;
      if (state.cover.file && state.folder) {
        img = await writeImage(state.cover.file, id);
      } else if (state.cover.file && state.cover.dataUrl) {
        img = state.cover.dataUrl;
      } else if (state.cover.dataUrl) {
        img = state.cover.dataUrl;
      }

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
        size: Number.isFinite(sizeMb) && sizeMb > 0 ? Math.round(sizeMb * 1048576) : null,
        file: fileUrl || null,
        custom: true,
        addedAt: new Date().toISOString(),
      };

      state.library.skins.push(entry);
      state.cat.skins.unshift(entry);
      if (fileUrl) state.library.links[id] = {
        url: fileUrl,
        size: entry.size || 0,
      };

      updateStats();
      render();
      if (state.folder) await saveAll({ silent: true });
      else updateStats();
      closeDialog($('#addDialog'));
      resetAddForm();
      toast(state.folder
        ? `${name} added and saved`
        : `${name} added — click Save library to download custom-skins.json`);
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
    state.linkTarget = id;
    const link = linkFor(skin);
    $('#linkSubject').textContent = `${skin.heroName} — ${skin.name}`;
    $('#linkUrl').value = link?.url || '';
    $('#linkSize').value = link?.size ? (link.size / 1048576).toFixed(1) : '';
    openDialog($('#linkDialog'));
    $('#linkUrl')?.focus();
  };

  const saveLink = (event) => {
    event.preventDefault();
    const id = state.linkTarget;
    if (!id) return;
    const url = $('#linkUrl').value.trim();
    const sizeMb = parseFloat($('#linkSize').value);
    if (url) {
      state.library.links[id] = {
        url,
        size: Number.isFinite(sizeMb) && sizeMb > 0 ? Math.round(sizeMb * 1048576) : 0,
      };
      const skin = state.cat.skins.find((entry) => entry.id === id);
      if (skin) skin.file = url;
    } else {
      delete state.library.links[id];
      const skin = state.cat.skins.find((entry) => entry.id === id);
      if (skin && skin.custom) skin.file = null;
    }
    closeDialog($('#linkDialog'));
    updateStats();
    render();
    autoSave();
    toast(url ? 'Download link saved' : 'Download link removed');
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
      state.savedLibrary = librarySnapshot();

      // merge custom skins into the working catalog
      state.library.skins.forEach((raw) => {
        if (!raw || !raw.id) return;
        const hero = catalog.heroes.find((entry) => entry.id === raw.hero) || catalog.heroes.find((entry) => entry.name === raw.heroName);
        if (!hero) return;
        if (catalog.skins.some((skin) => skin.id === raw.id)) return;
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
          size: raw.size || null,
          file: raw.file || null,
          custom: true,
        });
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
      if (!window.confirm(`Remove the custom skin “${skin.name}”? The image file stays in assets/art/custom.`)) return;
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
    resetAddForm();
    openDialog($('#addDialog'));
    $('#addName')?.focus();
  });

  $('#addCoverFile')?.addEventListener('change', (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    state.cover.file = file;
    state.cover.dataUrl = '';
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
    state.cover.file = null;
    state.cover.dataUrl = '';
    showCoverPreview(url);
  });

  $('#addForm')?.addEventListener('submit', addSkin);
  $('#linkForm')?.addEventListener('submit', saveLink);
  $('#linkRemove')?.addEventListener('click', () => {
    if (!state.linkTarget) return;
    delete state.library.links[state.linkTarget];
    const skin = state.cat.skins.find((entry) => entry.id === state.linkTarget);
    if (skin && skin.custom) skin.file = null;
    closeDialog($('#linkDialog'));
    updateStats();
    render();
    autoSave();
    toast('Download link removed');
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
    const libraryDirty = librarySnapshot() !== state.savedLibrary;
    if (publishDirty || libraryDirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });

  load();
})();
