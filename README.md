**English** | [简体中文说明 (README_zh.md)](./README_zh.md)

# Echoes — Swipe Manager for SillyTavern

![Version](https://img.shields.io/badge/version-1.3.2-c99868)
![SillyTavern](https://img.shields.io/badge/SillyTavern-1.14.0%2B-4a4a4a)
![License](https://img.shields.io/badge/license-AGPL--3.0-5b7a68)

> **Browse, star, annotate, hide, reroll, and branch swipes on *any* message in your chat — while staying 100% invisible until you click a swipe counter.**

Built by **Ayan Atelier**. Auto-switches between **English** and **Simplified Chinese** based on your SillyTavern language (or switch manually anytime in Settings).

---

## Preview

**Non-destructive inline toolbar** (only appears when you click `<`, `2/4`, or `>` on a message):

![Echoes Inline Toolbar](./assets/preview-toolbar.png)

**Per-message swipe manager** (search, expand, star, note, branch, set active, or purge hidden trash):

![Echoes Overview Modal](./assets/preview-overview.png)

**Chat-wide Favorites** (grouped by message with custom floor titles, sort order, search, and one-click Jump):

![Echoes Favorites Overview](./assets/preview-favorites.png)

---

## Safe & Non-Destructive by Design

- **Zero clutter while reading**: no floating buttons or permanent banners — earlier messages simply keep SillyTavern's native `< 2/3 >` counter.
- **Non-destructive previews**: flipping or rerolling earlier messages is preview-only (`2/3*`), never silently modifying your active `mes` or `swipe_id`, and automatically restores your active swipe before your next send.
- **Clean uninstall**: metadata sits quietly inside standard SillyTavern message `extra` / `swipe_info` fields. Disabling or uninstalling leaves your chats completely intact.
- **100% local**: zero external requests, zero extra API calls unless you explicitly click Reroll (or opt in to Auto-Retry).

---

## Installation

1. In SillyTavern, open **Extensions** → **Install extension**.
2. Paste this repository URL and install:
   ```text
   https://github.com/ayan-atelier/yantai-echoes
   ```
3. Reload the page — you're ready to go.

---

## Quick Usage Examples

- **Peek at earlier swipes without disturbing your chat:** Click `<` or `2/4` on any earlier AI message. Echoes previews that swipe (`1/4*`) and shows a compact toolbar below it; click **Back to #2** (or simply send your next message) to snap straight back to your active swipe.
- **Branch from an old draft:** While previewing an earlier swipe you love, click **Save & Branch** to save your current chat intact and open a new SillyTavern branch starting from that exact swipe.
- **Collect favorite lines across a 200-message RP:** Star great swipes and add short notes (plus optional per-message group titles). Open **Extensions Menu (Wand) → Echoes Favorites** anytime to filter, search, and **Jump** directly back to any saved swipe.
- **Trim bloated chat files safely:** Hide bad rolls as you go (`Hide`), then open **All → Hidden → Empty Trash** (or **Settings → Chat Cleanup**) to permanently delete unprotected hidden swipes while keeping your active, starred, and noted swipes safe.

---

## What It Does

### 1. Native-Style Swipe Controls on Earlier Messages
- Click `<`, `2/3`, or `>` on any past AI message (including `/hide` hidden side-story messages) to reveal a compact inline toolbar right below that message.
- Clicking `>` at the end of a past message opens the toolbar first instead of firing an accidental API call (toggleable in Settings).
- **Reroll in place** on any earlier message without touching or deleting any messages that came after it.
- **Save & Branch**: love an alternate draft from 30 messages ago? One click saves your current chat as-is and opens a brand-new SillyTavern branch starting from that exact swipe.

### 2. Chat-Wide Favorites & Notes (`Favorites`)
- Star great swipes, attach short per-swipe notes (e.g. `sweet route`, `alt ending`, `cliffhanger`), and optionally label each message group with a custom title.
- Open **Favorites** from the Extensions (Wand) menu, any message toolbar, or Settings to browse every starred/noted swipe across the entire chat:
  - **By Message / Flat** views (automatically folds multi-message chats into compact chip strips with **Expand All / Collapse All**);
  - **Newest / Oldest** sort order (remembered automatically);
  - Filter by **All / Starred / Noted / Hidden msgs**, search by keyword or message #, edit notes inline, and **Jump** directly to any message (auto-loading earlier messages when needed).

### 3. Soft-Hide Trash & Safe Chat Cleanup
- **Hide** unwanted swipes with zero deletion anxiety — `< / >` automatically skips hidden swipes, and clicking `>` when only hidden swipes remain ahead generates a fresh swipe instead of looping back.
- Open **All → Hidden** to treat hidden swipes like a per-message trash bin: **Restore & View**, **Restore All**, permanently delete individual swipes, or **Empty Trash** with reclaimed KB preview.
- In **Settings → Chat Cleanup**, scan the whole chat and permanently purge unprotected hidden swipes in one click.
- **Hard safety locks**: Echoes never deletes the last remaining swipe on a message, never deletes the active swipe, and automatically protects starred and noted swipes during bulk cleanup.

### 4. Regenerate Protection & Optional Auto-Retry
- **Protect swipes on Regenerate** (on by default): rescues all previous swipes, stars, and notes whenever you click SillyTavern's Regenerate button.
- **Auto-Retry on Empty / Truncated** (*off by default*, with strict quota guardrails):
  - Configurable max consecutive retries per message (`1x / 2x / 3x / 5x`), minimum character threshold (or `Empty only`), cutoff detection (unclosed `<think>`, code blocks, `<details>`, or mid-sentence endings), optional required closing marker, and auto-hide failed swipes.
  - Never triggers on manual **Stop**, always shows a live countdown bar with one-click **Cancel**, and stops immediately once the per-message cap is reached.

---

## Development & Verification

Zero build step — pure ES Modules.

```bash
# Unit & i18n dictionary parity tests
node --test test/echoes.test.mjs

# Real headless Chrome bilingual (EN/ZH) desktop & mobile smoke test
node test/browser-smoke.mjs
```

---

## License & Credits

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE).

Created by **Ayan Atelier** (`ayan-atelier`). Feedback, bug reports, and locale PRs are welcome on [GitHub Issues](https://github.com/ayan-atelier/yantai-echoes/issues).
