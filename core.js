// Pure helper logic for 砚台 · 其他可能 (yantai-echoes)

export const AUTO_RETRY_MAX_ATTEMPTS_CAP = 20;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  enableHistoricalSwipes: true,
  directRerollOnRightArrow: false,
  skipHiddenOnNativeSwipe: true,
  rescueOnRegenerate: true,
  autoRetryEnabled: false,
  autoRetryOnEmpty: true,
  autoRetryMinChars: 12,
  autoRetryOnTruncated: true,
  autoRetryMustContain: '',
  autoRetryMaxAttempts: 2,
  autoRetryHideFailed: true,
  autoRetryDelayMs: 1200,
  favoritesViewMode: 'grouped', // 'grouped' | 'flat'
  favoritesSortOrder: 'asc', // 'asc' | 'desc'
  language: 'auto', // 'auto' | 'zh' | 'en'
});

export function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const pickBool = (val, fb) => (typeof val === 'boolean' ? val : fb);
  const clampInt = (val, min, max, fb) => {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fb;
    return Math.min(max, Math.max(min, n));
  };
  const rawLang = String(src.language ?? '').trim().toLowerCase();
  const language = rawLang === 'zh' || rawLang === 'en' ? rawLang : 'auto';
  return {
    enabled: pickBool(src.enabled, DEFAULT_SETTINGS.enabled),
    enableHistoricalSwipes: pickBool(src.enableHistoricalSwipes, DEFAULT_SETTINGS.enableHistoricalSwipes),
    directRerollOnRightArrow: pickBool(src.directRerollOnRightArrow, DEFAULT_SETTINGS.directRerollOnRightArrow),
    skipHiddenOnNativeSwipe: pickBool(src.skipHiddenOnNativeSwipe, DEFAULT_SETTINGS.skipHiddenOnNativeSwipe),
    rescueOnRegenerate: pickBool(src.rescueOnRegenerate, DEFAULT_SETTINGS.rescueOnRegenerate),
    autoRetryEnabled: pickBool(src.autoRetryEnabled, DEFAULT_SETTINGS.autoRetryEnabled),
    autoRetryOnEmpty: pickBool(src.autoRetryOnEmpty, DEFAULT_SETTINGS.autoRetryOnEmpty),
    autoRetryMinChars: clampInt(src.autoRetryMinChars, 0, 500, DEFAULT_SETTINGS.autoRetryMinChars),
    autoRetryOnTruncated: pickBool(src.autoRetryOnTruncated, DEFAULT_SETTINGS.autoRetryOnTruncated),
    autoRetryMustContain: String(src.autoRetryMustContain ?? DEFAULT_SETTINGS.autoRetryMustContain).trim().slice(0, 240),
    autoRetryMaxAttempts: clampInt(src.autoRetryMaxAttempts, 1, AUTO_RETRY_MAX_ATTEMPTS_CAP, DEFAULT_SETTINGS.autoRetryMaxAttempts),
    autoRetryHideFailed: pickBool(src.autoRetryHideFailed, DEFAULT_SETTINGS.autoRetryHideFailed),
    autoRetryDelayMs: clampInt(src.autoRetryDelayMs, 300, 5000, DEFAULT_SETTINGS.autoRetryDelayMs),
    favoritesViewMode: src.favoritesViewMode === 'flat' ? 'flat' : 'grouped',
    favoritesSortOrder: src.favoritesSortOrder === 'desc' ? 'desc' : 'asc',
    language,
  };
}

/**
 * Compute a lightweight deterministic fingerprint for a swipe text so notes/stars/hidden
 * state stay attached even if a user deletes an earlier swipe via native SillyTavern UI.
 * @param {string} text
 * @returns {string}
 */
export function hashSwipeText(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return 'empty';
  let h1 = 0xdeadbeef ^ normalized.length;
  let h2 = 0x41c6ce57 ^ normalized.length;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(36) + '_' + (h1 >>> 0).toString(36) + '_' + normalized.length.toString(36);
}

/**
 * Strip thinking blocks, style/script tags, and HTML markup to produce a clean
 * human-readable preview and character count for the overview drawer.
 * @param {string} rawText
 * @returns {{ cleanText: string, preview: string, charCount: number }}
 */
export function extractCleanPreview(rawText) {
  let text = String(rawText ?? '');
  if (!text.trim()) {
    return { cleanText: '', preview: '（空白内容）', previewKind: 'empty', charCount: 0 };
  }

  // Remove common reasoning / thinking / CoT / Chinese audit wrappers and style/script blocks
  let withoutThinking = text
    .replace(/<(thinking|think|cot|thought|reasoning|analysis|reflection|review|audit|status|statusbar)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:多重审核|自我审核|审核|审校|自检|思考|思考过程|推理|推理过程|思维链|状态栏)\b[^>]*>[\s\S]*?<\/(?:多重审核|自我审核|审核|审校|自检|思考|思考过程|推理|推理过程|思维链|状态栏)>/gi, '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const orphanClose = withoutThinking.match(/<\/(?:think|thinking|thought|reasoning|cot|多重审核|审核|思考|推理)\s*>/i);
  if (orphanClose && typeof orphanClose.index === 'number') {
    const after = withoutThinking.slice(orphanClose.index + orphanClose[0].length);
    if (after.trim()) withoutThinking = after;
  }

  // Try removing <details> blocks (often used for status bars / folded thoughts),
  // but fall back if the entire message was inside <details>.
  const withoutDetails = withoutThinking.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '');
  const candidate = withoutDetails.replace(/<[^>]+>/g, '').trim() ? withoutDetails : withoutThinking;

  const plain = candidate
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const compact = plain.replace(/\s+/g, ' ').trim();
  const charCount = plain.replace(/\s+/g, '').length;
  const previewKind = compact ? 'text' : 'markup_only';
  const preview = compact
    ? (compact.length > 180 ? compact.slice(0, 180) + '…' : compact)
    : '（仅包含折叠代码块或特殊标签）';

  return {
    cleanText: plain || text.trim(),
    preview,
    previewKind,
    charCount,
  };
}

/**
 * System banner types injected by SillyTavern itself (never real AI story replies).
 */
const NON_STORY_SYSTEM_TYPES = new Set([
  'help',
  'welcome',
  'empty',
  'generic',
  'comment',
  'slash_commands',
  'formatting',
  'hotkeys',
  'macros',
  'welcome_prompt',
  'assistant_note',
]);

/**
 * Determine whether a message floor is eligible for 重Roll助手 `<页码>` switcher,
 * inline dock, overview modal, and chat-wide favorites scanning.
 *
 * Allows hidden AI story floors (`message.is_system === true` toggled via `/hide`
 * or the hide-eye button) so users can freely flip through hidden side-story rolls,
 * while still excluding floor #0 greetings, user messages, small system notices,
 * and SillyTavern's built-in non-swipeable system banners.
 *
 * @param {number} mesId
 * @param {object} message
 * @returns {boolean}
 */
export function isEchoesEligibleMessage(mesId, message) {
  if (!Number.isInteger(Number(mesId)) || Number(mesId) <= 0) return false;
  if (!message || typeof message !== 'object') return false;
  if (message.is_user) return false;
  if (message.extra?.isSmallSys) return false;
  if (message.extra?.swipeable === false) return false;
  if (message.extra?.uses_system_ui) return false;
  const sysType = String(message.extra?.type || '').toLowerCase();
  if (sysType && NON_STORY_SYSTEM_TYPES.has(sysType)) return false;
  if (message.is_system) {
    const name = String(message.name || '').trim();
    const swipes = getMessageSwipes(message);
    if (name === 'SillyTavern System' && swipes.length <= 1) return false;
  }
  return true;
}

/**
 * Collect every starred or noted swipe across all eligible floors in the current chat
 * (including hidden AI story floors), ordered cleanly by floor & swipe index.
 * @param {Array<object>} chat
 */
export function getFloorNote(message) {
  if (!message || typeof message !== 'object') return '';
  const raw = message?.extra?.yantai_echoes_floor_note;
  return typeof raw === 'string' ? raw.trim().slice(0, 60) : '';
}

export function setFloorNote(message, rawNote = '') {
  if (!message || typeof message !== 'object') return '';
  const clean = String(rawNote ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!clean) {
    if (message.extra && typeof message.extra === 'object') {
      delete message.extra.yantai_echoes_floor_note;
    }
    return '';
  }
  if (!message.extra || typeof message.extra !== 'object') {
    message.extra = {};
  }
  message.extra.yantai_echoes_floor_note = clean;
  return clean;
}

export function collectChatFavorites(chat) {
  const items = [];
  let starredCount = 0;
  let notedCount = 0;
  let hiddenFloorCount = 0;
  const floorSet = new Set();

  if (!Array.isArray(chat)) {
    return { totalCount: 0, floorCount: 0, starredCount: 0, notedCount: 0, hiddenFloorCount: 0, items };
  }

  for (let mesId = 1; mesId < chat.length; mesId++) {
    const message = chat[mesId];
    if (!isEchoesEligibleMessage(mesId, message)) continue;
    const summary = summarizeMessageEchoes(message);
    if (summary.total === 0) continue;

    const floorNote = getFloorNote(message);

    for (const item of summary.items) {
      if (!item.meta.starred && !item.meta.note) continue;
      if (item.meta.starred) starredCount++;
      if (item.meta.note) notedCount++;
      const isHiddenFloor = Boolean(message.is_system);
      if (isHiddenFloor) hiddenFloorCount++;
      floorSet.add(mesId);

      items.push({
        mesId,
        swipeId: item.index,
        number: item.number,
        total: summary.total,
        isCanonical: item.isCanonical,
        isHiddenFloor,
        isHiddenSwipe: Boolean(item.meta.hidden),
        starred: Boolean(item.meta.starred),
        note: item.meta.note,
        floorNote,
        updatedAt: item.meta.updatedAt || 0,
        text: item.text,
        charName: String(message.name || ''),
        sendDate: item.sendDate || String(message.send_date || ''),
      });
    }
  }

  return {
    totalCount: items.length,
    floorCount: floorSet.size,
    starredCount,
    notedCount,
    hiddenFloorCount,
    items,
  };
}

/**
 * Sort flat favorite/noted swipe items by floor (`asc` or `desc`), keeping swipe index
 * ascending within the same floor for natural reading order.
 * @param {Array<object>} items
 * @param {{ sortOrder?: 'asc' | 'desc' }} [options]
 */
export function sortFavoriteItems(items, { sortOrder = 'asc' } = {}) {
  const list = Array.isArray(items) ? [...items] : [];
  const dir = sortOrder === 'desc' ? -1 : 1;
  list.sort((a, b) => {
    const floorDiff = (Number(a?.mesId || 0) - Number(b?.mesId || 0)) * dir;
    if (floorDiff !== 0) return floorDiff;
    return Number(a?.swipeId || 0) - Number(b?.swipeId || 0);
  });
  return list;
}

/**
 * Group favorite/noted swipe items by floor (`mesId`) for clean collapsible overview cards.
 * @param {Array<object>} items
 * @param {{ sortOrder?: 'asc' | 'desc' }} [options]
 */
export function groupFavoritesByFloor(items, { sortOrder = 'asc' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const byFloor = new Map();

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const mesId = Number(item.mesId);
    if (!Number.isInteger(mesId)) continue;
    let group = byFloor.get(mesId);
    if (!group) {
      group = {
        mesId,
        total: Number(item.total || 0),
        charName: String(item.charName || ''),
        floorNote: String(item.floorNote || ''),
        isHiddenFloor: Boolean(item.isHiddenFloor),
        starredCount: 0,
        notedCount: 0,
        hasCanonical: false,
        items: [],
      };
      byFloor.set(mesId, group);
    }
    if (!group.floorNote && item.floorNote) group.floorNote = String(item.floorNote);
    group.items.push(item);
    if (item.starred) group.starredCount += 1;
    if (item.note) group.notedCount += 1;
    if (item.isCanonical) group.hasCanonical = true;
    if (Number(item.total || 0) > group.total) group.total = Number(item.total || 0);
  }

  const groups = Array.from(byFloor.values());
  const dir = sortOrder === 'desc' ? -1 : 1;
  for (const g of groups) {
    g.items.sort((a, b) => Number(a.swipeId || 0) - Number(b.swipeId || 0));
  }
  groups.sort((a, b) => (a.mesId - b.mesId) * dir);
  return groups;
}

/**
 * Ensure a message has valid swipe structures for reading.
 * @param {object} message
 * @returns {string[]}
 */
export function getMessageSwipes(message) {
  if (!message || typeof message !== 'object') return [];
  if (Array.isArray(message.swipes) && message.swipes.length > 0) {
    return message.swipes;
  }
  if (typeof message.mes === 'string' && message.mes.length > 0) {
    return [message.mes];
  }
  return [];
}

/**
 * Read metadata (starred, note, hidden) for a specific swipe on a message.
 * Checks index-bound `swipe_info[swipeId].extra.yantaiEchoes` first, then falls back
 * to content-fingerprint map `message.extra.yantai_echoes_map[hash]`.
 * @param {object} message
 * @param {number} swipeId
 * @returns {{ starred: boolean, note: string, hidden: boolean, updatedAt: number }}
 */
export function getSwipeMeta(message, swipeId) {
  const empty = { starred: false, note: '', hidden: false, updatedAt: 0 };
  if (!message || typeof message !== 'object') return empty;
  const swipes = getMessageSwipes(message);
  if (swipeId < 0 || swipeId >= swipes.length) return empty;

  const byIndex = message.swipe_info?.[swipeId]?.extra?.yantaiEchoes;
  const hash = hashSwipeText(swipes[swipeId]);
  const byHash = message.extra?.yantai_echoes_map?.[hash];

  const source = (byIndex && typeof byIndex === 'object')
    ? byIndex
    : (byHash && typeof byHash === 'object' ? byHash : null);

  if (!source) return empty;
  return {
    starred: Boolean(source.starred),
    note: String(source.note ?? '').trim(),
    hidden: Boolean(source.hidden),
    updatedAt: Number(source.updatedAt || 0),
  };
}

/**
 * Write metadata (starred, note, hidden) for a specific swipe on a message.
 * Synchronizes both `swipe_info[swipeId].extra.yantaiEchoes` and `message.extra.yantai_echoes_map[hash]`.
 * @param {object} message
 * @param {number} swipeId
 * @param {Partial<{ starred: boolean, note: string, hidden: boolean }>} patch
 * @returns {{ starred: boolean, note: string, hidden: boolean, updatedAt: number }}
 */
export function setSwipeMeta(message, swipeId, patch = {}) {
  const swipes = getMessageSwipes(message);
  if (!message || swipeId < 0 || swipeId >= swipes.length) {
    return { starred: false, note: '', hidden: false, updatedAt: 0 };
  }

  const current = getSwipeMeta(message, swipeId);
  const next = {
    starred: patch.starred !== undefined ? Boolean(patch.starred) : current.starred,
    note: patch.note !== undefined ? String(patch.note ?? '').trim() : current.note,
    hidden: patch.hidden !== undefined ? Boolean(patch.hidden) : current.hidden,
    updatedAt: Date.now(),
  };

  if (!Array.isArray(message.swipe_info)) {
    message.swipe_info = [];
  }
  for (let i = 0; i <= swipeId; i++) {
    if (!message.swipe_info[i] || typeof message.swipe_info[i] !== 'object') {
      message.swipe_info[i] = {};
    }
  }
  if (!message.swipe_info[swipeId].extra || typeof message.swipe_info[swipeId].extra !== 'object') {
    message.swipe_info[swipeId].extra = {};
  }
  message.swipe_info[swipeId].extra.yantaiEchoes = { ...next };

  if (!message.extra || typeof message.extra !== 'object') {
    message.extra = {};
  }
  if (!message.extra.yantai_echoes_map || typeof message.extra.yantai_echoes_map !== 'object') {
    message.extra.yantai_echoes_map = {};
  }
  const hash = hashSwipeText(swipes[swipeId]);
  if (!next.starred && !next.note && !next.hidden) {
    delete message.extra.yantai_echoes_map[hash];
    delete message.swipe_info[swipeId].extra.yantaiEchoes;
  } else {
    message.extra.yantai_echoes_map[hash] = { ...next };
  }

  return next;
}

/**
 * Summarize all swipes on a message for counter and drawer display.
 * @param {object} message
 */
export function summarizeMessageEchoes(message) {
  const swipes = getMessageSwipes(message);
  const total = swipes.length;
  const canonicalSwipeId = total > 0
    ? Math.max(0, Math.min(total - 1, Number(message?.swipe_id ?? 0) || 0))
    : 0;

  let starredCount = 0;
  let notedCount = 0;
  let hiddenCount = 0;
  const visibleIndices = [];

  const items = swipes.map((text, index) => {
    const meta = getSwipeMeta(message, index);
    if (meta.starred) starredCount++;
    if (meta.note) notedCount++;
    if (meta.hidden) {
      hiddenCount++;
    } else {
      visibleIndices.push(index);
    }
    return {
      index,
      number: index + 1,
      isCanonical: index === canonicalSwipeId,
      text: String(text ?? ''),
      meta,
      sendDate: message?.swipe_info?.[index]?.send_date || '',
      reasoning: message?.swipe_info?.[index]?.extra?.reasoning || '',
    };
  });

  return {
    total,
    canonicalSwipeId,
    starredCount,
    notedCount,
    hiddenCount,
    visibleCount: visibleIndices.length,
    visibleIndices,
    items,
  };
}

/**
 * Find the next or previous visible swipe index when flipping through "其他可能".
 * Always keeps at least one swipe reachable even if the user hid everything.
 * @param {object} message
 * @param {number} currentSwipeId
 * @param {number} step -1 for previous, +1 for next
 * @param {{ wrap?: boolean }} [options]
 * @returns {number}
 */
export function findAdjacentVisibleSwipeId(message, currentSwipeId, step = 1, { wrap = true } = {}) {
  const summary = summarizeMessageEchoes(message);
  if (summary.total <= 1) return 0;

  const pool = summary.visibleIndices.length > 0
    ? summary.visibleIndices
    : summary.items.map(item => item.index);

  const pos = pool.indexOf(currentSwipeId);
  if (pos !== -1) {
    const nextPos = pos + (step >= 0 ? 1 : -1);
    if (nextPos >= 0 && nextPos < pool.length) {
      return pool[nextPos];
    }
    return wrap ? pool[(nextPos + pool.length) % pool.length] : currentSwipeId;
  }

  // If currentSwipeId was just hidden, pick the closest visible swipe in the requested direction
  if (step >= 0) {
    const after = pool.find(idx => idx > currentSwipeId);
    if (after !== undefined) return after;
    return wrap ? pool[0] : (pool[pool.length - 1] ?? 0);
  } else {
    for (let i = pool.length - 1; i >= 0; i--) {
      if (pool[i] < currentSwipeId) return pool[i];
    }
    return wrap ? pool[pool.length - 1] : (pool[0] ?? 0);
  }
}

/**
 * Strictly search for the nearest visible (non-hidden) swipe ONLY in `step` direction.
 * Returns `-1` when no visible swipe exists ahead/behind `currentSwipeId`, preventing
 * ping-pong bounce-backs when the user hides the latest or earliest swipe.
 * @param {object} message
 * @param {number} currentSwipeId
 * @param {number} step -1 for previous, +1 for next
 * @returns {number}
 */
export function findDirectionalVisibleSwipeId(message, currentSwipeId, step = 1) {
  const summary = summarizeMessageEchoes(message);
  if (summary.total <= 1 || summary.visibleIndices.length === 0) return -1;
  if (step >= 0) {
    const next = summary.visibleIndices.find(idx => idx > currentSwipeId);
    return next !== undefined ? next : -1;
  }
  for (let i = summary.visibleIndices.length - 1; i >= 0; i--) {
    if (summary.visibleIndices[i] < currentSwipeId) {
      return summary.visibleIndices[i];
    }
  }
  return -1;
}

/**
 * Inspect a newly generated AI message for empty-reply or likely truncation conditions.
 * Pure, deterministic detector used by optional "空回 / 截断自动重 Roll".
 * @param {string} rawText
 * @param {object} [rawSettings]
 * @returns {{ shouldRetry: boolean, reason: string, label: string }}
 */
export function detectAutoRetryReason(rawText, rawSettings = {}) {
  const settings = normalizeSettings(rawSettings);
  if (!settings.autoRetryEnabled) {
    return { shouldRetry: false, reason: '', label: '', detailKey: '', detailParams: {} };
  }

  const raw = String(rawText ?? '');
  const trimmedRaw = raw.trim();

  // 1. Unclosed <think> / <thinking> block with no closing tag after it (classic truncation mid-thought)
  if (settings.autoRetryOnTruncated && trimmedRaw) {
    const lastThinkOpen = Math.max(
      trimmedRaw.toLowerCase().lastIndexOf('<think>'),
      trimmedRaw.toLowerCase().lastIndexOf('<thinking>'),
    );
    const lastThinkClose = Math.max(
      trimmedRaw.toLowerCase().lastIndexOf('</think>'),
      trimmedRaw.toLowerCase().lastIndexOf('</thinking>'),
    );
    if (lastThinkOpen >= 0 && lastThinkOpen > lastThinkClose) {
      return {
        shouldRetry: true,
        reason: 'unclosed_tag',
        label: '思考过程未闭合（疑似截断）',
        detailKey: 'retry.reason.unclosedThink',
        detailParams: {},
      };
    }
  }

  const { cleanText, charCount } = extractCleanPreview(raw);

  // 2. Empty or below minimum character count
  if (settings.autoRetryOnEmpty) {
    if (!trimmedRaw || charCount === 0) {
      return {
        shouldRetry: true,
        reason: 'empty',
        label: '空回（未输出正文）',
        detailKey: 'retry.reason.empty',
        detailParams: {},
      };
    }
    if (settings.autoRetryMinChars > 0 && charCount < settings.autoRetryMinChars) {
      return {
        shouldRetry: true,
        reason: 'too_short',
        label: `正文过短（仅 ${charCount} 字，低于 ${settings.autoRetryMinChars} 字）`,
        detailKey: 'retry.reason.tooShort',
        detailParams: { count: charCount, min: settings.autoRetryMinChars },
      };
    }
  }

  // 3. Optional required closing markers / keywords
  if (settings.autoRetryMustContain) {
    const markers = settings.autoRetryMustContain
      .split(/[,，\n]+/)
      .map(s => s.trim())
      .filter(Boolean);
    for (const marker of markers) {
      if (!raw.includes(marker)) {
        return {
          shouldRetry: true,
          reason: 'missing_marker',
          label: `缺少指定尾标「${marker}」`,
          detailKey: 'retry.reason.missingMarker',
          detailParams: { marker },
        };
      }
    }
  }

  // 4. Truncation heuristics (unclosed code fence, unclosed <details>, abrupt mid-sentence ending)
  if (settings.autoRetryOnTruncated && trimmedRaw) {
    const fenceMatches = raw.match(/```/g);
    if (fenceMatches && fenceMatches.length % 2 === 1) {
      return {
        shouldRetry: true,
        reason: 'unclosed_code',
        label: '代码块未闭合（疑似截断）',
        detailKey: 'retry.reason.unclosedCode',
        detailParams: {},
      };
    }

    const detailsOpens = (raw.match(/<details\b[^>]*>/gi) || []).length;
    const detailsCloses = (raw.match(/<\/details\s*>/gi) || []).length;
    if (detailsOpens > detailsCloses) {
      return {
        shouldRetry: true,
        reason: 'unclosed_tag',
        label: '折叠块未闭合（疑似截断）',
        detailKey: 'retry.reason.unclosedDetails',
        detailParams: {},
      };
    }

    // Abrupt ending check only for substantial replies (>= 40 chars) and when raw text doesn't end with an HTML closing tag
    if (charCount >= 40 && !/<\/[a-zA-Z0-9_-]+\s*>\s*$/.test(trimmedRaw)) {
      const cleanLines = cleanText
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
      const lastLine = cleanLines[cleanLines.length - 1] || '';
      const strippedTail = lastLine.replace(/[\s*_~`]+$/g, '').trim();
      const validEndRe = /[。！？…\.!\?~～—–─\-”’"'」』】》〉）\)\]\}>·•✨♥♡❤]$/u;
      if (strippedTail.length >= 6 && !validEndRe.test(strippedTail)) {
        return {
          shouldRetry: true,
          reason: 'abrupt_ending',
          label: '末尾停在半截句（疑似截断）',
          detailKey: 'retry.reason.abruptEnding',
          detailParams: {},
        };
      }
    }
  }

  return { shouldRetry: false, reason: '', label: '', detailKey: '', detailParams: {} };
}

/**
 * Merge rescued swipes (from before a "Regenerate" action wiped the last message)
 * into the newly regenerated message so no rolls are lost.
 * @param {object} newMessage
 * @param {{ swipes: string[], swipe_info?: object[], echoesMap?: Record<string, object> }} snapshot
 * @returns {boolean} Whether any swipes were merged
 */
export function mergeRescuedSwipesOnRegenerate(newMessage, snapshot) {
  if (!newMessage || typeof newMessage !== 'object' || !snapshot || !Array.isArray(snapshot.swipes) || !snapshot.swipes.length) {
    return false;
  }

  const currentSwipes = getMessageSwipes(newMessage);
  const newText = currentSwipes[currentSwipes.length - 1] ?? newMessage.mes ?? '';
  const newInfo = Array.isArray(newMessage.swipe_info) && newMessage.swipe_info.length
    ? newMessage.swipe_info[newMessage.swipe_info.length - 1]
    : { send_date: newMessage.send_date, gen_started: newMessage.gen_started, gen_finished: newMessage.gen_finished, extra: structuredClone(newMessage.extra || {}) };

  const preservedSwipes = [...snapshot.swipes];
  const preservedInfo = Array.from({ length: preservedSwipes.length }, (_, idx) => {
    const existing = snapshot.swipe_info?.[idx];
    return existing && typeof existing === 'object' ? structuredClone(existing) : {};
  });

  preservedSwipes.push(newText);
  preservedInfo.push(newInfo && typeof newInfo === 'object' ? structuredClone(newInfo) : {});

  newMessage.swipes = preservedSwipes;
  newMessage.swipe_info = preservedInfo;
  newMessage.swipe_id = preservedSwipes.length - 1;
  newMessage.mes = newText;

  if (snapshot.echoesMap && typeof snapshot.echoesMap === 'object') {
    if (!newMessage.extra || typeof newMessage.extra !== 'object') {
      newMessage.extra = {};
    }
    newMessage.extra.yantai_echoes_map = {
      ...snapshot.echoesMap,
      ...(newMessage.extra.yantai_echoes_map || {}),
    };
  }

  return true;
}

const utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  const text = String(str ?? '');
  if (!text) return 0;
  if (utf8Encoder) {
    try {
      return utf8Encoder.encode(text).length;
    } catch (_) {
      // fall through
    }
  }
  return text.length * 2;
}

/**
 * Estimate the serialized storage footprint (in UTF-8 bytes) of a single swipe entry
 * including its text and paired `swipe_info` metadata (such as reasoning/thinking traces).
 * @param {object} message
 * @param {number} swipeId
 * @returns {number}
 */
export function estimateSwipeBytes(message, swipeId) {
  const swipes = getMessageSwipes(message);
  if (!message || !Number.isInteger(swipeId) || swipeId < 0 || swipeId >= swipes.length) {
    return 0;
  }
  let bytes = utf8ByteLength(swipes[swipeId]);
  const info = message.swipe_info?.[swipeId];
  if (info && typeof info === 'object') {
    try {
      bytes += utf8ByteLength(JSON.stringify(info));
    } catch (_) {
      bytes += utf8ByteLength(info.extra?.reasoning || '');
    }
  }
  return bytes;
}

/**
 * Format a byte count into a concise human-readable label.
 * @param {number} bytes
 * @returns {string}
 */
export function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Plan which hidden swipes on a single floor are safe to permanently delete.
 * By default protects the active canonical swipe, any starred/noted swipe,
 * and always guarantees at least 1 swipe remains on the message.
 * @param {object} message
 * @param {{ protectStarredOrNoted?: boolean, protectCanonical?: boolean }} [options]
 */
export function getMessagePurgeableHiddenSwipes(
  message,
  { protectStarredOrNoted = true, protectCanonical = true } = {},
) {
  const summary = summarizeMessageEchoes(message);
  const purgeableIndices = [];
  let skippedCanonicalCount = 0;
  let skippedStarredCount = 0;
  let reclaimBytes = 0;

  if (summary.total <= 1 || summary.hiddenCount === 0) {
    return {
      total: summary.total,
      hiddenCount: summary.hiddenCount,
      purgeableIndices,
      skippedCanonicalCount,
      skippedStarredCount,
      reclaimBytes,
    };
  }

  for (const item of summary.items) {
    if (!item.meta.hidden) continue;
    if (protectCanonical && item.isCanonical) {
      skippedCanonicalCount += 1;
      continue;
    }
    if (protectStarredOrNoted && (item.meta.starred || Boolean(item.meta.note))) {
      skippedStarredCount += 1;
      continue;
    }
    purgeableIndices.push(item.index);
  }

  // Hard safety guard: never leave a message with 0 swipes.
  if (purgeableIndices.length >= summary.total) {
    purgeableIndices.pop();
  }

  for (const idx of purgeableIndices) {
    reclaimBytes += estimateSwipeBytes(message, idx);
  }

  return {
    total: summary.total,
    hiddenCount: summary.hiddenCount,
    purgeableIndices,
    skippedCanonicalCount,
    skippedStarredCount,
    reclaimBytes,
  };
}

/**
 * Permanently remove one or more swipes from a message while keeping
 * `swipes`, `swipe_info`, `swipe_id`, `mes`, and `extra.yantai_echoes_map`
 * 100% consistent and preserving all remaining favorites/notes/hidden flags.
 *
 * Never deletes the last remaining swipe on a message, and refuses to delete
 * the active canonical swipe unless `allowCanonical: true` is explicitly passed.
 *
 * @param {object} message
 * @param {number[]} indicesToDelete
 * @param {{ allowCanonical?: boolean }} [options]
 */
export function permanentlyDeleteSwipes(message, indicesToDelete, { allowCanonical = false } = {}) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.swipes) || message.swipes.length <= 1) {
    return { ok: false, reason: 'cannot_delete_last', deletedCount: 0, deletedIndices: [], reclaimBytes: 0 };
  }

  const totalBefore = message.swipes.length;
  const oldCanonicalSwipeId = Math.max(0, Math.min(totalBefore - 1, Number(message.swipe_id ?? 0) || 0));

  const uniqueValid = Array.from(
    new Set(
      (Array.isArray(indicesToDelete) ? indicesToDelete : [indicesToDelete])
        .map(v => Number(v))
        .filter(idx => Number.isInteger(idx) && idx >= 0 && idx < totalBefore),
    ),
  ).sort((a, b) => a - b);

  const targets = allowCanonical
    ? uniqueValid
    : uniqueValid.filter(idx => idx !== oldCanonicalSwipeId);

  if (targets.length === 0) {
    return {
      ok: false,
      reason: uniqueValid.includes(oldCanonicalSwipeId) && !allowCanonical ? 'canonical_protected' : 'empty_targets',
      deletedCount: 0,
      deletedIndices: [],
      reclaimBytes: 0,
    };
  }

  if (targets.length >= totalBefore) {
    return { ok: false, reason: 'cannot_delete_last', deletedCount: 0, deletedIndices: [], reclaimBytes: 0 };
  }

  let reclaimBytes = 0;
  const deletedHashes = new Set();
  for (const idx of targets) {
    reclaimBytes += estimateSwipeBytes(message, idx);
    deletedHashes.add(hashSwipeText(message.swipes[idx]));
  }

  const hasSwipeInfo = Array.isArray(message.swipe_info) && message.swipe_info.length > 0;
  if (hasSwipeInfo) {
    while (message.swipe_info.length < totalBefore) {
      message.swipe_info.push({});
    }
  }

  // Splice from highest index down so lower indices never shift mid-loop.
  for (let i = targets.length - 1; i >= 0; i--) {
    const idx = targets[i];
    message.swipes.splice(idx, 1);
    if (hasSwipeInfo) {
      message.swipe_info.splice(idx, 1);
    }
  }

  // Clean up orphaned hashes from yantai_echoes_map ONLY if no surviving swipe shares that exact text hash.
  if (message.extra?.yantai_echoes_map && typeof message.extra.yantai_echoes_map === 'object') {
    const survivingHashes = new Set(message.swipes.map(txt => hashSwipeText(txt)));
    for (const hash of deletedHashes) {
      if (!survivingHashes.has(hash)) {
        delete message.extra.yantai_echoes_map[hash];
      }
    }
  }

  const deletedCanonical = targets.includes(oldCanonicalSwipeId);
  const deletedBeforeCanonical = targets.filter(idx => idx < oldCanonicalSwipeId).length;
  const newCanonicalSwipeId = Math.max(
    0,
    Math.min(message.swipes.length - 1, oldCanonicalSwipeId - deletedBeforeCanonical),
  );
  message.swipe_id = newCanonicalSwipeId;

  if (deletedCanonical) {
    message.mes = message.swipes[newCanonicalSwipeId] ?? '';
    const info = message.swipe_info?.[newCanonicalSwipeId];
    if (info && typeof info === 'object') {
      if (info.send_date) message.send_date = info.send_date;
      if (info.gen_started) message.gen_started = info.gen_started;
      if (info.gen_finished) message.gen_finished = info.gen_finished;
      if (info.extra && typeof info.extra === 'object') {
        const echoesMap = message.extra?.yantai_echoes_map;
        message.extra = structuredClone(info.extra);
        if (echoesMap) message.extra.yantai_echoes_map = echoesMap;
      }
    }
  }

  return {
    ok: true,
    deletedCount: targets.length,
    deletedIndices: targets,
    reclaimBytes,
    oldCanonicalSwipeId,
    newCanonicalSwipeId,
    canonicalChanged: deletedCanonical,
    remainingTotal: message.swipes.length,
  };
}

/**
 * Scan the entire active chat for purgeable hidden swipes across all eligible AI floors.
 * @param {Array<object>} chat
 */
export function summarizeChatHiddenSwipes(chat) {
  const floors = [];
  let purgeableCount = 0;
  let totalHiddenCount = 0;
  let skippedProtectedCount = 0;
  let reclaimBytes = 0;

  if (!Array.isArray(chat)) {
    return { floorCount: 0, purgeableCount: 0, totalHiddenCount: 0, skippedProtectedCount: 0, reclaimBytes: 0, floors };
  }

  for (let mesId = 1; mesId < chat.length; mesId++) {
    const message = chat[mesId];
    if (!isEchoesEligibleMessage(mesId, message)) continue;
    const plan = getMessagePurgeableHiddenSwipes(message, { protectStarredOrNoted: true, protectCanonical: true });
    totalHiddenCount += plan.hiddenCount;
    skippedProtectedCount += plan.skippedCanonicalCount + plan.skippedStarredCount;
    if (plan.purgeableIndices.length > 0) {
      purgeableCount += plan.purgeableIndices.length;
      reclaimBytes += plan.reclaimBytes;
      floors.push({
        mesId,
        purgeableIndices: plan.purgeableIndices,
        reclaimBytes: plan.reclaimBytes,
      });
    }
  }

  return {
    floorCount: floors.length,
    purgeableCount,
    totalHiddenCount,
    skippedProtectedCount,
    reclaimBytes,
    floors,
  };
}

/**
 * Permanently delete all safe-to-purge (non-canonical, non-starred/noted) hidden swipes
 * across every eligible floor in the active chat.
 * @param {Array<object>} chat
 */
export function purgeChatHiddenSwipes(chat) {
  const summary = summarizeChatHiddenSwipes(chat);
  let deletedCount = 0;
  let reclaimBytes = 0;
  const affectedMesIds = [];

  for (const floor of summary.floors) {
    const res = permanentlyDeleteSwipes(chat[floor.mesId], floor.purgeableIndices, { allowCanonical: false });
    if (res.ok && res.deletedCount > 0) {
      deletedCount += res.deletedCount;
      reclaimBytes += res.reclaimBytes;
      affectedMesIds.push(floor.mesId);
    }
  }

  return {
    floorCount: affectedMesIds.length,
    deletedCount,
    skippedProtectedCount: summary.skippedProtectedCount,
    reclaimBytes,
    affectedMesIds,
  };
}

/**
 * Plan which unselected swipes (non-active, non-starred, non-noted — whether visible
 * or hidden) on a single floor are safe to permanently delete.
 * Always protects the active canonical swipe, starred/noted swipes by default,
 * and guarantees at least 1 swipe remains on the message.
 * @param {object} message
 * @param {{ protectStarredOrNoted?: boolean, protectCanonical?: boolean }} [options]
 */
export function getMessagePurgeableUnselectedSwipes(
  message,
  { protectStarredOrNoted = true, protectCanonical = true } = {},
) {
  const summary = summarizeMessageEchoes(message);
  const purgeableIndices = [];
  let skippedCanonicalCount = 0;
  let skippedStarredCount = 0;
  let reclaimBytes = 0;

  if (summary.total <= 1) {
    return {
      total: summary.total,
      purgeableIndices,
      skippedCanonicalCount,
      skippedStarredCount,
      reclaimBytes,
    };
  }

  for (const item of summary.items) {
    if (protectCanonical && item.isCanonical) {
      skippedCanonicalCount += 1;
      continue;
    }
    if (protectStarredOrNoted && (item.meta.starred || Boolean(item.meta.note))) {
      skippedStarredCount += 1;
      continue;
    }
    purgeableIndices.push(item.index);
  }

  // Hard safety guard: never leave a message with 0 swipes.
  if (purgeableIndices.length >= summary.total) {
    purgeableIndices.pop();
  }

  for (const idx of purgeableIndices) {
    reclaimBytes += estimateSwipeBytes(message, idx);
  }

  return {
    total: summary.total,
    purgeableIndices,
    skippedCanonicalCount,
    skippedStarredCount,
    reclaimBytes,
  };
}

/**
 * Scan the entire active chat for purgeable non-active, non-starred/noted swipes
 * across all eligible AI floors (never touches message #0 greetings or user messages).
 * @param {Array<object>} chat
 */
export function summarizeChatUnselectedSwipes(chat) {
  const floors = [];
  let purgeableCount = 0;
  let skippedStarredCount = 0;
  let skippedCanonicalCount = 0;
  let reclaimBytes = 0;

  if (!Array.isArray(chat)) {
    return {
      floorCount: 0,
      purgeableCount: 0,
      skippedStarredCount: 0,
      skippedCanonicalCount: 0,
      reclaimBytes: 0,
      floors,
    };
  }

  for (let mesId = 1; mesId < chat.length; mesId++) {
    const message = chat[mesId];
    if (!isEchoesEligibleMessage(mesId, message)) continue;
    const plan = getMessagePurgeableUnselectedSwipes(message, {
      protectStarredOrNoted: true,
      protectCanonical: true,
    });
    skippedStarredCount += plan.skippedStarredCount;
    skippedCanonicalCount += plan.skippedCanonicalCount;
    if (plan.purgeableIndices.length > 0) {
      purgeableCount += plan.purgeableIndices.length;
      reclaimBytes += plan.reclaimBytes;
      floors.push({
        mesId,
        purgeableIndices: plan.purgeableIndices,
        reclaimBytes: plan.reclaimBytes,
      });
    }
  }

  return {
    floorCount: floors.length,
    purgeableCount,
    skippedStarredCount,
    skippedCanonicalCount,
    reclaimBytes,
    floors,
  };
}

/**
 * Permanently delete all non-active, non-starred/noted swipes across every eligible
 * AI floor in the active chat (never touches message #0 greetings, active swipes,
 * or starred/noted swipes).
 * @param {Array<object>} chat
 */
export function purgeChatUnselectedSwipes(chat) {
  const summary = summarizeChatUnselectedSwipes(chat);
  let deletedCount = 0;
  let reclaimBytes = 0;
  const affectedMesIds = [];

  for (const floor of summary.floors) {
    const res = permanentlyDeleteSwipes(chat[floor.mesId], floor.purgeableIndices, { allowCanonical: false });
    if (res.ok && res.deletedCount > 0) {
      deletedCount += res.deletedCount;
      reclaimBytes += res.reclaimBytes;
      affectedMesIds.push(floor.mesId);
    }
  }

  return {
    floorCount: affectedMesIds.length,
    deletedCount,
    skippedStarredCount: summary.skippedStarredCount,
    skippedCanonicalCount: summary.skippedCanonicalCount,
    reclaimBytes,
    affectedMesIds,
  };
}

/**
 * Count how many regular (non-system, non-tool-invocation) messages appear strictly before
 * `targetMesId` in `chat`.
 *
 * Since SillyTavern 1.20.0+, a single tool-call message in `chat` can expand into multiple
 * prompt entries in `coreChat` (each carrying `extra.tool_invocations`). Counting only
 * non-tool entries both here and in `findCoreChatCutIndex()` guarantees the interceptor
 * never cuts off regular messages before `targetMesId` when tool calls are present.
 *
 * @param {Array<object>} chat
 * @param {number} targetMesId
 * @returns {number}
 */
export function countCoreChatMessagesBefore(chat, targetMesId) {
  if (!Array.isArray(chat)) return 0;
  const limit = Math.max(0, Math.min(chat.length, Math.trunc(Number(targetMesId) || 0)));
  let count = 0;
  for (let i = 0; i < limit; i++) {
    const msg = chat[i];
    if (!msg || typeof msg !== 'object') continue;
    if (!msg.is_system && !msg.extra?.tool_invocations) {
      count += 1;
    }
  }
  return count;
}

/**
 * Check whether any tool-invocation message appears strictly between the last regular
 * message before `targetMesId` and `targetMesId` itself.
 *
 * @param {Array<object>} chat
 * @param {number} targetMesId
 * @returns {boolean}
 */
export function hasTrailingToolInvocationsBefore(chat, targetMesId) {
  if (!Array.isArray(chat)) return false;
  const limit = Math.max(0, Math.min(chat.length, Math.trunc(Number(targetMesId) || 0)));
  for (let i = limit - 1; i >= 0; i--) {
    const msg = chat[i];
    if (!msg || typeof msg !== 'object') continue;
    if (msg.extra?.tool_invocations) return true;
    if (!msg.is_system) return false;
  }
  return false;
}

/**
 * Find the exact splice index inside SillyTavern's `coreChat` array corresponding to
 * `keepRegularCount` non-tool-invocation entries before the target message.
 * Entries carrying `extra.tool_invocations` are skipped while counting so multi-entry
 * tool-call expansion in SillyTavern 1.20.0+ never shifts the cut boundary.
 *
 * @param {Array<object>} coreChat
 * @param {number} keepRegularCount
 * @param {{ keepTrailingTools?: boolean }} [options]
 * @returns {number}
 */
export function findCoreChatCutIndex(coreChat, keepRegularCount, { keepTrailingTools = false } = {}) {
  if (!Array.isArray(coreChat)) return 0;
  const target = Math.max(0, Math.trunc(Number(keepRegularCount) || 0));
  if (target === 0 && !keepTrailingTools) return 0;

  let seenRegular = 0;
  for (let i = 0; i < coreChat.length; i++) {
    const entry = coreChat[i];
    if (entry?.extra?.tool_invocations) continue;
    if (seenRegular >= target) {
      return i;
    }
    seenRegular += 1;
    if (seenRegular === target && !keepTrailingTools) {
      return i + 1;
    }
  }
  return coreChat.length;
}

/**
 * Verify that the live SillyTavern context is still pointing at the exact same open chat
 * and message object captured before an async generation started.
 *
 * @param {object} liveCtx
 * @param {{ chatId: string, groupId: string | null, characterId: number | string | null, chatRef: Array<object>, mesId: number, messageRef: object }} snapshot
 * @returns {boolean}
 */
export function isSameActiveChatMessage(liveCtx, snapshot) {
  if (!liveCtx || !snapshot || !Array.isArray(liveCtx.chat)) return false;
  const liveChatId = String(liveCtx.getCurrentChatId?.() ?? liveCtx.chatId ?? '');
  const liveGroupId = liveCtx.groupId ?? null;
  const liveCharId = liveCtx.characterId ?? null;
  if (liveChatId !== snapshot.chatId) return false;
  if (String(liveGroupId ?? '') !== String(snapshot.groupId ?? '')) return false;
  if (!snapshot.groupId && String(liveCharId ?? '') !== String(snapshot.characterId ?? '')) return false;
  if (liveCtx.chat !== snapshot.chatRef) return false;
  if (liveCtx.chat[snapshot.mesId] !== snapshot.messageRef) return false;
  return true;
}

/**
 * Resolve the character index (`chid`) of the group chat member who authored `message`.
 * Matches SillyTavern's group-chats.js lookup priority:
 * 1. Exact `message.original_avatar` match in `characters`
 * 2. Avatar filename extracted from `message.force_avatar` (including `/thumbnail?...&file=...`)
 * 3. Legacy `message.name` match preferring current members of the active group
 *
 * @param {object} message
 * @param {{ groupId?: string | null, groups?: Array<object>, characters?: Array<object> }} [options]
 * @returns {{ inGroup: boolean, chId: number, memberName: string }}
 */
export function resolveGroupMemberChIdForMessage(
  message,
  { groupId = null, groups = [], characters = [] } = {},
) {
  const fallbackName = String(message?.name || '').trim();
  if (!groupId) {
    return { inGroup: false, chId: -1, memberName: fallbackName };
  }
  if (!message || !Array.isArray(characters) || characters.length === 0) {
    return { inGroup: true, chId: -1, memberName: fallbackName };
  }

  const group = Array.isArray(groups)
    ? groups.find(g => g && String(g.id) === String(groupId))
    : null;
  const memberAvatars = Array.isArray(group?.members) ? group.members : [];
  const memberSet = new Set(memberAvatars);

  const origAvatar = String(message.original_avatar || '').trim();
  if (origAvatar) {
    const idx = characters.findIndex(c => c && c.avatar === origAvatar);
    if (idx !== -1) {
      return {
        inGroup: true,
        chId: idx,
        memberName: String(characters[idx].name || fallbackName),
      };
    }
  }

  const forceAvatar = String(message.force_avatar || '').trim();
  if (forceAvatar) {
    let candidateAvatar = '';
    try {
      const parsed = new URL(forceAvatar, 'http://localhost');
      candidateAvatar = parsed.searchParams.get('file') || parsed.pathname.split('/').pop() || '';
    } catch (_) {
      candidateAvatar = forceAvatar.split('/').pop() || '';
    }
    try {
      candidateAvatar = decodeURIComponent(candidateAvatar);
    } catch (_) {
      // keep raw candidate
    }
    candidateAvatar = candidateAvatar.trim();
    if (candidateAvatar) {
      const idx = characters.findIndex(c => c && c.avatar === candidateAvatar);
      if (idx !== -1) {
        return {
          inGroup: true,
          chId: idx,
          memberName: String(characters[idx].name || fallbackName),
        };
      }
    }
  }

  if (fallbackName) {
    if (memberSet.size > 0) {
      const inGroupIdx = characters.findIndex(
        c => c && c.name === fallbackName && memberSet.has(c.avatar),
      );
      if (inGroupIdx !== -1) {
        return {
          inGroup: true,
          chId: inGroupIdx,
          memberName: String(characters[inGroupIdx].name || fallbackName),
        };
      }
    }
    const anyIdx = characters.findIndex(c => c && c.name === fallbackName);
    if (anyIdx !== -1) {
      return {
        inGroup: true,
        chId: anyIdx,
        memberName: String(characters[anyIdx].name || fallbackName),
      };
    }
  }

  return { inGroup: true, chId: -1, memberName: fallbackName };
}
