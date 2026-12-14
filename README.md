# SF Kanban Priority Colors

Color-codes Salesforce Lightning Kanban cards by priority, adds live focus filtering and presets, and monitors for incoming or escalated **P1/P2** tickets with audio chimes and fade-in/out card pulsing.

| Priority       | Default Color |
|----------------|---------------|
| P1             | Red           |
| P2             | Orange        |
| P3             | Yellow        |
| P4, R1, R2, R3 | Blue          |

Each card gets a left accent bar (`inset box-shadow`) and a `color-mix()` tinted background—neither touches layout, so cards never shift or reflow.

---

## Features

- **Toolbar Popup & Synced Settings**: Customize priority colors, tint strength, accent bar width, dark-mode adaptation, and presets (**Default**, **Colorblind / Okabe-Ito**, **Subtle**, **High Contrast**) without editing code. Changes apply live via `storage.sync`.
- **Incoming P1/P2 Audio & Pulse Alerts**:
  - Monitors the active Kanban board for **newly arriving** tickets and **escalations** (e.g., `P3 -> P1` or `P2 -> P1`) without false alarms on initial page load or drag-and-drop.
  - Plays a synthesized Web Audio chime (4 built-in tones + volume control + **Test Sound**) even when the Salesforce tab is in the background.
  - Smoothly **fades the alerting card's color in and out** with a soft halo glow (configurable for 15s, 30s, 60s, or until clicked). If the tab was hidden when the ticket arrived, the visual pulse timer waits until you view the tab. Click any pulsing card to acknowledge and stop it.
- **Live Board Counts & Focus Filter**: The toolbar icon badge shows live `P1` (red) / `P2` (orange) / total card counts. Click priority chips inside the popup to focus on specific priorities and dim the rest.
- **Keyword Right-Edge Accents**: Optionally highlight keywords such as `Escalated` or `Unassigned` with a right-edge accent bar.
- **Team Config Sharing**: Export and import settings as JSON from the **More** tab so everyone on the team can stay aligned.
- **Lightning Console & Split View Support**: Keeps Kanban boards colored while viewing records in Split View without accidentally tinting record detail cards, picklist dropdowns, or Priority column headers.

---

## Install

### Chrome (and Edge / Brave)

1. Download or clone this repository into a permanent folder (Chrome loads unpacked extensions from disk on every startup):
   ```bash
   git clone https://github.com/laivial/sf-kanban-priority.git ~/.chrome-extensions/sf-kanban-priority
   ```
   *(Or run `node scripts/package.mjs` and unzip `dist/sf-kanban-priority-chrome-v*.zip`.)*
2. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**, and select the folder.
3. Refresh your Salesforce tab.

### Firefox (140+)

1. Build the Firefox package:
   ```bash
   node scripts/package.mjs
   ```
   This outputs `dist/sf-kanban-priority-firefox-v*.xpi` (with `browser_specific_settings.gecko`, `data_collection_permissions: { required: ["none"] }`, and Chrome-only keys stripped).
2. **Temporary testing**: Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → pick `dist/firefox/manifest.json`.
3. **Permanent team install**: Submit the `.xpi` to Mozilla Add-ons (AMO) as an **Unlisted / Self-Distributed** add-on to obtain a signed `.xpi` that teammates can drag directly into Firefox.

### Other W3C WebExtensions Browsers (Preliminary Ladybird / Safari / Orion)

`node scripts/package.mjs` also generates a vendor-neutral package at `dist/sf-kanban-priority-webext-v*.zip` (`permissions: ["storage"]`, no Chrome `offscreen` or Firefox `gecko` keys). The extension uses the W3C `browser` namespace with `chrome` fallback, degrades cleanly from `storage.sync` to `storage.local`, and includes a pure-JS sRGB `rgba()` fallback when CSS `color-mix()` is not yet supported by an engine (such as Ladybird's `LibWeb`). Note that Ladybird does not yet ship WebExtensions support in its current alpha, so this package is ready for when it lands.

---

## The One Salesforce-Side Requirement

Kanban cards only display the **first four columns of the list view**. If `Priority` isn't in those four, it isn't rendered on the card and the extension has nothing to read.

Fix it in Salesforce: List view gear icon → **Select Fields to Display** → move **Priority** into the top four.

---

## How Incoming Ticket Alerts Work

- On initial page load (or when switching list views), the extension silently records the current cards as a baseline over a 2.5-second settle window so existing tickets never trigger false alerts.
- Moving a card between columns preserves its Salesforce record ID and does **not** re-alert.
- When Salesforce updates the board in place (via live updates, Omni-Channel, or clicking the Kanban Refresh button) or across quick tab reloads, any **new** ticket or **escalated** ticket matching your selected alert priorities triggers the audio chime and fade-in/out pulse.
- Use **Alerts → Preview Pulse** in the popup to test the sound and fade-in/out animation on an existing card at any time.

---

## Development, Testing & Releases

No npm dependencies are required (Node 22+ is used for testing and packaging):

```bash
# Run automated unit tests
node --test tests/*.test.mjs

# Build Chrome (.zip) and Firefox (.xpi) packages into dist/
node scripts/package.mjs
```

Pushing a Git tag such as `v1.2.0` triggers `.github/workflows/release.yml`, which runs tests, packages both browsers, and publishes a GitHub Release with the `.zip` and `.xpi` assets attached.

---

## Debugging

Turn on **More → Debug Mode** in the popup (or run `localStorage.sfprioDebug = 1` in DevTools on the Salesforce tab and reload):

- Detected cards receive a dashed magenta outline.
- Console prints `[sf-prio] tokens=… cards=… rejected=… pulses=…` with each matched card, record ID, and rejection reason.
- If Salesforce updates its DOM structure, inspect a card and enter its stable CSS selector under **More → Custom Card Selector** to override Tier 0 matching.

---

## Permissions

- `storage`: Saves your color, preset, focus filter, and alert preferences in `storage.sync`.
- `offscreen` *(Chrome build only; stripped in Firefox `.xpi`)*: Plays synthesized Web Audio alert chimes reliably when a new P1/P2 ticket arrives in a background tab.
- Runs only on `https://*.lightning.force.com/*` and `https://*.my.salesforce.com/*`. Makes **zero** network requests and collects no data.
