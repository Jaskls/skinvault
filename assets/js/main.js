/* ==========================================================================
   SkinVault — homepage interactions
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const root = document.documentElement;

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
  const revealEls = $$('.reveal');
  if (reduceMotion.matches || !('IntersectionObserver' in window)) {
    revealEls.forEach((el) => el.classList.add('is-in'));
  } else {
    const revealObserver = new IntersectionObserver((entries, observer) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -30px' });

    revealEls.forEach((el, i) => {
      el.style.setProperty('--d', `${(i % 8) * 40}ms`);
      revealObserver.observe(el);
    });
  }

  /* ---------- Hero carousel ---------- */
  const heroFrame = $('#heroFrame');
  if (heroFrame) {
    const track = $('#heroTrack');
    const slides = $$('.hero-slide', track);
    const dots = $$('.hero__dot', heroFrame);
    const statusEl = $('#heroStatus');
    const progressEl = $('#heroProgress');
    const duration = 7000;
    let index = 0;
    let timer = null;
    let paused = false;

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
  }

  /* ---------- Filters ---------- */
  const setupFilter = (groupId, cardSelector, dataKey, emptyId) => {
    const group = document.getElementById(groupId);
    if (!group) return;
    const buttons = $$('[data-filter]', group);
    const cards = $$(cardSelector);
    const emptyEl = emptyId ? document.getElementById(emptyId) : null;

    const apply = (value) => {
      let visible = 0;
      cards.forEach((card) => {
        const show = value === 'all' || card.dataset[dataKey] === value;
        card.classList.toggle('is-hidden', !show);
        if (show) visible += 1;
      });
      if (emptyEl) emptyEl.hidden = visible > 0;
      document.dispatchEvent(new CustomEvent('sv:filter'));
    };

    group.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-filter]');
      if (!btn) return;
      buttons.forEach((button) => {
        const active = button === btn;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      apply(btn.dataset.filter);
    });

    apply('all');
  };

  setupFilter('heroFilters', '#heroScroller .hero-card', 'role', 'heroEmpty');
  setupFilter('tierFilters', '#skinsGrid .skin-card', 'tier', 'skinsEmpty');

  /* ---------- Horizontal scroller controls ---------- */
  const heroScroller = $('#heroScroller');
  const scrollPrev = $('#heroScrollPrev');
  const scrollNext = $('#heroScrollNext');
  const updateScrollerButtons = () => {
    if (!heroScroller) return;
    const max = heroScroller.scrollWidth - heroScroller.clientWidth - 2;
    if (scrollPrev) scrollPrev.disabled = heroScroller.scrollLeft <= 2;
    if (scrollNext) scrollNext.disabled = heroScroller.scrollLeft >= max;
  };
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
    document.addEventListener('sv:filter', updateScrollerButtons);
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
  });
  syncFavorites();

  /* ---------- Download / preview / placeholder links ---------- */
  document.addEventListener('click', (event) => {
    const download = event.target.closest('[data-download]');
    if (download) {
      event.preventDefault();
      toast(`Preparing ${download.dataset.download} — demo download`);
      return;
    }
    const preview = event.target.closest('[data-preview]');
    if (preview) {
      event.preventDefault();
      toast(`Preview for ${preview.dataset.preview} is coming soon`);
      return;
    }
    const soon = event.target.closest('[data-soon]');
    if (soon) {
      event.preventDefault();
      toast(`${soon.dataset.soon} — coming soon`);
    }
  });

  /* ---------- Search dialog ---------- */
  const modal = $('#searchModal');
  const searchInput = $('#searchInput');
  const resultsEl = $('#searchResults');
  let lastFocused = null;

  const searchIndex = [];
  $$('.hero-card').forEach((card) => {
    const name = card.dataset.name || '';
    const role = card.querySelector('.role')?.textContent?.trim() || '';
    searchIndex.push({
      kind: 'Hero',
      title: name,
      meta: role,
      target: card,
      icon: 'icon-gem',
      haystack: `${name} ${role} hero`.toLowerCase(),
    });
  });
  $$('.skin-card').forEach((card) => {
    const name = card.dataset.name || '';
    const hero = card.dataset.hero || '';
    const tier = card.dataset.tier || '';
    const role = card.querySelector('.skin-card__hero span')?.textContent?.trim() || '';
    searchIndex.push({
      kind: 'Skin',
      title: name,
      meta: `${hero}${role ? ` · ${role}` : ''} · ${tier}`,
      target: card,
      icon: 'icon-star',
      haystack: `${name} ${hero} ${tier} ${role} skin`.toLowerCase(),
    });
  });

  const escapeHtml = (value) => value.replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));

  const highlight = (text, query) => {
    if (!query) return escapeHtml(text);
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx < 0) return escapeHtml(text);
    return `${escapeHtml(text.slice(0, idx))}<mark>${escapeHtml(text.slice(idx, idx + query.length))}</mark>${escapeHtml(text.slice(idx + query.length))}`;
  };

  const renderResults = (query) => {
    if (!resultsEl) return;
    const q = query.trim();
    const lower = q.toLowerCase();
    const matches = (lower ? searchIndex.filter((item) => item.haystack.includes(lower)) : searchIndex.slice(0, 8)).slice(0, 12);

    if (!matches.length) {
      resultsEl.innerHTML = `<p class="search-empty">No heroes or skins match “${escapeHtml(q)}”. Try a role, tier or hero name.</p>`;
      return;
    }

    let html = '';
    ['Hero', 'Skin'].forEach((kind) => {
      const group = matches.filter((item) => item.kind === kind);
      if (!group.length) return;
      html += `<p class="search-group-label">${kind === 'Hero' ? 'Heroes' : 'Skins'}</p>`;
      group.forEach((item) => {
        html += `<button type="button" class="search-item" data-target="${searchIndex.indexOf(item)}">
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
    const item = searchIndex[Number(btn.dataset.target)];
    if (!item) return;
    closeSearch();

    const filterGroup = item.kind === 'Hero' ? $('#heroFilters') : $('#tierFilters');
    const allBtn = filterGroup?.querySelector('[data-filter="all"]');
    if (allBtn && !allBtn.classList.contains('is-active')) allBtn.click();

    window.setTimeout(() => {
      item.target.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'center' });
      item.target.classList.remove('is-flash');
      void item.target.offsetWidth;
      item.target.classList.add('is-flash');
      window.setTimeout(() => item.target.classList.remove('is-flash'), 1600);
    }, 120);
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

  /* ---------- Misc ---------- */
  const yearEl = $('#year');
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());
})();
