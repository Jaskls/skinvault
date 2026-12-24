/* ==========================================================================
   JayScript — rewarded ad unlock gate (scaffold)

   Disabled by default so every download link opens its existing SafelinkU
   gate immediately. When an approved rewarded-ad network is connected:
     1. Implement showRewardedAd() below using the network's completion event.
     2. Flip CONFIG.enabled to true.
     3. Allowlist only that network's required origins in _headers CSP.
     4. Add the network's loader script to index.html if it needs one.
   ========================================================================== */
(() => {
  'use strict';

  const CONFIG = {
    enabled: false,            // Keep false until a rewarded ad network is approved.
    unlockScope: 'skin',       // 'skin': one ad unlocks ZIP + 3105 for that skin per tab session.
    noFillUnlocks: true,       // Never strand a visitor when no ad fills or the ad errors.
    providerTimeoutMs: 180000, // Safety timeout if a provider promise never settles.
    sessionKey: 'sv-reward-unlocked',
  };

  /*
   * Rewarded ad adapter.
   *
   * Return a Promise that resolves to one of:
   *   { status: 'completed' }   Visitor watched the ad to the end → unlock.
   *   { status: 'closed' }      Visitor closed/declined early → stay locked.
   *   { status: 'unavailable' } No ad filled → follows CONFIG.noFillUnlocks.
   *   { status: 'error' }       Player/network error → follows CONFIG.noFillUnlocks.
   *
   * `ctx` = { stage, skinId, kind, kindLabel, skinLabel }
   *   stage: visible container inside the modal where a web player can mount.
   *
   * No ad network is connected yet (pre-launch; no approved account).
   */
  const defaultProvider = async () => ({ status: 'unavailable' });
  let showRewardedAd = defaultProvider;

  const gate = document.getElementById('rewardGate');
  const panel = gate ? gate.querySelector('.reward-gate__panel') : null;
  const watchBtn = document.getElementById('rewardWatch');
  const watchText = document.getElementById('rewardWatchText');
  const dismissBtn = document.getElementById('rewardDismiss');
  const titleEl = document.getElementById('rewardTitle');
  const descLead = document.getElementById('rewardDescLead');
  const targetEl = document.getElementById('rewardTarget');
  const noteEl = document.getElementById('rewardNote');
  const statusEl = document.getElementById('rewardStatus');
  const stageEl = document.getElementById('rewardGateStage');
  if (!gate || !panel || !watchBtn || !dismissBtn || !stageEl) return;

  const $ = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => Array.from(ctx.querySelectorAll(sel));
  const setText = (el, text) => { if (el) el.textContent = text; };
  const setHidden = (el, hidden) => { if (el) el.hidden = Boolean(hidden); };

  const isLocalTest = (
    window.location.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname)
  );

  /* ---------- Unlock state (per tab session) ---------- */
  const loadUnlocked = () => {
    try {
      const raw = JSON.parse(window.sessionStorage.getItem(CONFIG.sessionKey) || '[]');
      return new Set(Array.isArray(raw) ? raw.filter((item) => typeof item === 'string') : []);
    } catch (err) {
      return new Set();
    }
  };

  const unlocked = loadUnlocked();
  const saveUnlocked = () => {
    try {
      window.sessionStorage.setItem(CONFIG.sessionKey, JSON.stringify(Array.from(unlocked)));
    } catch (err) {
      /* Session storage may be blocked; the in-memory set still works for this page. */
    }
  };

  const downloadKey = (skinId, kind) => `download:${skinId}:${kind}`;
  const isUnlocked = (skinId, kind) => {
    if (!skinId) return false;
    return unlocked.has(`skin:${skinId}`) || unlocked.has(downloadKey(skinId, kind));
  };
  const markUnlocked = (skinId, kind) => {
    if (!skinId) return;
    if (CONFIG.unlockScope === 'skin') unlocked.add(`skin:${skinId}`);
    else unlocked.add(downloadKey(skinId, kind));
    saveUnlocked();
  };

  /* ---------- Modal state ---------- */
  let active = null;      // { link, skinId, kind, kindLabel, skinLabel, href, token, fallback }
  let lastFocus = null;

  const pageChrome = () => [$('#siteHeader'), $('#main'), $('.site-footer')];
  const setPageInert = (value) => {
    pageChrome().forEach((el) => el && el.toggleAttribute('inert', value));
  };
  const otherOverlayOpen = () => {
    const search = document.getElementById('searchModal');
    const menu = document.getElementById('mobileMenu');
    return Boolean((search && !search.hidden) || (menu && !menu.hidden));
  };

  const focusables = () => $$('button:not([disabled]):not([hidden]), a[href]', panel)
    .filter((el) => !el.hidden && el.getClientRects().length > 0);

  const setState = (state) => {
    if (!active) return;
    panel.dataset.state = state;
    setText(targetEl, `${active.kindLabel} · ${active.skinLabel}`);

    let title = 'Unlock this download';
    let lead = 'Watch a short ad to unlock';
    let status = '';
    let watch = 'Watch ad & unlock';
    let dismiss = 'Not now';
    let showWatch = true;
    let showDismiss = true;
    let showNote = true;
    let showStage = false;

    switch (state) {
      case 'loading':
        title = 'Loading ad…';
        lead = 'Preparing a rewarded ad for';
        status = 'Loading ad — please wait.';
        dismiss = 'Cancel';
        showWatch = false;
        showNote = false;
        showStage = true;
        break;
      case 'success':
        title = 'Download unlocked';
        lead = active.fallback === 'error'
          ? "The ad couldn't load, so this download is unlocked:"
          : active.fallback === 'unavailable'
            ? 'No ad was available, so this download is unlocked:'
            : 'Ad completed — this download is unlocked:';
        watch = 'Continue to download';
        showDismiss = false;
        showNote = false;
        break;
      case 'closed':
        title = 'Ad not finished';
        lead = 'Watch the full ad to unlock';
        status = 'The ad closed before it finished, so the download is still locked. Watch the full ad to unlock it.';
        watch = 'Try again';
        dismiss = 'Cancel';
        showNote = false;
        break;
      case 'unavailable':
        title = 'No ad available';
        lead = 'No ad is available right now for';
        status = 'Please try again in a moment.';
        watch = 'Try again';
        dismiss = 'Cancel';
        showNote = false;
        break;
      case 'error':
        title = "Ad couldn't load";
        lead = 'Watch a short ad to unlock';
        status = 'The ad could not load. Please try again.';
        watch = 'Try again';
        dismiss = 'Cancel';
        showNote = false;
        break;
      default: // offer
        break;
    }

    setText(titleEl, title);
    setText(descLead, lead);
    setText(watchText, watch);
    setText(dismissBtn, dismiss);
    setText(statusEl, status);
    setHidden(watchBtn, !showWatch);
    setHidden(dismissBtn, !showDismiss);
    setHidden(noteEl, !showNote);
    setHidden(stageEl, !showStage);
    if (!showStage) stageEl.replaceChildren();

    if (state === 'loading') dismissBtn.focus();
    else watchBtn.focus();
  };

  const closeGate = ({ restoreFocus = true } = {}) => {
    if (gate.hidden) return;
    active = null;
    gate.hidden = true;
    stageEl.replaceChildren();
    if (!otherOverlayOpen()) {
      document.body.classList.remove('no-scroll');
      setPageInert(false);
    }
    if (restoreFocus && lastFocus && lastFocus.isConnected) {
      lastFocus.focus();
    }
    lastFocus = null;
  };

  const openGate = (link) => {
    const skinId = link.dataset.skinId || '';
    if (!skinId) return;
    if (!gate.hidden) closeGate({ restoreFocus: false });
    lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : link;
    active = {
      link,
      skinId,
      kind: link.dataset.kind || '',
      kindLabel: link.dataset.kindLabel || 'download',
      skinLabel: link.dataset.skinLabel || 'this skin',
      href: link.href,
      token: null,
      fallback: null,
    };
    gate.hidden = false;
    document.body.classList.add('no-scroll');
    setPageInert(true);
    setState('offer');
  };

  const startAd = async () => {
    if (!active) return;
    const ctx = {
      stage: stageEl,
      skinId: active.skinId,
      kind: active.kind,
      kindLabel: active.kindLabel,
      skinLabel: active.skinLabel,
    };
    const token = Symbol('reward-ad');
    active.token = token;
    active.fallback = null;
    setState('loading');

    let timer = 0;
    const timeout = new Promise((resolve) => {
      timer = window.setTimeout(() => resolve({ status: 'error' }), CONFIG.providerTimeoutMs);
    });

    let result;
    try {
      const started = Promise.resolve().then(() => showRewardedAd(ctx));
      result = await Promise.race([started, timeout]);
    } catch (error) {
      result = { status: 'error' };
    } finally {
      window.clearTimeout(timer);
    }

    if (!active || active.token !== token || gate.hidden) return;
    const status = result && typeof result.status === 'string' ? result.status : 'error';

    if (status === 'completed') {
      markUnlocked(active.skinId, active.kind);
      setState('success');
      return;
    }
    if (status === 'closed') {
      setState('closed');
      return;
    }
    if (status === 'unavailable' || status === 'error') {
      if (CONFIG.noFillUnlocks) {
        active.fallback = status;
        markUnlocked(active.skinId, active.kind);
        setState('success');
      } else {
        setState(status);
      }
      return;
    }
    setState('error');
  };

  const continueToDownload = () => {
    if (!active || panel.dataset.state !== 'success') return;
    const { link, href } = active;
    closeGate({ restoreFocus: false });
    if (link && link.isConnected) {
      link.click();
    } else if (href) {
      window.open(href, '_blank', 'noopener');
    }
  };

  /* ---------- Events ---------- */
  document.addEventListener('click', (event) => {
    if (!CONFIG.enabled || !(event.target instanceof Element)) return;
    const link = event.target.closest('a[data-download-link]');
    if (!link) return;
    const skinId = link.dataset.skinId || '';
    const kind = link.dataset.kind || '';
    if (isUnlocked(skinId, kind)) return;
    event.preventDefault();
    openGate(link);
  }, true);

  watchBtn.addEventListener('click', () => {
    if (!active) return;
    const state = panel.dataset.state;
    if (state === 'success') continueToDownload();
    else if (state === 'offer' || state === 'closed' || state === 'error' || state === 'unavailable') startAd();
  });

  dismissBtn.addEventListener('click', () => closeGate({ restoreFocus: true }));
  gate.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-close-reward-gate]')) {
      closeGate({ restoreFocus: true });
    }
  });

  document.addEventListener('keydown', (event) => {
    if (gate.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeGate({ restoreFocus: true });
      return;
    }
    if (event.key !== 'Tab') return;
    const items = focusables();
    if (!items.length) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    if (!panel.contains(document.activeElement)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  /* Local-only test hook (http://127.0.0.1 / localhost). Never present on the live site. */
  if (isLocalTest) {
    window.JayScriptRewardedAdsTest = {
      config: CONFIG,
      enable() { CONFIG.enabled = true; },
      disable() { CONFIG.enabled = false; },
      setProvider(fn) { showRewardedAd = typeof fn === 'function' ? fn : defaultProvider; },
      resetProvider() { showRewardedAd = defaultProvider; },
      clearUnlocked() { unlocked.clear(); saveUnlocked(); },
      unlocked() { return Array.from(unlocked); },
    };
  }
})();
