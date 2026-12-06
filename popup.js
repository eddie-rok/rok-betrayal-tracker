/*!
 * RoK Betrayal Tracker — popup (v3)
 *
 * No inline handlers, no innerHTML: every value from the background script
 * is written with textContent, so sheet data can never become markup.
 */

(() => {
  'use strict';

  const el = {
    version: document.getElementById('version-chip'),
    dot: document.getElementById('status-dot'),
    text: document.getElementById('status-text'),
    meta: document.getElementById('status-meta'),
    kingdomCount: document.getElementById('kingdom-count'),
    reportCount: document.getElementById('report-count'),
    error: document.getElementById('error-banner'),
    errorText: document.getElementById('error-text'),
    sync: document.getElementById('sync-button'),
    syncLabel: document.querySelector('#sync-button .button__label'),
    toggle: document.getElementById('enabled-toggle'),
    toggleHint: document.getElementById('toggle-hint'),
    sites: document.getElementById('sites-list'),
  };

  let busy = false;

  /* -------------------------------------------------------------- utils */

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: 'No response from background worker' });
        });
      } catch (error) {
        resolve({ ok: false, error: String(error) });
      }
    });
  }

  function formatCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0';
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(n);
  }

  function formatRelative(timestamp) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return 'never';
    const seconds = Math.round((Date.now() - ts) / 1000);
    if (seconds < 45) return 'just now';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + ' min ago';
    const hours = Math.round(minutes / 60);
    if (hours < 24) return hours + ' h ago';
    const days = Math.round(hours / 24);
    return days === 1 ? 'yesterday' : days + ' days ago';
  }

  function formatDateTime(timestamp) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return '';
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(ts));
    } catch (_) {
      return new Date(ts).toLocaleString();
    }
  }

  function hostLabel(pattern) {
    return String(pattern)
      .replace(/^https?:\/\//, '')
      .replace(/\/\*?$/, '')
      .replace(/^www\./, '');
  }

  /* -------------------------------------------------------------- render */

  function renderSites() {
    let patterns = [];
    try {
      const manifest = chrome.runtime.getManifest();
      const script = (manifest.content_scripts || [])[0];
      patterns = (script && script.matches) || [];
    } catch (_) {
      patterns = [];
    }
    el.sites.textContent = '';
    for (const pattern of patterns) {
      const item = document.createElement('li');
      item.textContent = hostLabel(pattern);
      el.sites.appendChild(item);
    }
  }

  function renderStatus(status) {
    const enabled = status.enabled !== false;
    el.version.textContent = 'v' + (status.version || '3');
    el.kingdomCount.textContent = formatCount(status.kingdomCount);
    el.reportCount.textContent = formatCount(status.reportCount);

    el.toggle.checked = enabled;
    el.toggleHint.textContent = enabled
      ? 'Badges appear on supported sites'
      : 'Badges are hidden everywhere';

    const meta = status.meta || {};
    const kingdomCount = Number(status.kingdomCount) || 0;

    if (!enabled) {
      el.dot.dataset.state = 'idle';
      el.text.textContent = 'Paused';
      el.meta.textContent = meta.lastSyncAt ? 'Last sync ' + formatRelative(meta.lastSyncAt) : 'Not synced yet';
    } else if (meta.lastError) {
      el.dot.dataset.state = 'error';
      el.text.textContent = 'Sync failed';
      el.meta.textContent = meta.lastSyncAt
        ? 'Showing data from ' + formatRelative(meta.lastSyncAt)
        : 'No cached data yet';
    } else if (!kingdomCount) {
      el.dot.dataset.state = 'idle';
      el.text.textContent = 'Waiting for first sync';
      el.meta.textContent = 'The sheet has not been downloaded yet';
    } else {
      el.dot.dataset.state = 'ok';
      el.text.textContent = 'Synced ' + formatRelative(meta.lastSyncAt);
      el.meta.textContent = meta.lastSyncAt
        ? 'Updated ' + formatDateTime(meta.lastSyncAt) + ' · every 30 min'
        : 'Cached data ready';
    }

    if (meta.lastError) {
      el.error.hidden = false;
      el.errorText.textContent = meta.lastError;
    } else {
      el.error.hidden = true;
      el.errorText.textContent = '';
    }
  }

  function setBusy(value) {
    busy = value;
    el.sync.disabled = value;
    el.syncLabel.textContent = value ? 'Syncing' : 'Sync now';
    el.sync.setAttribute('aria-busy', value ? 'true' : 'false');
  }

  async function refresh() {
    const status = await send({ action: 'getStatus' });
    if (!status.ok) {
      el.dot.dataset.state = 'error';
      el.text.textContent = 'Extension not ready';
      el.meta.textContent = status.error || 'Background worker unavailable';
      el.error.hidden = false;
      el.errorText.textContent = status.error || 'Try reopening the popup.';
      return;
    }
    renderStatus(status);
  }

  /* -------------------------------------------------------------- events */

  el.sync.addEventListener('click', async () => {
    if (busy) return;
    setBusy(true);
    const result = await send({ action: 'forceManualSync' });
    setBusy(false);
    if (!result.ok) {
      el.error.hidden = false;
      el.errorText.textContent = result.error || 'Sync failed';
    }
    await refresh();
  });

  el.toggle.addEventListener('change', async () => {
    const enabled = el.toggle.checked;
    el.toggleHint.textContent = enabled ? 'Badges appear on supported sites' : 'Badges are hidden everywhere';
    const result = await send({ action: 'setEnabled', enabled });
    if (!result.ok) {
      el.toggle.checked = !enabled;
      el.error.hidden = false;
      el.errorText.textContent = result.error || 'Could not change setting';
      return;
    }
    await refresh();
  });

  renderSites();
  refresh();
})();
