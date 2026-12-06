/*!
 * RoK Betrayal Tracker — content script (v3)
 *
 * Design rules this file is built around:
 *  1. A badge is affixed to the *kingdom data* of a row, never to a text leaf
 *     the host framework is free to rewrite. Every badge carries
 *     data-rok-badge-for="<kingdom>" and is revalidated against its anchor
 *     before every scan. Nothing is ever marked "handled" on a host node, so
 *     a recycled virtual-scroller row can never keep a stale emoji.
 *  2. Host elements are never given layout properties. The badge is its own
 *     inline element inserted after the kingdom text.
 *  3. Kingdom detection is contextual per site: an explicit #1234, a known
 *     kingdom column, or a /kingdom/1234 link. A bare number is only read
 *     from a cell whose header or metadata says kingdom/kd.
 */

(() => {
  'use strict';

  const BADGE_CLASS = 'rok-badge';
  const BADGE_ATTR = 'data-rok-badge-for';
  const TOOLTIP_CLASS = 'rok-tip';
  const MIN_KINGDOM = 100;
  const MAX_KINGDOM = 9999;

  const state = {
    data: {},
    enabled: true,
    ready: false,
    scanning: false,
    ticking: false,
  };

  const badgeAnchors = new WeakMap(); // badge element -> anchor element
  let tooltip = null;
  let tooltipBadge = null;
  let tooltipPinned = false;
  let hideTimer = 0;
  let scheduled = 0;
  let heartbeatTicks = 0;

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  const isObject = (value) => value !== null && typeof value === 'object';

  function normalizeKingdom(raw) {
    if (raw === null || raw === undefined) return null;
    const digits = String(raw).replace(/[^\d]/g, '');
    if (!digits || digits.length < 3 || digits.length > 4) return null;
    const n = Number(digits);
    if (!Number.isFinite(n) || n < MIN_KINGDOM || n > MAX_KINGDOM) return null;
    return String(n);
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (!el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true })) return false;
      } catch (_) {
        /* older signature */
      }
    }
    if (el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  /** textContent with any of our own badge glyphs removed. */
  function cleanText(el) {
    if (!el) return '';
    let text = el.textContent || '';
    for (const badge of el.querySelectorAll('.' + BADGE_CLASS)) {
      text = text.split(badge.textContent || '').join('');
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  function attrText(el) {
    if (!el || !el.getAttribute) return '';
    return [el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('data-kingdom')]
      .filter(Boolean)
      .join(' ');
  }

  function hasKingdomWord(value) {
    return /(^|[^a-z])(kingdom|kingdoms|kd)([^a-z]|$)/i.test(value || '');
  }

  /* ------------------------------------------------------------------ *
   * Deep DOM access (open shadow roots + same-origin iframes)
   * ------------------------------------------------------------------ */

  let rootsCache = null;
  let rootsCacheAt = 0;

  function deepRoots() {
    // Walking every element of a stats table is not free; the root list only
    // changes when a frame or shadow host is attached, so cache it briefly.
    const now = performance.now();
    if (rootsCache && now - rootsCacheAt < 4000) return rootsCache;

    const roots = [document];
    const queue = [document];
    let guard = 0;
    while (queue.length && guard < 200) {
      guard += 1;
      const root = queue.shift();
      let hosts = [];
      try {
        hosts = root.querySelectorAll('*');
      } catch (_) {
        continue;
      }
      for (const el of hosts) {
        if (el.shadowRoot) {
          roots.push(el.shadowRoot);
          queue.push(el.shadowRoot);
        }
        if (el.tagName === 'IFRAME') {
          try {
            const doc = el.contentDocument;
            if (doc && !roots.includes(doc)) {
              roots.push(doc);
              queue.push(doc);
            }
          } catch (_) {
            /* cross-origin frame: its own content-script instance handles it */
          }
        }
      }
    }
    rootsCache = roots;
    rootsCacheAt = now;
    return roots;
  }

  function queryDeep(selector) {
    const out = [];
    for (const root of deepRoots()) {
      try {
        out.push(...root.querySelectorAll(selector));
      } catch (_) {
        /* selector unsupported in this root */
      }
    }
    return out;
  }

  function findAnchorIn(cell, pattern) {
    if (!cell) return null;
    const nodes = cell.querySelectorAll('span, div, b, strong, a');
    for (const node of nodes) {
      if (node.children.length) continue;
      if (pattern.test(cleanText(node))) return node;
    }
    return pattern.test(cleanText(cell)) ? cell : null;
  }

  /* ------------------------------------------------------------------ *
   * Kingdom extraction
   * ------------------------------------------------------------------ */

  const HASH_TEXT = /^#\s*(\d{3,4})$/;
  const BARE_TEXT = /^(\d{3,4})$/;
  const LINK_PATH = /(?:kingdom|kingdoms|kd)\/(\d{3,4})(?:[/?#]|$)/i;
  const META_KINGDOM = /(?:^|[^a-z])(?:kd|kingdom)\s*#?\s*(\d{3,4})(?![0-9])/i;

  /** True when the surrounding structure says "this number is a kingdom". */
  function hasKingdomContext(el) {
    let node = el;
    let depth = 0;
    while (node && node !== document.documentElement && depth < 5) {
      const colId = node.getAttribute ? node.getAttribute('col-id') : '';
      if (colId && /kingdom|^kd$/i.test(colId)) return true;
      const className = typeof node.className === 'string' ? node.className : '';
      if (/(^|[^a-z])(kingdom|kingdoms|kd)([^a-z]|$)/i.test(className)) return true;
      if (hasKingdomWord(attrText(node))) return true;
      if (node.tagName === 'TD' || (node.getAttribute && node.getAttribute('role') === 'gridcell')) {
        const table = node.closest('table');
        const index = node.cellIndex;
        if (table && typeof index === 'number' && index >= 0) {
          const headers = table.querySelectorAll('thead th');
          if (headers[index] && hasKingdomWord(headers[index].textContent)) return true;
        }
        const aria = node.getAttribute('aria-colindex');
        if (aria) {
          const grid = node.closest('[role="grid"], [role="table"]');
          const header = grid && grid.querySelector('[role="columnheader"][aria-colindex="' + aria + '"]');
          if (header && hasKingdomWord(header.textContent)) return true;
        }
      }
      node = node.parentElement;
      depth += 1;
    }
    return false;
  }

  /** True when the node sits in a rank/position column — never a kingdom. */
  function looksLikeRank(el) {
    let node = el;
    let depth = 0;
    while (node && depth < 4) {
      const colId = (node.getAttribute && node.getAttribute('col-id')) || '';
      const className = typeof node.className === 'string' ? node.className : '';
      if (/rank|position|place|ordinal/i.test(colId) || /(^|[-_])(rank|position|place)([-_]|$)/i.test(className)) {
        return true;
      }
      node = node.parentElement;
      depth += 1;
    }
    const cell = el.closest('td, [role="gridcell"]');
    if (cell && typeof cell.cellIndex === 'number' && cell.cellIndex >= 0) {
      const table = cell.closest('table');
      const head = table && table.querySelectorAll('thead th')[cell.cellIndex];
      if (head && /rank|position|^#$/i.test(head.textContent.trim())) return true;
    }
    return false;
  }

  function kingdomOf(el) {
    if (!el) return null;

    const href = el.getAttribute && el.getAttribute('href');
    if (href) {
      const m = href.match(LINK_PATH);
      if (m) return normalizeKingdom(m[1]);
    }
    const link = el.closest && el.closest('a[href]');
    if (link) {
      const m = (link.getAttribute('href') || '').match(LINK_PATH);
      if (m) return normalizeKingdom(m[1]);
    }

    const meta = attrText(el);
    if (meta) {
      const m = meta.match(META_KINGDOM);
      if (m) return normalizeKingdom(m[1]);
    }

    const text = cleanText(el);
    const hash = text.match(HASH_TEXT);
    if (hash && !looksLikeRank(el)) return normalizeKingdom(hash[1]);

    const bare = text.match(BARE_TEXT);
    if (bare && hasKingdomContext(el)) return normalizeKingdom(bare[1]);

    return null;
  }

  /* ------------------------------------------------------------------ *
   * Row identity
   * ------------------------------------------------------------------ */

  function rowOf(el) {
    if (!el) return null;
    return (
      el.closest('tr, [role="row"], .ag-row, [data-row-index], .p-virtualscroller-content > *') ||
      el.closest('.p-virtualscroller-item') ||
      el.parentElement
    );
  }

  /* ------------------------------------------------------------------ *
   * Per-site adapters
   *
   * Each returns candidates: { el, kingdom, row, quality }
   * quality: 3 = explicit kingdom container, 2 = kingdom column/link,
   *          1 = explicit #id text.
   * ------------------------------------------------------------------ */

  /* Heroscroll: PrimeVue virtual scroller. Compact rows repeat the kingdom
   * cell twice (desktop + mobile copy); cards render a single copy. The
   * kingdom is always rendered as an explicit #1234. */
  function collectHeroscroll() {
    const out = [];
    for (const node of queryDeep('span, div, a, b, strong')) {
      if (node.children.length !== 0) continue;
      const text = cleanText(node);
      if (!HASH_TEXT.test(text)) continue;
      if (looksLikeRank(node)) continue;
      const kingdom = normalizeKingdom(text.replace('#', ''));
      if (!kingdom) continue;
      out.push({ el: node, kingdom, row: rowOf(node), quality: 3 });
    }
    return out;
  }

  /* ROKSTATS: real <table>. The "KD" column holds a bare number; other
   * columns hold ranks and 4-digit KvK ids, so only that column is read. */
  function collectTableKingdoms() {
    const out = [];
    for (const table of queryDeep('table')) {
      const headerCells = Array.from(table.querySelectorAll('thead th'));
      const index = headerCells.findIndex((th) => /^(kd|kingdom|kingdoms)$/i.test(th.textContent.replace(/\s+/g, ' ').trim()));
      if (index < 0) continue;
      for (const row of table.querySelectorAll('tbody tr')) {
        const cell = row.cells && row.cells[index];
        if (!cell) continue;
        const anchor = findAnchorIn(cell, BARE_TEXT) || (BARE_TEXT.test(cleanText(cell)) ? cell : null);
        if (!anchor) continue;
        const kingdom = normalizeKingdom(cleanText(anchor));
        if (kingdom) out.push({ el: anchor, kingdom, row, quality: 3 });
      }
    }
    for (const link of queryDeep('a[href*="/kingdom"]')) {
      const kingdom = kingdomOf(link);
      if (kingdom) out.push({ el: link, kingdom, row: rowOf(link), quality: 2 });
    }
    return out;
  }

  /* ProKingdoms: AG Grid. Rows expose row-id="<kingdom>" and the kingdom
   * cell is [col-id="kingdom"]; the neighbouring rank cell prints "#3161",
   * which must never be mistaken for a kingdom. */
  function collectProKingdoms() {
    const out = [];
    for (const row of queryDeep('[role="row"][row-id]')) {
      const kingdom = normalizeKingdom(row.getAttribute('row-id'));
      if (!kingdom) continue;
      const cell = row.querySelector('[col-id="kingdom"]');
      if (!cell) continue;
      const anchor = findAnchorIn(cell, BARE_TEXT) || findAnchorIn(cell, HASH_TEXT) || cell;
      out.push({ el: anchor, kingdom, row, quality: 3 });
    }
    for (const cell of queryDeep('[col-id="kingdom"]')) {
      const anchor = findAnchorIn(cell, BARE_TEXT) || findAnchorIn(cell, HASH_TEXT);
      if (!anchor) continue;
      const kingdom = normalizeKingdom(cleanText(anchor).replace('#', ''));
      if (kingdom) out.push({ el: anchor, kingdom, row: rowOf(cell), quality: 3 });
    }
    return out;
  }

  /* Statsmaster: SPA that renders kingdom chips with title="KD 1026 · …".
   * The document keeps painting after load, so a bounded heartbeat re-scans
   * for a short while instead of an endless timer. */
  function collectStatsmaster() {
    const out = [];
    for (const node of queryDeep('[title*="KD "], [aria-label*="KD "]')) {
      const kingdom = kingdomOf(node);
      if (kingdom) out.push({ el: node, kingdom, row: rowOf(node), quality: 3 });
    }
    return out;
  }

  /* Generic, deliberately conservative fallback for secondary pages of a
   * supported host: explicit #1234 or /kingdom/1234 only. */
  function collectGeneric() {
    const out = [];
    for (const node of queryDeep('a[href*="/kingdom"], a[href*="/kingdoms"]')) {
      const kingdom = kingdomOf(node);
      if (kingdom) out.push({ el: node, kingdom, row: rowOf(node), quality: 2 });
    }
    for (const node of queryDeep('span, b, strong, div, td, [role="gridcell"]')) {
      if (node.children.length !== 0) continue;
      const text = cleanText(node);
      if (!HASH_TEXT.test(text)) continue;
      if (looksLikeRank(node)) continue;
      const kingdom = normalizeKingdom(text.replace('#', ''));
      if (kingdom) out.push({ el: node, kingdom, row: rowOf(node), quality: 1 });
    }
    for (const node of queryDeep('[col-id="kingdom"]')) {
      const anchor = findAnchorIn(node, BARE_TEXT) || findAnchorIn(node, HASH_TEXT);
      if (!anchor) continue;
      const kingdom = normalizeKingdom(cleanText(anchor).replace('#', ''));
      if (kingdom) out.push({ el: anchor, kingdom, row: rowOf(node), quality: 2 });
    }
    return out;
  }

  const ADAPTERS = [
    { id: 'heroscroll', host: /(^|\.)heroscroll\.com$/, collect: collectHeroscroll },
    { id: 'rokstats', host: /(^|\.)rokstats\.online$/, collect: collectTableKingdoms },
    { id: 'prokingdoms', host: /(^|\.)prokingdoms\.com$/, collect: collectProKingdoms },
    { id: 'statsmaster', host: /(^|\.)statsmasterdatahub\.com$/, collect: collectStatsmaster },
  ];

  function activeAdapter() {
    const host = location.hostname.toLowerCase();
    return ADAPTERS.find((adapter) => adapter.host.test(host)) || null;
  }

  /* ------------------------------------------------------------------ *
   * Theme detection (the host page, not just the OS preference)
   * ------------------------------------------------------------------ */

  function detectTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (!m) return 'dark';
      const alpha = m[4] === undefined ? 1 : Number(m[4]);
      if (alpha < 0.2) return 'dark';
      const luminance = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      return luminance > 0.6 ? 'light' : 'dark';
    } catch (_) {
      return 'dark';
    }
  }

  /* ------------------------------------------------------------------ *
   * Tooltip — one portal on document.body, fixed positioning, flip + clamp
   * ------------------------------------------------------------------ */

  function ensureTooltip() {
    if (tooltip && tooltip.isConnected) return tooltip;
    tooltip = document.createElement('div');
    tooltip.className = TOOLTIP_CLASS;
    tooltip.setAttribute('role', 'dialog');
    tooltip.setAttribute('aria-live', 'polite');
    tooltip.hidden = true;
    tooltip.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    tooltip.addEventListener('mouseleave', () => scheduleHide());
    document.body.appendChild(tooltip);
    return tooltip;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (tooltipPinned) return;
      hideTooltip();
    }, 180);
  }

  function hideTooltip() {
    if (tooltip) tooltip.hidden = true;
    if (tooltipBadge) tooltipBadge.setAttribute('aria-expanded', 'false');
    tooltipBadge = null;
    tooltipPinned = false;
  }

  function evidenceRows(entries) {
    const latest = entries[0] || {};
    return [
      ['Type', latest.type || 'Reported betrayal'],
      ['Source', latest.source || 'Community database'],
      ['Reported', latest.reportedOn || 'Date not recorded'],
    ];
  }

  function renderTooltip(kingdom, entries) {
    const tip = ensureTooltip();
    tip.textContent = '';

    const head = document.createElement('div');
    head.className = 'rok-tip__head';

    const glyph = document.createElement('span');
    glyph.className = 'rok-tip__glyph';
    glyph.textContent = '💩';
    glyph.setAttribute('aria-hidden', 'true');
    head.appendChild(glyph);

    const title = document.createElement('span');
    title.className = 'rok-tip__title';
    title.textContent = 'Kingdom ' + kingdom;
    head.appendChild(title);
    tip.appendChild(head);

    const list = document.createElement('dl');
    list.className = 'rok-tip__list';
    for (const [label, value] of evidenceRows(entries)) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = String(value);
      list.appendChild(dt);
      list.appendChild(dd);
    }
    tip.appendChild(list);

    if (entries.length > 1) {
      const more = document.createElement('p');
      more.className = 'rok-tip__more';
      more.textContent = '+' + (entries.length - 1) + ' more report' + (entries.length > 2 ? 's' : '');
      tip.appendChild(more);
    }

    const link = document.createElement('a');
    link.className = 'rok-tip__link';
    link.href = entries[0] && entries[0].link ? entries[0].link : '#';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open evidence';
    tip.appendChild(link);

    return tip;
  }

  function placeTooltip(anchor, tip) {
    const rect = anchor.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    let top = rect.top - height - gap;
    if (top < margin) top = rect.bottom + gap;
    if (top + height > viewportH - margin) top = Math.max(margin, viewportH - height - margin);

    let left = rect.left + rect.width / 2 - width / 2;
    left = Math.min(Math.max(margin, left), viewportW - width - margin);

    tip.style.top = Math.round(top) + 'px';
    tip.style.left = Math.round(left) + 'px';
  }

  function showTooltip(badge, anchor) {
    const kingdom = badge.getAttribute(BADGE_ATTR);
    const entries = state.data[kingdom];
    if (!entries || !entries.length) return;
    clearTimeout(hideTimer);
    tooltipBadge = badge;
    badge.setAttribute('aria-expanded', 'true');
    const tip = renderTooltip(kingdom, entries);
    tip.dataset.theme = detectTheme();
    tip.hidden = false;
    placeTooltip(anchor || badge, tip);
  }

  /* ------------------------------------------------------------------ *
   * Badge creation
   * ------------------------------------------------------------------ */

  function createBadge(kingdom, entries) {
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.setAttribute(BADGE_ATTR, kingdom);
    badge.setAttribute('role', 'button');
    badge.setAttribute('tabindex', '0');
    badge.setAttribute('aria-expanded', 'false');
    const count = entries.length;
    badge.setAttribute(
      'aria-label',
      'Kingdom ' + kingdom + ' flagged in the betrayal database' +
        (count > 1 ? ' (' + count + ' reports)' : '') + '. Press Enter for details.'
    );
    badge.title = 'Kingdom ' + kingdom + ' flagged — press Enter for details';

    const glyph = document.createElement('span');
    glyph.className = 'rok-badge__glyph';
    glyph.textContent = '💩';
    glyph.setAttribute('aria-hidden', 'true');
    badge.appendChild(glyph);

    badge.addEventListener('mouseenter', () => {
      tooltipPinned = false;
      showTooltip(badge, badgeAnchors.get(badge) || badge);
    });
    badge.addEventListener('mouseleave', scheduleHide);
    badge.addEventListener('focus', () => {
      tooltipPinned = false;
      showTooltip(badge, badgeAnchors.get(badge) || badge);
    });
    badge.addEventListener('blur', scheduleHide);
    badge.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (tooltipBadge === badge && tooltip && !tooltip.hidden) {
        hideTooltip();
      } else {
        tooltipPinned = true;
        showTooltip(badge, badgeAnchors.get(badge) || badge);
      }
    });
    badge.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
        event.preventDefault();
        tooltipPinned = true;
        showTooltip(badge, badgeAnchors.get(badge) || badge);
      }
    });

    return badge;
  }

  /* ------------------------------------------------------------------ *
   * Reconciliation
   * ------------------------------------------------------------------ */

  function collectCandidates() {
    const candidates = [];
    const adapter = activeAdapter();
    if (adapter) candidates.push(...adapter.collect());
    candidates.push(...collectGeneric());
    return candidates.filter((c) => c && c.el && c.kingdom && state.data[c.kingdom]);
  }

  function reconcile() {
    if (state.scanning) return;
    state.scanning = true;
    const started = performance.now();
    try {
      const allBadges = queryDeep('.' + BADGE_CLASS);

      if (!state.enabled) {
        for (const badge of allBadges) badge.remove();
        return;
      }

      const desired = new Map(); // anchor -> { kingdom, row }
      if (state.ready) {
        const byRow = new Map();
        for (const item of collectCandidates()) {
          if (!isVisible(item.el)) continue; // desktop/mobile copies: badge the visible one only
          let perRow = byRow.get(item.row);
          if (!perRow) {
            perRow = new Map();
            byRow.set(item.row, perRow);
          }
          const previous = perRow.get(item.kingdom);
          if (!previous || item.quality > previous.quality) perRow.set(item.kingdom, item);
        }
        for (const perRow of byRow.values()) {
          for (const item of perRow.values()) desired.set(item.el, item);
        }
      }

      const existing = new Map();
      for (const badge of allBadges) {
        const anchor = badgeAnchors.get(badge) || badge.previousElementSibling;
        const expected = badge.getAttribute(BADGE_ATTR);
        const current = anchor && anchor.isConnected ? kingdomOf(anchor) : null;
        const want = anchor ? desired.get(anchor) : null;
        if (!anchor || !want || want.kingdom !== expected || current !== expected || !isVisible(anchor)) {
          badgeAnchors.delete(badge);
          badge.remove();
          continue;
        }
        existing.set(anchor, badge);
      }

      for (const [anchor, item] of desired) {
        if (existing.has(anchor)) continue;
        const entries = state.data[item.kingdom];
        if (!entries || !entries.length) continue;
        const badge = createBadge(item.kingdom, entries);
        try {
          anchor.insertAdjacentElement('afterend', badge);
          badgeAnchors.set(badge, anchor);
        } catch (_) {
          /* anchor vanished between measurement and insertion */
        }
      }

      // Safety net: exactly one badge directly after its anchor.
      for (const badge of queryDeep('.' + BADGE_CLASS)) {
        const anchor = badgeAnchors.get(badge);
        if (!anchor || anchor.nextElementSibling !== badge) badge.remove();
      }

      if (performance.now() - started > 60) {
        console.debug('[RoK] scan took', Math.round(performance.now() - started), 'ms');
      }
    } catch (error) {
      console.warn('[RoK] scan failed', error);
    } finally {
      state.scanning = false;
    }
  }

  function schedule(delay) {
    if (scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = 0;
      reconcile();
    }, delay == null ? 120 : delay);
  }

  /* ------------------------------------------------------------------ *
   * Observe: mutations, virtual-scroller scroll, filters, tabs, resizes
   * ------------------------------------------------------------------ */

  function isOwnNode(node) {
    if (!node) return true;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    return Boolean(el.closest && el.closest('.' + BADGE_CLASS + ', .' + TOOLTIP_CLASS));
  }

  function startObservers() {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (isOwnNode(mutation.target) || isOwnNode(mutation.addedNodes[0])) continue;
        schedule(120);
        return;
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // Capture phase: scroll does not bubble, and virtual scrollers listen on
    // their own container, not on window.
    document.addEventListener('scroll', () => schedule(60), { capture: true, passive: true });
    window.addEventListener('resize', () => schedule(150), { passive: true });
    document.addEventListener('click', (event) => {
      if (event.target && event.target.closest && event.target.closest('.' + BADGE_CLASS)) return;
      schedule(180);
    }, true);
    document.addEventListener('change', () => schedule(180), true);
    document.addEventListener('input', () => schedule(220), true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        hideTooltip();
        return;
      }
      if (event.key === 'Tab') schedule(60);
    }, true);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) schedule(60);
    });
  }

  /** Bounded re-scan for SPAs that keep painting after load. */
  function startHeartbeat() {
    const delays = [400, 1000, 2000, 4000, 7000, 11000, 16000, 22000];
    const tick = () => {
      reconcile();
      heartbeatTicks += 1;
      if (heartbeatTicks < delays.length) setTimeout(tick, delays[heartbeatTicks]);
    };
    setTimeout(tick, delays[0]);
  }

  /* ------------------------------------------------------------------ *
   * Storage / messaging
   * ------------------------------------------------------------------ */

  function applyData(next) {
    state.data = isObject(next) ? next : {};
    state.ready = true;
    reconcile();
  }

  function loadFromStorage() {
    try {
      chrome.storage.local.get(['betrayalData', 'enabled'], (result) => {
        state.enabled = result.enabled !== false;
        applyData(result.betrayalData || {});
      });
    } catch (error) {
      console.warn('[RoK] storage unavailable', error);
      state.ready = true;
    }
  }

  function listen() {
    try {
      chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
        if (!request || !request.action) return undefined;
        if (request.action === 'databaseUpdated') {
          applyData(request.data);
          sendResponse({ ok: true });
        }
        if (request.action === 'enabledChanged') {
          state.enabled = request.enabled !== false;
          reconcile();
          sendResponse({ ok: true });
        }
        if (request.action === 'rescan') {
          reconcile();
          sendResponse({ ok: true });
        }
        return undefined;
      });

      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes.betrayalData) applyData(changes.betrayalData.newValue || {});
        if (changes.enabled) {
          state.enabled = changes.enabled.newValue !== false;
          reconcile();
        }
      });
    } catch (error) {
      console.warn('[RoK] runtime messaging unavailable', error);
    }
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  function boot() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
      return;
    }
    if (state.ticking) return;
    state.ticking = true;
    ensureTooltip();
    listen();
    loadFromStorage();
    startObservers();
    startHeartbeat();
    schedule(0);
  }

  boot();
})();
