/* ==========================================================================
   SkinVault — homepage interactions
   Renders the hero roster + skin catalog from data/catalog.json, applies the
   admin publish manifest (data/availability.json) and wires every interaction.
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;

  const CATALOG_URL = 'data/catalog.json';
  const AVAIL_URL = 'data/availability.json';
  const CUSTOM_URL = 'data/custom-skins.json';
  const PAGE_SIZE = 12;

  const state = {
    cat: null,
    overrides: {},
    links: {},
    featured: [],
    role: 'all',
    tier: 'all',
    hero: null,
    favOnly: false,
    readyOnly: false,
    limit: PAGE_SIZE,
    index: [],
  };

  /* ---------- Helpers ---------- */
  const esc = (value = '') => String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));
  const fmt = (value) => Number(value || 0).toLocaleString('en-US');
  const hex = (value, fallback) => (/^#[0-9a-f]{6}$/i.test(value || '') ? value : fallback);
  const palVars = (pal = {}) => `--a:${hex(pal.accent, '#5fdcc8')};--b:${hex(pal.glow, '#116b5f')};--c:${hex(pal.base, '#07211f')}`;
  const slideVars = (pal = {}) => `--base:${hex(pal.base, '#052a2c')};--glow:${hex(pal.glow, '#116b5f')};--accent:${hex(pal.accent, '#5fdcc8')}`;

  const ROLE_ICON = {
    assassin: 'icon-dagger',
    mage: 'icon-sparkles',
    fighter: 'icon-sword',
    marksman: 'icon-crosshair',
    support: 'icon-heart-plus',
    tank: 'icon-shield',
  };
  const roleIcon = (role) => ROLE_ICON[role] || 'icon-gem';
  const roleLabel = (role) => (role ? role.charAt(0).toUpperCase() + role.slice(1) : 'Hero');

  const dateFmt = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  };

  const sizeLabel = (bytes) => {
    if (!bytes) return 'No pack';
    const mb = bytes / (1024 * 1024);
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
  };

  const isNew = (release) => {
    const stamp = Date.parse(state.cat?.generatedAt || '');
    const date = Date.parse(release || '');
    if (Number.isNaN(stamp) || Number.isNaN(date)) return false;
    const days = (stamp - date) / 86400000;
    return days >= 0 && days <= 180;
  };

  const isAvailable = (skin) => {
    const override = state.overrides[skin.id];
    if (typeof override === 'boolean') return override;
    return Boolean(skin.pub);
  };

  const heroById = (id) => state.cat?.heroes.find((hero) => hero.id === id);

  /* Custom skins added from the admin page (data/custom-skins.json). */
  const mergeCustom = (custom) => {
    const cat = state.cat;
    if (!cat) return;
    const entries = Array.isArray(custom?.skins) ? custom.skins : [];
    const known = new Set(cat.skins.map((skin) => skin.id));
    entries.forEach((raw) => {
      if (!raw || !raw.id || known.has(raw.id)) return;
      const hero = heroById(raw.hero) || cat.heroes.find((h) => h.name === raw.heroName);
      if (!hero) return;
      const links = raw.links || (custom?.links?.[raw.id]) || null;
      cat.skins.push({
        id: String(raw.id),
        hero: hero.id,
        heroName: hero.name,
        role: hero.roles?.[0] || null,
        name: raw.name || 'Untitled skin',
        rarity: raw.rarity || 'Skin',
        tier: raw.tier || (raw.rarity ? raw.rarity.toLowerCase().replace(/[^a-z0-9]+/g, '') : null),
        release: raw.release || null,
        img: raw.img || hero.img || null,
        pal: raw.pal || hero.pal,
        pub: raw.pub !== false,
        size: raw.size || null,
        file: raw.file || null,
        gate: raw.gate || null,
        links: links || null,
        custom: true,
      });
      known.add(raw.id);
    });

    cat.skins.sort((a, b) => (b.release || '').localeCompare(a.release || ''));
    cat.counts.skins = cat.skins.length;
    cat.counts.published = cat.skins.filter(isAvailable).length;
    cat.counts.heroes = cat.heroes.length;
    const tiers = {};
    cat.skins.forEach((skin) => {
      if (skin.tier) tiers[skin.tier] = (tiers[skin.tier] || 0) + 1;
    });
    cat.tierCounts = tiers;
    const roles = {};
    cat.heroes.forEach((hero) => {
      (hero.roles || []).forEach((role) => { roles[role] = (roles[role] || 0) + 1; });
      const mine = cat.skins.filter((skin) => skin.hero === hero.id);
      hero.skinCount = mine.length;
      hero.pubCount = mine.filter(isAvailable).length;
    });
    cat.roleCounts = roles;
  };

  /* ---------- Toast ---------- */
  const toastEl = $('#toast');
  let toastTimer = null;
  const toast = (message) => {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('is-visible'), 2800);
  };

  /* ---------- Theme ---------- */
  const themeButtons = $$('[data-theme-toggle]');
  const setTheme = (theme) => {
    root.dataset.theme = theme;
    try { localStorage.setItem('sv-theme', theme); } catch (err) { /* storage blocked */ }
    themeButtons.forEach((btn) => {
      btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    });
  };
  setTheme(root.dataset.theme === 'dark' ? 'dark' : 'light');
  themeButtons.forEach((btn) => {
    btn.addEventListener('click', () => setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark'));
  });

  /* ---------- Header: stuck state + scroll progress ---------- */
  const header = $('#siteHeader');
  const progressBar = $('#scrollProgress');
  const onScroll = () => {
    if (header) header.classList.toggle('is-scrolled', window.scrollY > 8);
    if (progressBar) {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      progressBar.style.width = max > 0 ? `${(window.scrollY / max) * 100}%` : '0%';
    }
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* ---------- Mobile menu ---------- */
  const menuToggle = $('#menuToggle');
  const mobileMenu = $('#mobileMenu');
  const closeMenu = () => {
    if (!mobileMenu || mobileMenu.hidden) return;
    mobileMenu.hidden = true;
    menuToggle.classList.remove('is-open');
    menuToggle.setAttribute('aria-expanded', 'false');
    menuToggle.setAttribute('aria-label', 'Open menu');
  };
  if (menuToggle && mobileMenu) {
    menuToggle.addEventListener('click', () => {
      const willOpen = mobileMenu.hidden;
      mobileMenu.hidden = !willOpen;
      menuToggle.classList.toggle('is-open', willOpen);
      menuToggle.setAttribute('aria-expanded', String(willOpen));
      menuToggle.setAttribute('aria-label', willOpen ? 'Close menu' : 'Open menu');
    });
    $$('a', mobileMenu).forEach((link) => link.addEventListener('click', closeMenu));
    document.addEventListener('click', (event) => {
      if (!mobileMenu.hidden && !header.contains(event.target)) closeMenu();
    });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 1040) closeMenu();
    });
  }

  /* ---------- Section scroll-spy ---------- */
  const navLinks = $$('.main-nav a');
  const spySections = ['home', 'heroes', 'skins']
    .map((id) => document.getElementById(id))
    .filter(Boolean);

  if ('IntersectionObserver' in window && spySections.length) {
    const spy = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const id = entry.target.id;
        navLinks.forEach((link) => {
          const isActive = link.getAttribute('href') === `#${id}`;
          link.classList.toggle('is-active', isActive);
          if (isActive) link.setAttribute('aria-current', 'page');
          else link.removeAttribute('aria-current');
        });
      });
    }, { rootMargin: '-45% 0px -50% 0px' });
    spySections.forEach((section) => spy.observe(section));
  }

  /* ---------- Scroll reveal ---------- */
  const revealObserver = ('IntersectionObserver' in window && !reduceMotion.matches)
    ? new IntersectionObserver((entries, observer) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -20px' })
    : null;

  const observeReveals = (scope = document) => {
    $$('.reveal:not(.is-in)', scope).forEach((el, index) => {
      if (!revealObserver) {
        el.classList.add('is-in');
        return;
      }
      el.style.setProperty('--d', `${(index % 8) * 40}ms`);
      revealObserver.observe(el);
    });
  };

  /* ---------- Card markup ---------- */
  const heartButton = (id, label) => `
    <button class="icon-btn heart-btn" type="button" data-fav="${esc(id)}" data-label="${esc(label)}" aria-pressed="false" aria-label="Save ${esc(label)} to favorites">
      <svg class="ic"><use href="#icon-heart"/></svg>
    </button>`;

  const heroCard = (hero) => `
    <article class="hero-card reveal" data-role="${esc(hero.roles[0] || '')}" data-name="${esc(hero.name)}" data-hero="${esc(hero.id)}" tabindex="-1">
      <div class="hero-card__art" style="${palVars(hero.pal)}">
        ${hero.img ? `<img class="card-art" src="${esc(hero.img)}" alt="${esc(hero.name)} hero portrait" width="480" height="780" loading="lazy" decoding="async">` : ''}
        <span class="card-shine" aria-hidden="true"></span>
        <svg class="hero-card__role ic" aria-hidden="true"><use href="#${roleIcon(hero.roles[0])}"/></svg>
        ${heartButton(`hero-${hero.id}`, hero.name)}
        <span class="hero-card__skins">${fmt(hero.skinCount)} skins</span>
        ${hero.pubCount ? `<span class="hero-card__ready"><svg class="ic"><use href="#icon-check"/></svg>${fmt(hero.pubCount)} ready</span>` : ''}
      </div>
      <div class="hero-card__body">
        <div class="hero-card__info">
          <h3><a href="#skins" data-hero-link="${esc(hero.id)}">${esc(hero.name)}</a></h3>
          <p class="role">${esc(hero.role)}</p>
        </div>
        <button class="icon-btn icon-btn--solid" type="button" data-hero-open="${esc(hero.id)}" aria-label="Browse ${esc(hero.name)} skins">
          <svg class="ic"><use href="#icon-arrow-right"/></svg>
        </button>
      </div>
    </article>`;

  const safeLink = (value) => {
    const url = String(value || '').trim();
    if (!url) return '';
    return /^https:\/\/[^\s]+$/i.test(url) || /^assets\/[a-z0-9][a-z0-9/_.-]*$/i.test(url) ? url : '';
  };
  const pickHref = (entry) => {
    if (!entry || typeof entry !== 'object') return '';
    return safeLink(entry.gate) || safeLink(entry.url);
  };
  const normalizeEntry = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const url = safeLink(raw.url);
    const gate = safeLink(raw.gate);
    const size = Number(raw.size) > 0 ? Math.round(Number(raw.size)) : 0;
    if (!url && !gate) return null;
    return { url, gate, size };
  };
  const skinLinks = (skin) => {
    const raw = state.links[skin.id] || (skin.links && typeof skin.links === 'object' ? skin.links : {}) || {};
    const zip = normalizeEntry(raw.zip);
    const v3105 = normalizeEntry(raw['3105'] || raw.v3105);
    const legacy = (!zip && !v3105) ? normalizeEntry({
      url: raw.url || skin.file,
      gate: raw.gate || skin.gate,
      size: raw.size || skin.size,
    }) : null;
    return { zip, v3105, legacy };
  };
  const fileFor = (skin) => {
    const l = skinLinks(skin);
    return pickHref(l.zip) || pickHref(l.v3105) || pickHref(l.legacy);
  };
  const sizeFor = (skin) => {
    const l = skinLinks(skin);
    return (l.zip && l.zip.size) || (l.v3105 && l.v3105.size) || (l.legacy && l.legacy.size) || skin.size || 0;
  };
  const downloadOptions = (skin) => {
    const l = skinLinks(skin);
    const out = [];
    if (l.zip) out.push({ key: 'zip', label: 'ZIP file', href: pickHref(l.zip), size: l.zip.size });
    if (l.v3105) out.push({ key: '3105', label: '3105 file', href: pickHref(l.v3105), size: l.v3105.size });
    if (!out.length && l.legacy) out.push({ key: 'file', label: 'file', href: pickHref(l.legacy), size: l.legacy.size });
    return out.filter((o) => o.href);
  };

  const skinCard = (skin) => {
    const available = isAvailable(skin);
    const rarity = skin.rarity || 'Skin';
    const tier = skin.tier ? `tier-badge--${esc(skin.tier)}` : '';
    const options = available ? downloadOptions(skin) : [];
    const previewBtn = `<button class="btn btn--sm btn--glass" type="button" data-preview="${esc(`${skin.heroName} - ${skin.name}`)}"><svg class="ic"><use href="#icon-play"/></svg>Preview</button>`;
    const downloadBtns = options.length
      ? options.map((opt) => `<a class="btn btn--sm btn--gold" href="${esc(opt.href)}" target="_blank" rel="noopener noreferrer">Download ${esc(opt.label)} <svg class="ic"><use href="#icon-download"/></svg></a>`).join('')
      : (available ? `<button class="btn btn--sm btn--gold" type="button" data-download="${esc(`${skin.heroName} - ${skin.name}`)}">Download <svg class="ic"><use href="#icon-download"/></svg></button>` : '');
    const getBtns = options.length
      ? options.map((opt) => `<a class="skin-card__get" href="${esc(opt.href)}" target="_blank" rel="noopener noreferrer">${esc(opt.key === 'zip' ? 'ZIP file' : opt.key === '3105' ? '3105 file' : 'Get')} <svg class="ic"><use href="#icon-download"/></svg></a>`).join('')
      : (available
        ? `<button class="skin-card__get" type="button" data-download="${esc(`${skin.heroName} - ${skin.name}`)}">Get <svg class="ic"><use href="#icon-download"/></svg></button>`
        : `<span class="skin-card__get is-locked" title="This skin has not been published by the admin yet"><svg class="ic"><use href="#icon-lock"/></svg>Not available</span>`);

    return `
    <article class="skin-card reveal${available ? '' : ' is-unpublished'}" data-tier="${esc(skin.tier || '')}" data-name="${esc(skin.name)}" data-hero="${esc(skin.heroName)}" data-role="${esc(skin.role || '')}" data-id="${esc(skin.id)}" tabindex="-1">
      <div class="skin-card__art" style="${palVars(skin.pal)}">
        ${skin.img ? `<img class="card-art" src="${esc(skin.img)}" alt="${esc(`${skin.heroName} - ${skin.name} skin splash`)}" width="480" height="780" loading="lazy" decoding="async">` : ''}
        <span class="card-shine" aria-hidden="true"></span>
        <span class="tier-badge ${tier}">${esc(rarity)}</span>
        ${isNew(skin.release) ? '<span class="badge-new">New</span>' : ''}
        ${heartButton(`skin-${skin.id}`, `${skin.heroName} ${skin.name}`)}
        ${available ? '' : '<span class="lock-flag"><svg class="ic"><use href="#icon-lock"/></svg>Locked</span>'}
        <div class="skin-card__hover">${downloadBtns}${previewBtn}</div>
      </div>
      <div class="skin-card__body">
        <p class="skin-card__hero">${esc(skin.heroName)} <span>${esc(roleLabel(skin.role))}</span></p>
        <h3>${esc(skin.name)}</h3>
        <div class="skin-card__meta">
          <span><svg class="ic"><use href="#icon-download"/></svg>${options.length ? (options.length > 1 ? 'ZIP + 3105' : options[0].label) : (sizeFor(skin) ? sizeLabel(sizeFor(skin)) : 'No file')}</span>
          <span><svg class="ic"><use href="#icon-clock"/></svg>${dateFmt(skin.release)}</span>
          <span class="skin-card__gets">${getBtns}</span>
        </div>
      </div>
    </article>`;
  };

  /* ---------- Skeletons ---------- */
  const renderSkeletons = () => {
    const scroller = $('#heroScroller');
    const grid = $('#skinsGrid');
    if (scroller) {
      scroller.innerHTML = Array.from({ length: 6 }, () => `
        <article class="hero-card skeleton-card" aria-hidden="true">
          <div class="skeleton skeleton--portrait"></div>
          <div class="skeleton-card__body">
            <span class="skeleton skeleton--line"></span>
            <span class="skeleton skeleton--line skeleton--short"></span>
          </div>
        </article>`).join('');
    }
    if (grid) {
      grid.innerHTML = Array.from({ length: 8 }, () => `
        <article class="skin-card skeleton-card" aria-hidden="true">
          <div class="skeleton skeleton--portrait"></div>
          <div class="skeleton-card__body">
            <span class="skeleton skeleton--line skeleton--short"></span>
            <span class="skeleton skeleton--line"></span>
            <span class="skeleton skeleton--line skeleton--tiny"></span>
          </div>
        </article>`).join('');
    }
  };

  /* ---------- Stats + filters ---------- */
  const renderStats = () => {
    const { counts } = state.cat;
    const set = (sel, value) => { const el = $(sel); if (el) el.textContent = value; };
    set('#statSkins', fmt(counts.skins));
    set('#statHeroes', fmt(counts.heroes));
    set('#statPublished', fmt(counts.published));
    set('#heroCountLabel', `${fmt(counts.heroes)} heroes`);
    set('#skinCountLabel', `${fmt(counts.skins)} skins`);
  };

  const chip = (value, label, count, active) => `
    <button class="chip${active ? ' is-active' : ''}" type="button" data-filter="${esc(value)}" aria-pressed="${active}">${esc(label)} <span>${fmt(count)}</span></button>`;

  const renderFilters = () => {
    const heroGroup = $('#heroFilters');
    const tierGroup = $('#tierFilters');
    if (heroGroup) {
      const roles = Object.entries(state.cat.roleCounts).sort((a, b) => b[1] - a[1]);
      heroGroup.innerHTML = chip('all', 'All heroes', state.cat.counts.heroes, state.role === 'all')
        + roles.map(([role, count]) => chip(role, roleLabel(role), count, state.role === role)).join('');
    }
    if (tierGroup) {
      const premium = ['legend', 'collector', 'supreme', 'grand', 'epic', 'starlight', 'exquisite'];
      const tiers = Object.entries(state.cat.tierCounts)
        .filter(([tier, count]) => count >= 5 || premium.includes(tier))
        .sort((a, b) => b[1] - a[1]);
      const labelFor = (tier) => (state.cat.skins.find((skin) => skin.tier === tier)?.rarity) || roleLabel(tier);
      tierGroup.innerHTML = chip('all', 'All skins', state.cat.counts.skins, state.tier === 'all' && !state.readyOnly)
        + chip('ready', 'Ready', state.cat.skins.filter(isAvailable).length, state.readyOnly)
        + tiers.map(([tier, count]) => chip(tier, labelFor(tier), count, state.tier === tier)).join('');
    }
    const active = $('#activeFilters');
    if (active) {
      const chips = [];
      if (state.favOnly) {
        const count = favorites.filter((item) => item.startsWith('skin-')).length;
        chips.push(`<button class="chip chip--selected" type="button" data-clear-favs><svg class="ic"><use href="#icon-heart"/></svg> Favorites ${fmt(count)} <svg class="ic"><use href="#icon-close"/></svg></button>`);
      }
      if (state.hero) {
        const hero = heroById(state.hero);
        chips.push(`<button class="chip chip--selected" type="button" data-clear-hero>${esc(hero?.name || state.hero)} only <svg class="ic"><use href="#icon-close"/></svg></button>`);
      }
      active.hidden = chips.length === 0;
      active.innerHTML = chips.join('');
    }
  };

  /* ---------- Roster ---------- */
  const filteredHeroes = () => {
    const heroes = state.cat.heroes;
    if (state.role === 'all') return heroes;
    return heroes.filter((hero) => hero.roles.includes(state.role));
  };

  const renderHeroes = () => {
    const scroller = $('#heroScroller');
    if (!scroller) return;
    const list = filteredHeroes();
    scroller.innerHTML = list.map(heroCard).join('');
    scroller.setAttribute('aria-busy', 'false');
    const empty = $('#heroEmpty');
    if (empty) empty.hidden = list.length > 0;
    observeReveals(scroller);
    updateScrollerButtons();
  };

  /* ---------- Skins ---------- */
  const filteredSkins = () => {
    let skins = state.cat.skins;
    if (state.readyOnly) skins = skins.filter(isAvailable);
    if (state.favOnly) {
      const saved = new Set(favorites.filter((item) => item.startsWith('skin-')).map((item) => item.slice(5)));
      skins = skins.filter((skin) => saved.has(skin.id));
    }
    if (state.tier !== 'all') skins = skins.filter((skin) => skin.tier === state.tier);
    if (state.hero) skins = skins.filter((skin) => skin.hero === state.hero);
    return skins;
  };

  const renderSkins = (append = false) => {
    const grid = $('#skinsGrid');
    if (!grid) return;
    const list = filteredSkins();
    const shown = Math.min(state.limit, list.length);

    if (!append) grid.innerHTML = '';
    const existing = append ? grid.childElementCount : 0;
    if (shown > existing) {
      grid.insertAdjacentHTML('beforeend', list.slice(existing, shown).map(skinCard).join(''));
    }
    observeReveals(grid);

    grid.setAttribute('aria-busy', 'false');
    const empty = $('#skinsEmpty');
    if (empty) empty.hidden = list.length > 0;

    const counter = $('#skinsShown');
    if (counter) {
      counter.textContent = list.length
        ? `Showing ${fmt(shown)} of ${fmt(list.length)}`
        : 'No matches';
    }
    const more = $('#loadMore');
    if (more) {
      more.hidden = shown >= list.length;
      more.textContent = '';
      more.insertAdjacentHTML('beforeend', `Load ${fmt(Math.min(PAGE_SIZE, list.length - shown))} more <svg class="ic"><use href="#icon-chevron-right"/></svg>`);
    }
  };

  /* ---------- Featured carousel ---------- */
  const slideHTML = (skin, index, total) => {
    const hero = heroById(skin.hero);
    const available = isAvailable(skin);
    const art = skin.feature || skin.img;
    const words = String(skin.name).split(' ');
    const lead = words.shift() || skin.name;
    const rest = words.join(' ');
    const tag = index === 0 ? 'h1' : 'h2';
    const rarity = skin.rarity || 'Skin';
    const options = available ? downloadOptions(skin) : [];
    const size = sizeLabel(sizeFor(skin));

    return `
    <article class="hero-slide${index === 0 ? ' is-active' : ''}" style="${slideVars(skin.pal)}" role="group" aria-roledescription="slide" aria-label="${index + 1} of ${total}" ${index === 0 ? '' : 'aria-hidden="true" inert'}>
      <div class="hero-slide__copy">
        <p class="eyebrow eyebrow--on-dark"><span class="live-dot"></span>${available ? 'Published drop' : 'Coming soon'} <span class="sep">/</span> ${esc(hero?.name || skin.heroName)}</p>
        <${tag} class="hero-slide__title">${esc(lead)}${rest ? ` <span>${esc(rest)}</span>` : ''}</${tag}>
        <div class="hero-slide__tags">
          <span class="chip chip--dark"><svg class="ic"><use href="#${roleIcon(skin.role)}"/></svg>${esc(roleLabel(skin.role))}</span>
          <span class="chip chip--gold"><svg class="ic"><use href="#icon-star"/></svg>${esc(rarity)}</span>
          <span class="chip chip--dark"><svg class="ic"><use href="#${available ? 'icon-check' : 'icon-lock'}"/></svg>${available ? 'Pack ready' : 'Not available'}</span>
        </div>
        <p class="hero-slide__desc">${esc(skin.heroName)} · <strong>${esc(skin.name)}</strong></p>
        <div class="hero-slide__actions">
          ${available
            ? (options.length
              ? options.map((opt) => `<a class="btn btn--gold" href="${esc(opt.href)}" target="_blank" rel="noopener noreferrer">Download ${esc(opt.label)} <svg class="ic"><use href="#icon-download"/></svg></a>`).join('')
              : `<button class="btn btn--gold" type="button" data-download="${esc(`${skin.heroName} — ${skin.name}`)}">Download skin <svg class="ic"><use href="#icon-download"/></svg></button>`)
            : '<button class="btn btn--gold" type="button" disabled aria-disabled="true">Not available <svg class="ic"><use href="#icon-lock"/></svg></button>'}
          <button class="btn btn--glass" type="button" data-hero-open="${esc(skin.hero)}"><svg class="ic"><use href="#icon-gem"/></svg>View hero</button>
        </div>
        <dl class="hero-slide__stats">
          <div><dt>Pack size</dt><dd>${esc(size)}</dd></div>
          <div><dt>Skin tier</dt><dd>${esc(rarity)}</dd></div>
          <div><dt>Status</dt><dd>${available ? 'Published' : 'Not available'}</dd></div>
        </dl>
      </div>
      <div class="hero-slide__visual" aria-hidden="true">
        ${art ? `<img class="hero-slide__art" src="${esc(art)}" alt="" width="${skin.feature ? 960 : 480}" height="${skin.feature ? 1560 : 780}" ${index === 0 ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async">` : ''}
        <span class="hero-slide__scrim"></span>
        <span class="float-card float-card--tier">
          <span class="float-card__icon"><svg class="ic ic--fill"><use href="#icon-star"/></svg></span>
          <span class="float-card__text"><strong>${esc(rarity)}</strong><small>Skin tier</small></span>
        </span>
        <span class="float-card float-card--rate">
          <span class="float-card__text"><strong>${available ? 'Ready' : 'Locked'}</strong><small>${available ? 'Pack verified' : 'Admin unpublished'}</small></span>
        </span>
        <span class="art-label">${esc(skin.heroName)} / ${esc(skin.name)}</span>
      </div>
    </article>`;
  };

  const initCarousel = () => {
    const heroFrame = $('#heroFrame');
    if (!heroFrame) return;
    const track = $('#heroTrack');
    const slides = $$('.hero-slide', track);
    const dots = $$('.hero__dot', heroFrame);
    const statusEl = $('#heroStatus');
    const progressEl = $('#heroProgress');
    const duration = 7000;
    let index = 0;
    let timer = null;
    let paused = false;

    if (slides.length < 2) {
      if (progressEl) progressEl.style.display = 'none';
      heroFrame.querySelectorAll('.hero__arrow').forEach((btn) => { btn.hidden = true; });
      return;
    }

    const restartProgress = () => {
      if (!progressEl || reduceMotion.matches) return;
      progressEl.classList.remove('is-animating');
      void progressEl.offsetWidth;
      progressEl.classList.add('is-animating');
    };

    const startTimer = () => {
      window.clearInterval(timer);
      if (reduceMotion.matches || paused) return;
      timer = window.setInterval(() => {
        if (document.body.classList.contains('no-scroll')) return;
        go(index + 1, false);
      }, duration);
    };

    const go = (next, user = true) => {
      index = (next + slides.length) % slides.length;
      track.style.transform = `translateX(-${index * 100}%)`;

      slides.forEach((slide, i) => {
        const active = i === index;
        slide.classList.toggle('is-active', active);
        slide.setAttribute('aria-hidden', String(!active));
        if (active) slide.removeAttribute('inert');
        else slide.setAttribute('inert', '');
      });

      dots.forEach((dot, i) => {
        const active = i === index;
        dot.classList.toggle('is-active', active);
        dot.setAttribute('aria-current', String(active));
      });

      if (statusEl) {
        const title = (slides[index].querySelector('.hero-slide__title')?.textContent || '')
          .replace(/\s+/g, ' ').trim();
        statusEl.textContent = `Slide ${index + 1} of ${slides.length}: ${title}`;
      }

      restartProgress();
      if (user) startTimer();
    };

    $('#heroPrev')?.addEventListener('click', () => go(index - 1));
    $('#heroNext')?.addEventListener('click', () => go(index + 1));
    dots.forEach((dot) => dot.addEventListener('click', () => go(Number(dot.dataset.slide))));

    heroFrame.addEventListener('mouseenter', () => {
      paused = true;
      window.clearInterval(timer);
      if (progressEl) progressEl.style.animationPlayState = 'paused';
    });
    heroFrame.addEventListener('mouseleave', () => {
      paused = false;
      if (progressEl) progressEl.style.animationPlayState = '';
      restartProgress();
      startTimer();
    });
    heroFrame.addEventListener('focusin', () => {
      paused = true;
      window.clearInterval(timer);
    });
    heroFrame.addEventListener('focusout', (event) => {
      if (heroFrame.contains(event.relatedTarget)) return;
      paused = false;
      restartProgress();
      startTimer();
    });

    heroFrame.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight') { event.preventDefault(); go(index + 1); }
      if (event.key === 'ArrowLeft') { event.preventDefault(); go(index - 1); }
    });

    let swipeStart = null;
    heroFrame.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse') return;
      swipeStart = event.clientX;
    });
    heroFrame.addEventListener('pointerup', (event) => {
      if (swipeStart === null) return;
      const delta = event.clientX - swipeStart;
      swipeStart = null;
      if (Math.abs(delta) < 40) return;
      go(index + (delta < 0 ? 1 : -1));
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) window.clearInterval(timer);
      else if (!paused) { restartProgress(); startTimer(); }
    });

    if (typeof reduceMotion.addEventListener === 'function') {
      reduceMotion.addEventListener('change', () => {
        if (reduceMotion.matches) window.clearInterval(timer);
        else if (!paused) { restartProgress(); startTimer(); }
      });
    }

    restartProgress();
    startTimer();
  };

  const renderCarousel = () => {
    const track = $('#heroTrack');
    const dots = $('#heroDots');
    if (!track) return;
    const pick = state.cat.featured
      .map((id) => state.cat.skins.find((skin) => skin.id === id))
      .filter(Boolean);
    state.featured = pick;
    if (!pick.length) return;

    track.innerHTML = pick.map((skin, index) => slideHTML(skin, index, pick.length)).join('');
    if (dots) {
      dots.innerHTML = pick.map((skin, index) => `
        <button class="hero__dot${index === 0 ? ' is-active' : ''}" type="button" data-slide="${index}" aria-label="Go to slide ${index + 1}: ${esc(skin.name)}" aria-current="${index === 0}"></button>`).join('');
    }
    initCarousel();
  };

  /* ---------- Horizontal scroller controls ---------- */
  const heroScroller = $('#heroScroller');
  const scrollPrev = $('#heroScrollPrev');
  const scrollNext = $('#heroScrollNext');

  function updateScrollerButtons() {
    if (!heroScroller) return;
    const max = heroScroller.scrollWidth - heroScroller.clientWidth - 2;
    if (scrollPrev) scrollPrev.disabled = heroScroller.scrollLeft <= 2;
    if (scrollNext) scrollNext.disabled = heroScroller.scrollLeft >= max;
  }

  if (heroScroller) {
    const scrollStep = () => heroScroller.clientWidth * 0.72;
    scrollPrev?.addEventListener('click', () => {
      heroScroller.scrollBy({ left: -scrollStep(), behavior: reduceMotion.matches ? 'auto' : 'smooth' });
    });
    scrollNext?.addEventListener('click', () => {
      heroScroller.scrollBy({ left: scrollStep(), behavior: reduceMotion.matches ? 'auto' : 'smooth' });
    });
    heroScroller.addEventListener('scroll', updateScrollerButtons, { passive: true });
    window.addEventListener('resize', updateScrollerButtons);
    updateScrollerButtons();
  }

  /* ---------- Favorites ---------- */
  const FAV_KEY = 'sv-favs';
  let favorites = [];
  try {
    const stored = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    if (Array.isArray(stored)) favorites = stored;
  } catch (err) { favorites = []; }

  const favCountEl = $('#favCount');
  const syncFavorites = () => {
    const saved = new Set(favorites);
    $$('[data-fav]').forEach((btn) => {
      const active = saved.has(btn.dataset.fav);
      btn.classList.toggle('is-fav', active);
      btn.setAttribute('aria-pressed', String(active));
      const label = btn.dataset.label || 'item';
      btn.setAttribute('aria-label', `${active ? 'Remove' : 'Save'} ${label} ${active ? 'from' : 'to'} favorites`);
    });
    if (favCountEl) {
      favCountEl.textContent = String(favorites.length);
      favCountEl.hidden = favorites.length === 0;
    }
  };

  document.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-fav]');
    if (!btn) return;
    const id = btn.dataset.fav;
    const label = btn.dataset.label || 'Skin';
    if (favorites.includes(id)) {
      favorites = favorites.filter((item) => item !== id);
      toast(`Removed ${label} from favorites`);
    } else {
      favorites.push(id);
      toast(`Saved ${label} to favorites`);
    }
    try { localStorage.setItem(FAV_KEY, JSON.stringify(favorites)); } catch (err) { /* storage blocked */ }
    syncFavorites();
    if (state.favOnly) {
      renderFilters();
      renderSkins();
    }
  });

  /* ---------- Reveal helpers / navigation ---------- */
  const flashCard = (card) => {
    if (!card) return;
    card.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'center', inline: 'center' });
    window.setTimeout(() => {
      card.classList.remove('is-flash');
      void card.offsetWidth;
      card.classList.add('is-flash');
      window.setTimeout(() => card.classList.remove('is-flash'), 1600);
    }, reduceMotion.matches ? 20 : 380);
  };

  const revealHero = (id) => {
    state.role = 'all';
    state.favOnly = false;
    state.readyOnly = false;
    renderFilters();
    renderHeroes();
    flashCard($(`.hero-card[data-hero="${id}"]`));
  };

  const openFavorites = () => {
    const count = favorites.filter((item) => item.startsWith('skin-')).length;
    if (!count) {
      toast('No favorite skins yet — tap a heart on any skin to save it.');
      return;
    }
    state.favOnly = true;
    state.hero = null;
    state.tier = 'all';
    state.readyOnly = false;
    state.limit = PAGE_SIZE;
    renderFilters();
    renderSkins();
    toast(`Showing ${count} favorite ${count === 1 ? 'skin' : 'skins'}`);
    window.setTimeout(() => {
      document.getElementById('skins')?.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
    }, 60);
  };

  const revealSkin = (id) => {
    const sorted = state.cat.skins;
    const index = sorted.findIndex((skin) => skin.id === id);
    if (index < 0) return;
    state.hero = null;
    state.tier = 'all';
    state.favOnly = false;
    state.readyOnly = false;
    state.limit = Math.max(PAGE_SIZE, Math.ceil((index + 1) / PAGE_SIZE) * PAGE_SIZE);
    renderFilters();
    renderSkins();
    flashCard($(`.skin-card[data-id="${id}"]`));
  };

  document.addEventListener('click', (event) => {
    const favView = event.target.closest('[data-fav-view]');
    if (favView && !event.target.closest('[data-fav]')) {
      event.preventDefault();
      openFavorites();
      return;
    }

    const heroLink = event.target.closest('[data-hero-open], [data-hero-link]');
    if (heroLink) {
      event.preventDefault();
      const id = heroLink.dataset.heroOpen || heroLink.dataset.heroLink;
      const hero = heroById(id);
      state.hero = id;
      state.tier = 'all';
      state.favOnly = false;
      state.readyOnly = false;
      state.limit = PAGE_SIZE;
      renderFilters();
      renderSkins();
      toast(`Showing ${hero?.name || 'hero'} skins`);
      window.setTimeout(() => {
        document.getElementById('skins')?.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
      }, 60);
      return;
    }

    if (event.target.closest('[data-clear-hero]')) {
      state.hero = null;
      state.limit = PAGE_SIZE;
      renderFilters();
      renderSkins();
      return;
    }

    if (event.target.closest('[data-clear-favs]')) {
      state.favOnly = false;
      state.limit = PAGE_SIZE;
      renderFilters();
      renderSkins();
      return;
    }

    const filterBtn = event.target.closest('[data-filter]');
    if (filterBtn) {
      const group = filterBtn.closest('#heroFilters, #tierFilters');
      const value = filterBtn.dataset.filter;
      if (group?.id === 'heroFilters') {
        state.role = value;
        renderFilters();
        renderHeroes();
      } else if (group?.id === 'tierFilters') {
        if (value === 'ready') {
          state.readyOnly = !state.readyOnly;
          state.tier = 'all';
        } else {
          state.readyOnly = false;
          state.tier = value;
        }
        state.limit = PAGE_SIZE;
        renderFilters();
        renderSkins();
      }
      return;
    }

    const download = event.target.closest('[data-download]');
    if (download) {
      event.preventDefault();
      toast(`No file linked yet for ${download.dataset.download} — attach one in the admin.`);
      return;
    }
    const preview = event.target.closest('[data-preview]');
    if (preview) {
      event.preventDefault();
      toast(`Preview for ${preview.dataset.preview} is coming soon.`);
      return;
    }
    const soon = event.target.closest('[data-soon]');
    if (soon) {
      event.preventDefault();
      toast(`${soon.dataset.soon} — coming soon`);
    }
  });

  $('#loadMore')?.addEventListener('click', () => {
    state.limit += PAGE_SIZE;
    renderSkins(true);
  });

  /* ---------- Search dialog ---------- */
  const modal = $('#searchModal');
  const searchInput = $('#searchInput');
  const resultsEl = $('#searchResults');
  let lastFocused = null;

  const buildIndex = () => {
    const index = [];
    state.cat.heroes.forEach((hero) => {
      index.push({
        kind: 'Hero',
        title: hero.name,
        meta: `${hero.role} · ${fmt(hero.skinCount)} skins · ${fmt(hero.pubCount)} ready`,
        icon: 'icon-gem',
        haystack: `${hero.name} ${hero.roles.join(' ')} ${hero.title || ''} hero`.toLowerCase(),
        hero: hero.id,
      });
    });
    state.cat.skins.forEach((skin) => {
      const available = isAvailable(skin);
      index.push({
        kind: 'Skin',
        title: skin.name,
        meta: `${skin.heroName} · ${skin.rarity || 'Common'} · ${available ? 'Available' : 'Not available'}`,
        icon: available ? 'icon-star' : 'icon-lock',
        haystack: `${skin.name} ${skin.heroName} ${skin.rarity || ''} ${skin.tier || ''} ${available ? 'available' : 'not available'}`.toLowerCase(),
        skin: skin.id,
      });
    });
    state.index = index;
  };

  const highlight = (text, query) => {
    if (!query) return esc(text);
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx < 0) return esc(text);
    return `${esc(text.slice(0, idx))}<mark>${esc(text.slice(idx, idx + query.length))}</mark>${esc(text.slice(idx + query.length))}`;
  };

  const renderResults = (query) => {
    if (!resultsEl) return;
    if (!state.cat) {
      resultsEl.innerHTML = '<p class="search-empty">Loading the vault catalog…</p>';
      return;
    }
    const q = query.trim();
    const lower = q.toLowerCase();
    let matches = lower ? state.index.filter((item) => item.haystack.includes(lower)) : state.index.slice(0, 8);

    if (lower) {
      matches = matches
        .map((item) => {
          let score = 2;
          if (item.title.toLowerCase() === lower) score = 0;
          else if (item.title.toLowerCase().startsWith(lower)) score = 1;
          return { item, score };
        })
        .sort((a, b) => a.score - b.score)
        .map((entry) => entry.item);
    }
    matches = matches.slice(0, 12);

    if (!matches.length) {
      resultsEl.innerHTML = `<p class="search-empty">No heroes or skins match “${esc(q)}”. Try a role, tier or hero name.</p>`;
      return;
    }

    let html = '';
    ['Hero', 'Skin'].forEach((kind) => {
      const group = matches.filter((item) => item.kind === kind);
      if (!group.length) return;
      html += `<p class="search-group-label">${kind === 'Hero' ? 'Heroes' : 'Skins'}</p>`;
      group.forEach((item) => {
        html += `<button type="button" class="search-item" data-target="${state.index.indexOf(item)}">
          <span class="search-item__icon"><svg class="ic"><use href="#${item.icon}"/></svg></span>
          <span class="search-item__text"><strong>${highlight(item.title, lower)}</strong><span>${highlight(item.meta, lower)}</span></span>
          <svg class="ic search-item__arrow"><use href="#icon-arrow-up-right"/></svg>
        </button>`;
      });
    });
    resultsEl.innerHTML = html;
  };

  const closeSearch = () => {
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.classList.remove('no-scroll');
    if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
  };

  const openSearch = (initialQuery = '') => {
    if (!modal || !searchInput) return;
    lastFocused = document.activeElement;
    modal.hidden = false;
    document.body.classList.add('no-scroll');
    searchInput.value = initialQuery;
    renderResults(initialQuery);
    window.setTimeout(() => searchInput.focus(), 30);
  };

  $$('[data-open-search]').forEach((btn) => {
    btn.addEventListener('click', () => openSearch());
  });

  $$('[data-search-query]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const query = btn.dataset.searchQuery || '';
      if (modal && !modal.hidden) {
        searchInput.value = query;
        renderResults(query);
        searchInput.focus();
      } else {
        openSearch(query);
      }
    });
  });

  searchInput?.addEventListener('input', () => renderResults(searchInput.value));
  searchInput?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const first = resultsEl?.querySelector('.search-item');
    if (first) first.click();
  });

  modal?.addEventListener('click', (event) => {
    if (event.target.closest('[data-close-search]')) closeSearch();
  });

  resultsEl?.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-target]');
    if (!btn) return;
    const item = state.index[Number(btn.dataset.target)];
    if (!item) return;
    closeSearch();
    if (item.kind === 'Hero') revealHero(item.hero);
    else revealSkin(item.skin);
  });

  modal?.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusable = $$('input, button', modal).filter((el) => !el.disabled);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeSearch();
      closeMenu();
    }
  });

  /* ---------- Boot ---------- */
  const showLoadError = () => {
    const scroller = $('#heroScroller');
    const grid = $('#skinsGrid');
    const message = '<p class="empty-state">The vault catalog could not be loaded. Refresh the page, or run the site from a local server (the catalog is fetched with JavaScript).</p>';
    if (scroller) { scroller.innerHTML = message; scroller.setAttribute('aria-busy', 'false'); }
    if (grid) { grid.innerHTML = message; grid.setAttribute('aria-busy', 'false'); }
    const status = $('#heroStatus');
    if (status) status.textContent = 'Catalog unavailable';
  };

  const loadJson = async (url) => {
    const response = await fetch(url, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`${url} → ${response.status}`);
    return response.json();
  };

  const boot = async () => {
    observeReveals();
    renderSkeletons();
    try {
      const [catalog, availability, custom] = await Promise.all([
        loadJson(CATALOG_URL),
        loadJson(AVAIL_URL).catch(() => ({ overrides: {} })),
        loadJson(CUSTOM_URL).catch(() => ({ skins: [], links: {} })),
      ]);
      state.cat = catalog;
      state.overrides = (availability && availability.overrides) || {};
      state.links = (custom && custom.links) || {};
      mergeCustom(custom);
      renderStats();
      renderCarousel();
      renderFilters();
      renderHeroes();
      renderSkins();
      buildIndex();
      syncFavorites();
      document.documentElement.dataset.vault = 'ready';
    } catch (error) {
      console.error('SkinVault catalog failed to load:', error);
      showLoadError();
    }
  };

  /* ---------- Misc ---------- */
  const yearEl = $('#year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  boot();
})();
