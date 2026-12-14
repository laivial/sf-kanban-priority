# SF Kanban Priority Colors

Color-codes Salesforce Lightning Kanban cards by the priority value shown on each card.

| Priority       | Color  |
|----------------|--------|
| P1             | red    |
| P2             | orange |
| P3             | yellow |
| P4, R1, R2, R3 | blue   |

Each card gets a 6px accent bar on its left edge and a tinted background. Neither one changes the layout, so cards don't shift or reflow.

## Install

1. Unzip the folder somewhere permanent. Chrome loads the extension from that folder every time it starts, so don't unzip it into Downloads and delete it later.
   ```bash
   mkdir -p ~/chrome-extensions && unzip sf-kanban-priority.zip -d ~/chrome-extensions/
   ```
2. Open `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**, and pick `~/chrome-extensions/sf-kanban-priority`.
3. Refresh your Salesforce tab.

## The one Salesforce-side requirement

Kanban cards only show the **first four columns of the list view**. If Priority isn't in those four, it isn't on the card, and the extension has nothing to read.
Fix it in the list view: gear icon → **Select Fields to Display** → move Priority into the top four.

## Config

Everything is in the `CONFIG` block at the top of `content.js`. After editing, click the reload icon on the extension's card in `chrome://extensions`, then refresh the Salesforce tab.

- `colors`: hex color for each priority value
- `tintPercent`: how strong the background tint is (default 22)
- `tokenRegex`: matches a priority code with an optional one- or two-word label (`P3`, `P3 - Medium`, `R2 - Critical`). A subject that happens to start with "P1 ..." doesn't match
- `cardSelectorTiers`: what counts as a card container (see below)

## How it finds cards

It doesn't rely on Salesforce's class names, because those change from release to release. Instead it:

1. Walks the DOM, including open shadow roots, looking for text nodes whose entire text is a priority value. Because the whole text has to match, a subject like "P1 outage at Ogden" is ignored.
2. Climbs up from each one, and stops at the first ancestor that holds more than one priority value (that's the column), is taller than 450px, or is mostly empty space (a column with only one card in it).
3. Picks the outermost element in that range that looks like a card: draggable, then `article`/listitem, then a class containing "card", then `li`.

A MutationObserver plus a 2s fallback rescan keep it in step with drag-and-drop, inline edits, lazy loading and navigation within the Salesforce app.

Side effect: if you group the Kanban **by Priority**, the column headers get tinted too.

## Debugging

In DevTools on the Salesforce tab:

```js
localStorage.sfprioDebug = 1      // then reload
```

Every detected card gets a dashed magenta outline. The console prints `[sf-prio] tokens=… cards=… rejected=…`, and you can expand it to see each card element and why any priority value was skipped (`multi-token`, `too-tall`, `sparse`). To turn it off: `delete localStorage.sfprioDebug`.

If it picks the wrong element, right-click a card → Inspect, copy the card's stable class, and add it as the first tier in `cardSelectorTiers`, e.g. `'.some-kanban-card-class',`.

## Permissions

None. The extension only runs content scripts on `*.lightning.force.com` and `*.my.salesforce.com`. It makes no network calls and stores nothing. If your work Chrome is managed, IT policy may block Developer mode or unpacked extensions.
