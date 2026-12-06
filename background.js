/*!
 * RoK Betrayal Tracker — background service worker (v3)
 *
 * Fetches the published CSV, parses it with a real RFC-4180 parser (quoted
 * commas, doubled quotes, newlines inside cells) and caches the result in
 * chrome.storage.local. The sheet keeps its shape: Kingdom, Type, Source,
 * Link, Reported On, Raw Content.
 */

const CSV_URL =
  'https://docs.google.com/spreadsheets/d/e/2PACX-1vRzdxQXM2KaQOr1tqI6smfQYfCD93CIYDVB-Lh937YV7I6aVUMEPAhi3m_q3bfuZjdmDT4IbPk5rJTM/pub?output=csv';

const SYNC_ALARM = 'rok-sync';
const SYNC_PERIOD_MINUTES = 30;
const MIN_KINGDOM = 100;
const MAX_KINGDOM = 9999;

const COLUMN_ALIASES = {
  kingdom: ['kingdom', 'kingdom id', 'kd'],
  type: ['type', 'report type', 'type of betrayal'],
  source: ['source', 'reported by'],
  link: ['link', 'evidence', 'evidence link'],
  reportedOn: ['reported on', 'date', 'reported'],
  rawContent: ['raw content', 'raw', 'content'],
};

/* ------------------------------------------------------------------ *
 * CSV parsing — state machine over the whole file, not line-by-line
 * ------------------------------------------------------------------ */

function parseCsv(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    field += ch;
    i += 1;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function normalizeHeader(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function columnIndex(header, key, fallback) {
  const aliases = COLUMN_ALIASES[key];
  for (let i = 0; i < header.length; i += 1) {
    if (aliases.includes(normalizeHeader(header[i]))) return i;
  }
  return fallback;
}

function normalizeKingdom(raw) {
  if (raw === null || raw === undefined) return null;
  const digits = String(raw).replace(/[^\d]/g, '');
  if (!digits || digits.length < 3 || digits.length > 4) return null;
  const n = Number(digits);
  if (!Number.isFinite(n) || n < MIN_KINGDOM || n > MAX_KINGDOM) return null;
  return String(n);
}

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Understands 13-Apr-2025, 13 Apr 2025, 2025-04-13 and similar. */
function parseReportedOn(value) {
  const text = String(value || '').trim();
  if (!text) return 0;

  let m = text.match(/^(\d{1,2})[-/\s]([A-Za-z]{3,9})[-/\s](\d{4})$/);
  if (m) {
    const month = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (month !== undefined) return Date.UTC(Number(m[3]), month, Number(m[1]));
  }
  m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = text.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  if (m) return Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]));

  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function buildIndex(csvText) {
  const rows = parseCsv(csvText);
  if (!rows.length) return { index: {}, stats: { rowCount: 0, kingdomCount: 0, skippedRows: 0 } };

  const header = rows[0];
  const cols = {
    kingdom: columnIndex(header, 'kingdom', 0),
    type: columnIndex(header, 'type', 1),
    source: columnIndex(header, 'source', 2),
    link: columnIndex(header, 'link', 3),
    reportedOn: columnIndex(header, 'reportedOn', 4),
    rawContent: columnIndex(header, 'rawContent', 5),
  };

  const index = {};
  const seen = new Set();
  let rowCount = 0;
  let skippedRows = 0;

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];
    if (!row || row.every((cell) => !String(cell).trim())) continue;
    rowCount += 1;

    const kingdom = normalizeKingdom(row[cols.kingdom]);
    if (!kingdom) {
      skippedRows += 1;
      continue;
    }

    const entry = {
      type: String(row[cols.type] || '').trim() || 'Reported betrayal',
      source: String(row[cols.source] || '').trim() || 'Community database',
      link: String(row[cols.link] || '').trim() || '#',
      reportedOn: String(row[cols.reportedOn] || '').trim() || 'Date not recorded',
      rawContent: String(row[cols.rawContent] || '').trim(),
    };

    const fingerprint = [kingdom, entry.type, entry.link, entry.reportedOn].join('|');
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);

    if (!index[kingdom]) index[kingdom] = [];
    index[kingdom].push(entry);
  }

  for (const kingdom of Object.keys(index)) {
    index[kingdom].sort((a, b) => parseReportedOn(b.reportedOn) - parseReportedOn(a.reportedOn));
  }

  return {
    index,
    stats: { rowCount, kingdomCount: Object.keys(index).length, skippedRows },
  };
}

/* ------------------------------------------------------------------ *
 * Storage helpers
 * ------------------------------------------------------------------ */

async function getMeta() {
  const stored = await chrome.storage.local.get('meta');
  return stored.meta || {};
}

async function isEnabled() {
  const stored = await chrome.storage.local.get('enabled');
  return stored.enabled !== false;
}

/* ------------------------------------------------------------------ *
 * Broadcast to every open tab (may fail harmlessly)
 * ------------------------------------------------------------------ */

async function broadcast(message) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      try {
        await chrome.tabs.sendMessage(tab.id, message);
      } catch (_) {
        /* no content script in this tab */
      }
    }
  } catch (_) {
    /* tabs permission/permission revocation — not fatal */
  }
}

/* ------------------------------------------------------------------ *
 * Sync
 * ------------------------------------------------------------------ */

async function syncDatabase(reason) {
  const startedAt = Date.now();
  try {
    const response = await fetch(CSV_URL + '&t=' + startedAt, { cache: 'no-store' });
    if (!response.ok) throw new Error('CSV request failed (HTTP ' + response.status + ')');

    const csvText = await response.text();
    const { index, stats } = buildIndex(csvText);
    if (!stats.kingdomCount) throw new Error('CSV parsed to zero kingdoms');

    const meta = {
      lastSyncAt: startedAt,
      lastSyncAttemptAt: startedAt,
      lastSyncReason: reason || 'scheduled',
      kingdomCount: stats.kingdomCount,
      rowCount: stats.rowCount,
      skippedRows: stats.skippedRows,
      lastError: null,
    };

    await chrome.storage.local.set({ betrayalData: index, meta });
    await broadcast({ action: 'databaseUpdated', data: index });
    console.log('[RoK] synced', stats.kingdomCount, 'kingdoms from', stats.rowCount, 'rows');
    return { ok: true, meta };
  } catch (error) {
    const previous = await getMeta();
    const meta = {
      ...previous,
      lastSyncAttemptAt: startedAt,
      lastError: String((error && error.message) || error),
    };
    await chrome.storage.local.set({ meta });
    console.warn('[RoK] sync failed:', meta.lastError);
    return { ok: false, error: meta.lastError, meta };
  }
}

/* ------------------------------------------------------------------ *
 * Lifecycle
 * ------------------------------------------------------------------ */

function ensureAlarm() {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_PERIOD_MINUTES, delayInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get(['enabled'], (stored) => {
    if (stored.enabled === undefined) chrome.storage.local.set({ enabled: true });
  });
  ensureAlarm();
  syncDatabase('install');
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  syncDatabase('startup');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM) syncDatabase('scheduled');
});

/* ------------------------------------------------------------------ *
 * Message API used by the popup and content scripts
 * ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (!request || !request.action) return undefined;

  if (request.action === 'getStatus') {
    (async () => {
      const [meta, enabled, stored] = await Promise.all([
        getMeta(),
        isEnabled(),
        chrome.storage.local.get('betrayalData'),
      ]);
      const data = stored.betrayalData || {};
      sendResponse({
        ok: true,
        enabled,
        version: chrome.runtime.getManifest().version,
        meta,
        kingdomCount: Object.keys(data).length,
        reportCount: Object.values(data).reduce((sum, list) => sum + (list ? list.length : 0), 0),
      });
    })();
    return true;
  }

  if (request.action === 'forceManualSync') {
    syncDatabase('manual').then((result) => sendResponse(result));
    return true;
  }

  if (request.action === 'setEnabled') {
    const enabled = request.enabled !== false;
    chrome.storage.local
      .set({ enabled })
      .then(() => broadcast({ action: 'enabledChanged', enabled }))
      .then(() => sendResponse({ ok: true, enabled }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  return undefined;
});
