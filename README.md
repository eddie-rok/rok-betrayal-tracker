# RoK Betrayal Tracker

A Chrome/Edge (Manifest V3) extension that flags kingdoms listed in the community
betrayal registry directly on Rise of Kingdoms statistics sites, with a short
evidence card on hover.

**Version:** 3.0.0 · **Author:** Eddie (Alliance 15KL, Kingdom 2415)

`main` carries the v3 rewrite described below; the 2.0 build remains in the git
history. The repository root is itself the load-unpacked extension, and
`tools/package.sh` produces the release zip.

The registry is public and community-maintained: the extension shows what the
record says, with a link to the report. It does not judge, rank or score kingdoms.

---

## What changed in v3

v2 matched four-digit numbers anywhere in the page and then marked the nodes it
had touched. On a virtual-scrolled table that is a correctness bug: the row node
is reused, the text changes underneath, and the emoji stays behind on a kingdom
that was never flagged. v3 removes that class of bug.

- **Badges are anchored to data, not to text leaves.** Each badge carries
  `data-rok-badge-for="<kingdom>"`. Before every scan, every badge is revalidated
  against the kingdom currently rendered next to it; anything that no longer
  matches is removed. Nothing is ever marked "already handled" on a host node.
- **Per-site adapters** instead of one global selector sweep. A bare kingdom
  number is only read from a cell whose header, ARIA label or grid column says
  `kingdom`/`kd`. Rank, power, date and KvK-id columns are never read.
- **No layout mutations.** The badge is its own inline element inserted after the
  kingdom text. Host elements get no `display`, no classes, no attributes.
- **One badge per kingdom per row.** Desktop/mobile duplicate cells are detected
  and only the visible copy is badged.
- **Virtual-scroller aware.** Scroll (capture phase), mutation, filter, sort,
  tab and view-mode changes all trigger revalidation; a bounded heartbeat covers
  SPAs that keep painting after load.
- **Quote-safe CSV parser** that handles multiline `Raw Content` cells, doubled
  quotes and CRLF.
- **New popup**: sync status, last sync time, kingdoms and reports tracked,
  manual sync, on/off switch, supported sites, version and a visible error state.
- **New tooltip**: a compact evidence card (kingdom, report type, source, date,
  evidence link), fixed-positioned, flips and clamps inside the viewport,
  keyboard accessible, closes on `Escape`.

---

## Supported sites

| Site | Pages covered | Notes |
| --- | --- | --- |
| [Heroscroll](https://heroscroll.com) | Kingdom Seeds (Compact + Cards, filters, groups), other pages with `#1234` kingdom references | PrimeVue virtual scroller; desktop/mobile duplicate cells handled |
| [ROKSTATS](https://app.rokstats.online) | Seed ranking tables and any table with a `KD` column; `/kingdom/<id>` links | Only the `KD` column is read |
| [Pro Kingdoms](https://prokingdoms.com) | Kingdom Seeds (AG Grid) and any grid with a `kingdom` column | `row-id` is the kingdom; rank cells (`#3161`) are ignored. `beta.` and `www.` redirect to this host |
| [StatsMaster DataHub](https://www.statsmasterdatahub.com) | Lost Kingdoms, KvK cards, kingdom chips (`title="KD 1026 · …"`) | Bounded re-scan after load |

`rokmetrics.com` was dropped in v3: the domain no longer resolves. The other four
hosts were re-checked and all respond.

Pages behind a login (for example Heroscroll kingdom detail pages and the
governor dashboard) cannot be exercised without an account; they are listed as
untested in the release notes rather than claimed.

---

## Install (developer mode)

1. Download the release zip, or this repository as a ZIP, and extract it.
2. Open `chrome://extensions/` (or `edge://extensions/`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the folder containing `manifest.json`.
5. Open a supported site — flagged kingdoms get a small badge after the kingdom
   number. Hover it, or focus it with `Tab` and press `Enter`, for the evidence.

The extension syncs the registry on install, on browser start, every 30 minutes,
and whenever you press **Sync now** in the popup.

---

## Permissions, and why each one exists

| Permission | Why |
| --- | --- |
| `storage` | Cache the parsed registry locally so pages never wait on the network |
| `alarms` | Refresh the registry every 30 minutes in the background |
| `https://docs.google.com/*` | Download the public CSV export of the registry |
| `https://heroscroll.com/*`, `https://app.rokstats.online/*`, `https://prokingdoms.com/*`, `https://beta.prokingdoms.com/*`, `https://www.statsmasterdatahub.com/*` | Read kingdom numbers on the supported stats pages and add the badge |

There is no `tabs` permission request beyond messaging tabs the extension is
already running in, no `<all_urls>`, no analytics, no remote code. `docs.google.com`
is a host permission only — it is not in the content-script matches, so the
extension cannot read your Google Docs.

---

## Architecture

```
manifest.json     MV3 manifest: 4 supported sites, storage + alarms
background.js     Service worker: CSV fetch, RFC-4180 parser, index build,
                  chrome.storage cache, 30-minute alarm, popup message API
content.js        Adapter registry + one injection engine:
                    collectCandidates() -> dedupe per (row, kingdom)
                    -> reconcile badges -> remove stale -> insert missing
styles.css        Design tokens + badge + evidence-card styles (injected)
popup.html        Popup markup (320px)
popup.css         Popup design tokens and layout
popup.js          Popup behaviour: status, manual sync, enable toggle
tools/package.sh  Builds dist/rok-betrayal-tracker-<version>.zip
```

### Data contract

The sheet and its published CSV URL are unchanged. Columns:

`Kingdom`, `Type`, `Source`, `Link`, `Reported On`, `Raw Content` (+ trailing
empty columns). The extension parses by header name with positional fallback, and
keeps `Raw Content` in storage for future use; the UI renders only the first five.
Rows whose kingdom cell is not a 3–4 digit number are skipped and counted.

Shape in `chrome.storage.local`:

```js
betrayalData = {
  "3213": [
    { type, source, link, reportedOn, rawContent } // newest first
  ]
}
meta = { lastSyncAt, lastSyncAttemptAt, lastSyncReason,
         kingdomCount, rowCount, skippedRows, lastError }
```

### Badge lifecycle

1. A scan collects `{ element, kingdom, row, quality }` candidates from the
   adapter for the current host, plus a conservative generic pass.
2. Candidates are grouped by row element and kingdom; only visible copies are
   kept, so the desktop/mobile duplicate pair yields one badge.
3. Every existing badge is checked: anchor still connected, still visible, anchor
   still resolves to the same kingdom, and still flagged. Failures are removed.
4. Missing badges are inserted as the next sibling of the kingdom element.
5. Scans are debounced and run on scroll, mutation, click/change, resize and
   visibility change.

---

## Troubleshooting

**No badges on a supported site.**
Open the popup. If it says *Waiting for first sync* or *Sync failed*, press
**Sync now**. A failed sync keeps the last good cache; the popup shows the error.

**A badge sits next to the wrong kingdom.**
That was the v2 virtual-scroller bug. Update to v3.0.0 and reload the page.
If it still happens, open an issue with the site, the row, and the kingdom shown.

**Badges are missing on a page that shows kingdoms.**
The page may render kingdom numbers in a shape no adapter recognises yet (for
example inside a canvas, or behind a login). Open an issue with the URL and a
screenshot; adapters live in `content.js` as `collect<Site>` functions.

**Layout looks different on a stats site.**
v3 never sets layout properties on host elements. Disable the extension on that
site temporarily and compare — if the layout differs, open an issue.

**Turning it off.**
Use the popup switch to hide all badges instantly, or use Chrome's own
*Extensions → RoK Betrayal Tracker → This can read and change site data* menu to
restrict it to "when you click the extension".

---

## Opt-out and compliance

- **Registry owners (TKC, Fleisch):** if you do not want this public data
  stream consumed, open a GitHub issue or reach out on Discord and the source
  endpoint is removed.
- **Site owners:** if you prefer the extension not run on your domain, open a
  GitHub issue and the host is removed from `manifest.json`, the content-script
  matches and this README in the same change.

## Development

```bash
# syntax checks
node --check content.js && node --check background.js && node --check popup.js

# build the load-unpacked zip
bash tools/package.sh
```

No build step is required to load the extension; the repository root *is* the
unpacked extension.

## License

See [LICENSE](LICENSE).
