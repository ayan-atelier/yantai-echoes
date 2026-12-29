import {
  AUTO_RETRY_MAX_ATTEMPTS_CAP,
  DEFAULT_SETTINGS,
  collectChatFavorites,
  countCoreChatMessagesBefore,
  detectAutoRetryReason,
  estimateSwipeBytes,
  extractCleanPreview,
  findAdjacentVisibleSwipeId,
  findCoreChatCutIndex,
  findDirectionalVisibleSwipeId,
  formatByteSize,
  getFloorNote,
  getMessagePurgeableHiddenSwipes,
  getMessagePurgeableUnselectedSwipes,
  getMessageSwipes,
  getSwipeMeta,
  groupFavoritesByFloor,
  hasTrailingToolInvocationsBefore,
  isEchoesEligibleMessage,
  isSameActiveChatMessage,
  mergeRescuedSwipesOnRegenerate,
  normalizeSettings,
  permanentlyDeleteSwipes,
  purgeChatHiddenSwipes,
  purgeChatUnselectedSwipes,
  resolveGroupMemberChIdForMessage,
  setFloorNote,
  setSwipeMeta,
  sortFavoriteItems,
  summarizeChatHiddenSwipes,
  summarizeChatUnselectedSwipes,
  summarizeMessageEchoes,
} from './core.js?v=1.3.7';
import {
  getActiveLang,
  syncActiveLang,
  t,
} from './i18n.js?v=1.3.7';

const EXTENSION_KEY = 'yantai_echoes';
const ECHOES_VERSION = '1.3.7';
const CONTROL_KEY = Symbol.for('yantai.control.registry.v1');
const MODAL_ID = 'yte-overview-modal';
const FAVORITES_MODAL_ID = 'yte-favorites-modal';
const SETTINGS_MODAL_ID = 'yte-settings-modal';
const WAND_FAV_BTN_ID = 'yte-wand-favorites-btn';

// 移动端浏览器 / WebView 破除 style.css 强缓存
try {
  const cssLinks = globalThis.document?.querySelectorAll?.('link[rel="stylesheet"][href*="yantai-echoes/style.css"]');
  if (cssLinks?.length) {
    for (const link of cssLinks) {
      const href = String(link.getAttribute('href') || '');
      if (!href.includes(`v=${ECHOES_VERSION}`)) {
        link.setAttribute('href', `${href.split('?')[0]}?v=${ECHOES_VERSION}`);
      }
    }
  }
} catch (_) { /* ignore */ }

/**
 * In-memory state per messageId:
 * mesId (number) -> {
 *   expanded: boolean,          // Whether the inline action bar is currently open on this floor
 *   previewSwipeId: number,     // Currently displayed swipe index on this floor
 *   editingNote: boolean,       // Whether inline note input is open on this floor
 *   originalHtml: string | null,
 *   originalReasoningHtml: string | null,
 *   originalReasoningHasContent: string | null,
 *   originalReasoningOpen: boolean,
 * }
 */
const previewMap = new Map();

/**
 * Snapshot taken right before SillyTavern's "Regenerate" deletes the last message,
 * so we can rescue all previous swipes into the newly generated message.
 */
let pendingRegenerateRescue = null;

/**
 * Track last observed swipe_id on the latest message so we know swipe direction
 * when skipping hidden swipes during native `< / >` swiping.
 */
let lastObservedLatestSwipe = { mesId: -1, swipeId: -1 };
let isAutoSkippingHiddenSwipe = false;
let isInternalRenderEmit = false;
let rollingMesId = -1;
let pendingHistoricalPromptScope = null;

/**
 * Official SillyTavern `generate_interceptor` declared in manifest.json.
 * Trims ONLY `Generate()`'s private `coreChat` copy when Echoes is rerolling
 * an earlier message, leaving the live `chat` array 100% untouched.
 */
async function yantaiEchoesGenerateInterceptor(coreChat, _contextSize, abort, type) {
  const scope = pendingHistoricalPromptScope;
  if (!scope || scope.consumed) return;
  if (type !== 'quiet') return;
  const liveCtx = getCtx();
  if (!isSameActiveChatMessage(liveCtx, scope.snapshot)) {
    scope.consumed = true;
    if (typeof abort === 'function') abort(true);
    return;
  }
  scope.consumed = true;
  if (Array.isArray(coreChat)) {
    const cutIndex = findCoreChatCutIndex(coreChat, scope.keepCount, {
      keepTrailingTools: scope.keepTrailingTools,
    });
    if (cutIndex < coreChat.length) {
      coreChat.splice(cutIndex);
    }
  }
}
globalThis.yantaiEchoesGenerateInterceptor = yantaiEchoesGenerateInterceptor;

/**
 * Runtime state for optional "空回 / 截断自动重 Roll" with strict safety guards:
 * - Never fires when user manually stopped generation (`GENERATION_STOPPED`);
 * - Never fires for quiet / impersonate / continue or floor #0;
 * - Caps consecutive auto-retries per `(chatId, mesId)` at `autoRetryMaxAttempts`.
 */
const autoRetryState = {
  timer: 0,
  mesId: -1,
  chatId: '',
  pendingLabel: '',
  pendingAttempt: 0,
  pendingMax: 0,
  isGenerating: false,
  userStopped: false,
  activeGenType: '',
  attemptsByFloor: new Map(),
};

function getCtx() {
  return globalThis.SillyTavern?.getContext?.() || null;
}

function getSettings() {
  const ctx = getCtx();
  const root = ctx?.extensionSettings;
  if (!root) {
    const fb = normalizeSettings();
    syncActiveLang(fb.language);
    return fb;
  }
  const normalized = normalizeSettings(root[EXTENSION_KEY]);
  if (!root[EXTENSION_KEY] || typeof root[EXTENSION_KEY] !== 'object') {
    root[EXTENSION_KEY] = { ...normalized };
  } else {
    Object.assign(root[EXTENSION_KEY], normalized);
  }
  syncActiveLang(root[EXTENSION_KEY].language);
  return root[EXTENSION_KEY];
}

function getLocalizedPreview(rawText) {
  const res = extractCleanPreview(rawText);
  const preview = res.previewKind === 'empty'
    ? t('preview.empty')
    : (res.previewKind === 'markup_only' ? t('preview.markupOnly') : res.preview);
  return { ...res, preview };
}

function formatAutoRetryReason(check) {
  return check?.detailKey ? t(check.detailKey, check.detailParams || {}) : (check?.label || '');
}

function updateSettings(patch = null, { notifyExternal = true } = {}) {
  const ctx = getCtx();
  const root = ctx?.extensionSettings;
  const current = getSettings();
  const prevLang = getActiveLang();
  const next = patch === null ? normalizeSettings() : normalizeSettings({ ...current, ...patch });
  if (root) {
    root[EXTENSION_KEY] = { ...next };
  }
  syncActiveLang(next.language);
  const langChanged = getActiveLang() !== prevLang;
  saveSettings();
  if (!next.enabled) {
    cancelPendingAutoRetry();
    restoreAllPreviews();
  } else if (!next.autoRetryEnabled) {
    cancelPendingAutoRetry();
  }
  if (langChanged) {
    refreshExtensionDrawerLocalization();
    registerControlModule();
  }
  syncExtensionDrawerSettingsUi();
  syncWandFavoritesButton();
  if (document.getElementById(SETTINGS_MODAL_ID)?.open) {
    renderSettingsModal();
  }
  decorateAllMessages();
  if (modalState.open) {
    renderOverviewModal({ rebuildShell: langChanged });
  }
  if (favoritesModalState.open) {
    renderFavoritesOverviewModal({ rebuildShell: langChanged });
  }
  if (notifyExternal) {
    globalThis.dispatchEvent?.(new CustomEvent('yantai:echoes:settings-updated'));
  }
  return next;
}

function saveSettings() {
  const ctx = getCtx();
  ctx?.saveSettingsDebounced?.();
}

async function persistChatNow() {
  const ctx = getCtx();
  if (!ctx) return;
  try {
    await ctx.saveChat?.();
    ctx.saveMetadataDebounced?.();
  } catch (err) {
    console.warn('[Echoes] Failed to save chat:', err);
  }
}

function persistChatQuietly() {
  void persistChatNow();
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function notify(message, type = 'info') {
  if (globalThis.toastr && typeof globalThis.toastr[type] === 'function') {
    globalThis.toastr[type](message, t('meta.toastTitle'), { timeOut: 2600 });
  }
}

function formatSwipeTextToHtml(mesId, message, rawText, isReasoning = false) {
  const ctx = getCtx();
  if (typeof ctx?.messageFormatting === 'function') {
    try {
      return ctx.messageFormatting(
        String(rawText ?? ''),
        message?.name || '',
        Boolean(message?.is_system),
        Boolean(message?.is_user),
        Number(mesId),
        {},
        Boolean(isReasoning),
      );
    } catch (err) {
      console.warn('[Echoes] messageFormatting fallback:', err);
    }
  }
  return esc(rawText).replace(/\r?\n/g, '<br>');
}

const TH_REQUEST_RENDER_MESSAGE_EVENT = 'TH_REQUEST_RENDER_MESSAGE';

function isTauriTavernManagedChatSurface() {
  try {
    const query = globalThis.__TAURITAVERN__?.api?.chatSurface?.isManagedOwnershipRequired;
    return typeof query === 'function' && query() === true;
  } catch {
    return false;
  }
}

/**
 * Notify SillyTavern and third-party frontend renderers (such as JS-Slash-Runner / 酒馆助手)
 * that `.mes_text` on `mesId` has been updated.
 *
 * CRITICAL:
 * - During non-destructive historical preview (`previewOnly: true`), `chat[mesId].mes` is
 *   deliberately left on the canonical (last) swipe. Emitting `CHARACTER_MESSAGE_RENDERED`
 *   causes JS-Slash-Runner on TauriTavern Managed ChatSurface to run `redisplayChat()` and
 *   causes `translate` / third-party listeners reading `chat[mesId].mes` to immediately
 *   overwrite `.mes_text` back to the last roll!
 * - In `previewOnly` mode we NEVER emit `CHARACTER_MESSAGE_RENDERED`; on non-TT surfaces we
 *   emit JS-Slash-Runner's DOM-only `TH_REQUEST_RENDER_MESSAGE` event so frontend iframes
 *   and macros re-render purely from the live `.mes_text` DOM without touching canonical data.
 * @param {number} mesId
 * @param {{ previewOnly?: boolean }} [options]
 */
function notifyMessageDomUpdated(mesId, { previewOnly = false } = {}) {
  const ctx = getCtx();
  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  if (!ctx || !mesEl) return;

  try {
    if (typeof ctx.addCopyToCodeBlocks === 'function') {
      ctx.addCopyToCodeBlocks(globalThis.$ ? globalThis.$(mesEl) : mesEl);
    }
  } catch (_) {
    // ignore
  }

  const eventSource = ctx.eventSource;
  if (!eventSource || typeof eventSource.emit !== 'function') return;

  if (previewOnly) {
    if (isTauriTavernManagedChatSurface()) return;
    isInternalRenderEmit = true;
    try {
      void Promise.resolve(eventSource.emit(TH_REQUEST_RENDER_MESSAGE_EVENT, Number(mesId))).finally(() => {
        isInternalRenderEmit = false;
      });
    } catch (err) {
      isInternalRenderEmit = false;
      console.warn('[Echoes] Preview render event emit warning:', err);
    }
    return;
  }

  const eventTypes = ctx.eventTypes || ctx.event_types;
  const message = ctx.chat?.[mesId];
  const renderEvent = message?.is_user
    ? eventTypes?.USER_MESSAGE_RENDERED
    : eventTypes?.CHARACTER_MESSAGE_RENDERED;

  if (renderEvent) {
    isInternalRenderEmit = true;
    try {
      void Promise.resolve(eventSource.emit(renderEvent, Number(mesId), EXTENSION_KEY)).finally(() => {
        isInternalRenderEmit = false;
      });
    } catch (err) {
      isInternalRenderEmit = false;
      console.warn('[Echoes] Render event emit warning:', err);
    }
  }
}

function ensureFloorState(mesId, message) {
  const summary = summarizeMessageEchoes(message);
  let state = previewMap.get(mesId);
  if (!state) {
    state = {
      expanded: false,
      previewSwipeId: summary.canonicalSwipeId,
      editingNote: false,
      originalHtml: null,
      originalReasoningHtml: null,
      originalReasoningHasContent: null,
      originalReasoningOpen: false,
    };
    previewMap.set(mesId, state);
    return state;
  }
  const maxIdx = Math.max(0, summary.total - 1);
  if (!Number.isInteger(state.previewSwipeId) || state.previewSwipeId < 0 || state.previewSwipeId > maxIdx) {
    state.previewSwipeId = summary.canonicalSwipeId;
  } else if (!state.expanded && state.originalHtml === null) {
    const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
    if (!mesEl?.hasAttribute('data-yte-previewing')) {
      state.previewSwipeId = summary.canonicalSwipeId;
    }
  }
  return state;
}

/**
 * Restore a single message's DOM back to its canonical swipe without touching chat data.
 * @param {number} mesId
 * @param {{ keepExpanded?: boolean }} [options]
 */
function restoreMessageToCanonicalDom(mesId, { keepExpanded = false } = {}) {
  const state = previewMap.get(mesId);
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  const wasPreviewing = Boolean(
    mesEl?.hasAttribute('data-yte-previewing') ||
    (state && state.originalHtml !== null),
  );

  if (mesEl && message && wasPreviewing) {
    const swipes = getMessageSwipes(message);
    const canonicalSwipeId = Math.max(0, Math.min(swipes.length - 1, Number(message.swipe_id ?? 0) || 0));
    const textEl = mesEl.querySelector('.mes_text');
    if (textEl) {
      if (swipes[canonicalSwipeId] !== undefined) {
        textEl.innerHTML = formatSwipeTextToHtml(mesId, message, swipes[canonicalSwipeId], false);
      } else if (state?.originalHtml != null) {
        textEl.innerHTML = state.originalHtml;
      }
    }

    const detailsEl = mesEl.querySelector('details.mes_reasoning_details');
    const reasoningEl = mesEl.querySelector('.mes_reasoning');
    if (detailsEl && reasoningEl && state?.originalReasoningHtml != null) {
      reasoningEl.innerHTML = state.originalReasoningHtml;
      if (state.originalReasoningHasContent != null) {
        detailsEl.setAttribute('data-has-content', state.originalReasoningHasContent);
      } else {
        detailsEl.removeAttribute('data-has-content');
      }
      detailsEl.open = Boolean(state.originalReasoningOpen);
    }

    mesEl.removeAttribute('data-yte-previewing');
    mesEl.removeAttribute('data-yte-preview-swipe');
  } else if (mesEl) {
    mesEl.removeAttribute('data-yte-previewing');
    mesEl.removeAttribute('data-yte-preview-swipe');
  }

  if (!keepExpanded) {
    previewMap.delete(mesId);
  } else if (state && message) {
    const swipes = getMessageSwipes(message);
    const canonicalSwipeId = Math.max(0, Math.min(swipes.length - 1, Number(message.swipe_id ?? 0) || 0));
    state.previewSwipeId = canonicalSwipeId;
    state.editingNote = false;
    state.originalHtml = null;
    state.originalReasoningHtml = null;
  }

  if (wasPreviewing) {
    notifyMessageDomUpdated(mesId, { previewOnly: true });
  }
}

/**
 * Restore all currently previewed messages back to their canonical plot state.
 * @param {number} [exceptMesId=-1]
 */
function restoreAllPreviews(exceptMesId = -1) {
  for (const mesId of [...previewMap.keys()]) {
    if (mesId === exceptMesId) continue;
    restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    decorateMessageElement(mesId);
  }
}

/**
 * Write the target preview swipe HTML & reasoning directly onto `mesEl` without mutating `chat[mesId]`.
 * Shared by `applyInPlacePreview` and `decorateMessageElement`'s DOM self-heal guard.
 */
function renderPreviewDomOnFloor(mesId, message, mesEl, state, targetSwipeId, summary) {
  const textEl = mesEl.querySelector('.mes_text');
  const detailsEl = mesEl.querySelector('details.mes_reasoning_details');
  const reasoningEl = mesEl.querySelector('.mes_reasoning');

  // Snapshot canonical DOM before leaving canonical swipe for the first time
  if (state.originalHtml === null && textEl) {
    state.originalHtml = textEl.innerHTML;
    if (detailsEl && reasoningEl) {
      state.originalReasoningHtml = reasoningEl.innerHTML;
      state.originalReasoningHasContent = detailsEl.getAttribute('data-has-content');
      state.originalReasoningOpen = Boolean(detailsEl.open);
    }
  }

  const targetItem = summary.items[targetSwipeId];
  if (textEl && targetItem) {
    textEl.innerHTML = formatSwipeTextToHtml(mesId, message, targetItem.text, false);
  }
  if (detailsEl && reasoningEl && targetItem) {
    if (targetItem.reasoning) {
      reasoningEl.innerHTML = formatSwipeTextToHtml(mesId, message, targetItem.reasoning, true);
      detailsEl.setAttribute('data-has-content', 'true');
    } else {
      reasoningEl.innerHTML = '';
      detailsEl.removeAttribute('data-has-content');
      detailsEl.open = false;
    }
  }
  mesEl.setAttribute('data-yte-previewing', 'true');
  mesEl.setAttribute('data-yte-preview-swipe', String(targetSwipeId));
}

/**
 * Render a non-destructive preview of `targetSwipeId` inside historical floor `mesId`
 * and open the floor's inline action bar so the user has all controls right there.
 * Does NOT modify `chat[mesId].mes` or `chat[mesId].swipe_id`.
 * @param {number} mesId
 * @param {number} targetSwipeId
 * @param {{ expandBar?: boolean }} [options]
 */
function applyInPlacePreview(mesId, targetSwipeId, { expandBar = true } = {}) {
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  if (!message || !mesEl) return;

  const summary = summarizeMessageEchoes(message);
  if (summary.total < 1) return;

  const clampedSwipeId = Math.max(0, Math.min(summary.total - 1, Number(targetSwipeId) || 0));
  const state = ensureFloorState(mesId, message);
  state.expanded = Boolean(expandBar);
  state.editingNote = false;

  if (clampedSwipeId === summary.canonicalSwipeId) {
    restoreMessageToCanonicalDom(mesId, { keepExpanded: Boolean(expandBar) });
    decorateMessageElement(mesId);
    return;
  }

  state.previewSwipeId = clampedSwipeId;
  renderPreviewDomOnFloor(mesId, message, mesEl, state, clampedSwipeId, summary);
  decorateMessageElement(mesId);
  notifyMessageDomUpdated(mesId, { previewOnly: true });
}

/**
 * Decorate a single `.mes[mesid]` element:
 * - Default (untouched): 100% invisible native `< 2/3 >` footer!
 * - Active (after clicking `<`, `2/3`, or `>`): shows the sleek inline action bar right above the footer!
 * @param {number} mesId
 */
function isOpeningGreetingFloor(mesId) {
  return Number(mesId) === 0;
}

function decorateMessageElement(mesId) {
  const settings = getSettings();
  const ctx = getCtx();
  const chat = ctx?.chat;
  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  if (!mesEl) return;

  mesEl.querySelector('.yte-header-pill')?.remove();
  const existingDock = mesEl.querySelector('.yte-dock');

  if (!settings.enabled || !Array.isArray(chat) || !chat[mesId]) {
    existingDock?.remove();
    mesEl.removeAttribute('data-yte-historical');
    mesEl.removeAttribute('data-yte-multi');
    mesEl.removeAttribute('data-yte-can-left');
    mesEl.removeAttribute('data-yte-previewing');
    mesEl.removeAttribute('data-yte-preview-swipe');
    mesEl.removeAttribute('data-yte-hidden-floor');
    mesEl.removeAttribute('data-yte-hidden-latest');
    return;
  }

  const message = chat[mesId];
  if (!isEchoesEligibleMessage(mesId, message)) {
    existingDock?.remove();
    mesEl.removeAttribute('data-yte-historical');
    mesEl.removeAttribute('data-yte-multi');
    mesEl.removeAttribute('data-yte-can-left');
    mesEl.removeAttribute('data-yte-previewing');
    mesEl.removeAttribute('data-yte-preview-swipe');
    mesEl.removeAttribute('data-yte-hidden-floor');
    mesEl.removeAttribute('data-yte-hidden-latest');
    return;
  }

  const isHiddenFloor = Boolean(message.is_system);
  if (isHiddenFloor) {
    mesEl.setAttribute('data-yte-hidden-floor', 'true');
  } else {
    mesEl.removeAttribute('data-yte-hidden-floor');
  }

  const summary = summarizeMessageEchoes(message);
  const isLatestMessage = mesId === chat.length - 1;
  const state = previewMap.get(mesId);
  const maxSwipeIdx = Math.max(0, summary.total - 1);
  if (state && (!Number.isInteger(state.previewSwipeId) || state.previewSwipeId < 0 || state.previewSwipeId > maxSwipeIdx)) {
    state.previewSwipeId = summary.canonicalSwipeId;
  }
  const activeSwipeId = (!isLatestMessage && state) ? state.previewSwipeId : summary.canonicalSwipeId;
  const isPreviewingOther = !isLatestMessage && activeSwipeId !== summary.canonicalSwipeId;
  if (
    isPreviewingOther &&
    state &&
    (mesEl.getAttribute('data-yte-previewing') !== 'true' ||
      mesEl.getAttribute('data-yte-preview-swipe') !== String(activeSwipeId))
  ) {
    // 自愈护栏：若虚拟滚动或外部重绘在预览期间重建了本楼 DOM（冲回最后一条主线正文），立即补回当前预览分支内容
    renderPreviewDomOnFloor(mesId, message, mesEl, state, activeSwipeId, summary);
    notifyMessageDomUpdated(mesId, { previewOnly: true });
  }
  const activeMeta = getSwipeMeta(message, activeSwipeId);
  const isRollingThisFloor = rollingMesId === mesId;

  const counterEl = mesEl.querySelector('.swipes-counter');
  const leftEl = mesEl.querySelector('.swipe_left');
  const rightEl = mesEl.querySelector('.swipe_right');

  const visiblePool = summary.visibleIndices.length > 0
    ? summary.visibleIndices
    : summary.items.map(i => i.index);
  const posInPool = visiblePool.indexOf(activeSwipeId);
  const canSwipeLeft = summary.total > 1 && (posInPool > 0 || (posInPool === -1 && activeSwipeId > (visiblePool[0] ?? 0)));
  const isAtLastSwipe = posInPool === -1
    ? activeSwipeId >= (visiblePool[visiblePool.length - 1] ?? summary.total - 1)
    : posInPool >= visiblePool.length - 1;

  const isOverswipeGenerating = isLatestMessage
    && Array.isArray(message.swipes)
    && message.swipes.length > 0
    && Number(message.swipe_id) >= message.swipes.length;

  const isHostHidingSwipes = typeof document !== 'undefined' && (
    document.body?.classList?.contains('hideAllSwipeButtons') ||
    document.body?.dataset?.swiping === 'true'
  );

  if (!isLatestMessage && settings.enableHistoricalSwipes) {
    mesEl.setAttribute('data-yte-historical', 'true');
    mesEl.removeAttribute('data-yte-hidden-latest');
    mesEl.setAttribute('data-yte-multi', summary.total > 1 ? 'true' : 'false');
    mesEl.setAttribute('data-yte-can-left', canSwipeLeft ? 'true' : 'false');
    if (leftEl) {
      leftEl.hidden = !canSwipeLeft;
      if (canSwipeLeft && leftEl.style.display === 'none') {
        leftEl.style.display = '';
      }
    }
    if (rightEl) {
      rightEl.hidden = false;
      if (rightEl.style.display === 'none') {
        rightEl.style.display = '';
      }
    }
  } else if (isLatestMessage) {
    mesEl.removeAttribute('data-yte-historical');
    mesEl.setAttribute('data-yte-multi', summary.total > 1 ? 'true' : 'false');
    mesEl.setAttribute('data-yte-can-left', canSwipeLeft ? 'true' : 'false');
    if (isHiddenFloor) {
      mesEl.setAttribute('data-yte-hidden-latest', 'true');
    } else {
      mesEl.removeAttribute('data-yte-hidden-latest');
    }
    if ((summary.total > 1 || isHiddenFloor) && !isHostHidingSwipes && !isOverswipeGenerating) {
      if (summary.total > 1) {
        mesEl.classList.add('swipes_visible');
      }
      if (leftEl) {
        leftEl.hidden = isHiddenFloor ? !canSwipeLeft : false;
        if ((!isHiddenFloor || canSwipeLeft) && leftEl.style.display === 'none') {
          leftEl.style.display = '';
        }
      }
      if (rightEl) {
        rightEl.hidden = false;
        if (rightEl.style.display === 'none') {
          rightEl.style.display = '';
        }
      }
    }
  } else {
    mesEl.removeAttribute('data-yte-historical');
    mesEl.removeAttribute('data-yte-hidden-latest');
    mesEl.removeAttribute('data-yte-multi');
    mesEl.removeAttribute('data-yte-can-left');
  }

  if (counterEl) {
    counterEl.hidden = false;
    counterEl.classList.add('swipe-picker-enabled', 'interactable');
    counterEl.setAttribute('role', 'button');

    if (isRollingThisFloor) {
      counterEl.textContent = '…';
    } else if (isOverswipeGenerating) {
      const nextNum = Number(message.swipe_id) + 1;
      counterEl.textContent = `${nextNum}/${nextNum}`;
    } else {
      const starMark = activeMeta.starred ? '★' : '';
      const previewMark = isPreviewingOther ? '*' : '';
      counterEl.textContent = `${starMark}${activeSwipeId + 1}/${summary.total}${previewMark}`;
    }

    const noteHint = activeMeta.note ? t('counter.noteHint', { note: activeMeta.note }) : '';
    const previewHint = isPreviewingOther
      ? t('counter.previewHint', { active: activeSwipeId + 1, canonical: summary.canonicalSwipeId + 1 })
      : '';
    counterEl.title = t('counter.title', { previewHint, noteHint });
  }

  if (!isLatestMessage && leftEl) {
    leftEl.title = canSwipeLeft ? t('counter.leftTitle') : '';
  }
  if (!isLatestMessage && rightEl) {
    rightEl.title = isAtLastSwipe ? t('counter.rightLastTitle') : t('counter.rightNextTitle');
  }

  // Only render the inline action dock when the user has actively clicked `<`, `2/3`, or `>` on this floor
  // (or when currently previewing a non-canonical swipe / rolling on this floor)!
  const shouldShowDock = Boolean(state?.expanded || isPreviewingOther || isRollingThisFloor);
  if (!shouldShowDock) {
    existingDock?.remove();
    return;
  }

  const host = mesEl.querySelector('.mes_bias') || mesEl.querySelector('.mes_block');
  if (!host) return;

  let dock = existingDock;
  if (!dock) {
    dock = document.createElement('div');
    dock.className = 'yte-dock';
    host.appendChild(dock);
  }
  dock.dataset.mesid = String(mesId);

  const hiddenSuffix = summary.hiddenCount
    ? t('dock.statusHiddenSuffix', { count: summary.hiddenCount })
    : '';
  const statusHtml = isPreviewingOther
    ? `<span class="yte-status is-preview">${t('dock.statusPreview', { active: activeSwipeId + 1, total: summary.total })}</span>`
    : `<span class="yte-status">${t('dock.statusActive', { active: activeSwipeId + 1, total: summary.total, hiddenSuffix })}</span>`;

  const hiddenFloorTagHtml = isHiddenFloor
    ? `<span class="yte-floor-hidden-tag" title="${esc(t('dock.hiddenFloorTitle'))}">${esc(t('dock.hiddenFloorTag'))}</span>`
    : '';

  const chatFavSummary = collectChatFavorites(chat);

  const noteBadgeHtml = activeMeta.note && !state?.editingNote
    ? `<button type="button" class="yte-note-tag" data-action="edit-note" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" title="${esc(t('dock.noteEditTitle'))}"><i class="fa-solid fa-tag"></i> ${esc(activeMeta.note)}</button>`
    : '';

  const noteEditorHtml = state?.editingNote
    ? `<div class="yte-note-inline">
         <input type="text" class="yte-note-input" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" value="${esc(activeMeta.note)}" placeholder="${esc(t('dock.notePlaceholder', { num: activeSwipeId + 1 }))}" maxlength="80">
         <button type="button" class="yte-btn yte-btn-primary" data-action="save-note" data-mesid="${mesId}" data-swipeid="${activeSwipeId}">${esc(t('common.save'))}</button>
         <button type="button" class="yte-btn" data-action="cancel-note" data-mesid="${mesId}">${esc(t('common.cancel'))}</button>
       </div>`
    : '';

  dock.innerHTML = `
    <div class="yte-bar ${isPreviewingOther ? 'is-previewing' : ''}">
      <div class="yte-bar-top">
        <div class="yte-bar-info">
          ${statusHtml}
          ${hiddenFloorTagHtml}
          ${noteBadgeHtml}
        </div>
        <div class="yte-bar-top-actions">
          <button type="button" class="yte-close-bar" data-action="open-settings" data-mesid="${mesId}" title="${esc(t('dock.settingsTitle'))}">
            <i class="fa-solid fa-gear"></i> ${esc(t('common.settings'))}
          </button>
          <button type="button" class="yte-close-bar" data-action="collapse-bar" data-mesid="${mesId}" title="${esc(isPreviewingOther ? t('dock.backToActiveTitle', { canonical: summary.canonicalSwipeId + 1 }) : t('dock.collapseTitle'))}">
            ${isPreviewingOther ? `<i class="fa-solid fa-rotate-left"></i> ${esc(t('dock.backToActive', { canonical: summary.canonicalSwipeId + 1 }))}` : `<i class="fa-solid fa-xmark"></i> ${esc(t('common.collapse'))}`}
          </button>
        </div>
      </div>
      <div class="yte-bar-mid">
        <button type="button" class="yte-btn" data-action="open-modal" data-mesid="${mesId}" title="${esc(t('dock.allTitle', { total: summary.total }))}">
          <i class="fa-solid fa-layer-group"></i> ${esc(t('dock.allBtn', { total: summary.total }))}
        </button>
        <button type="button" class="yte-btn ${chatFavSummary.totalCount > 0 ? 'is-starred' : ''}" data-action="open-favorites" data-mesid="${mesId}" title="${esc(t('dock.favoritesTitle'))}">
          <i class="fa-solid fa-star"></i> ${esc(t('common.favorites'))}${chatFavSummary.totalCount > 0 ? ` (${chatFavSummary.totalCount})` : ''}
        </button>
        ${summary.hiddenCount > 0 ? `
          <button type="button" class="yte-btn yte-btn-hidden-shortcut" data-action="open-modal-hidden" data-mesid="${mesId}" title="${esc(t('dock.hiddenShortcutTitle', { count: summary.hiddenCount }))}">
            <i class="fa-regular fa-eye-slash"></i> ${esc(t('dock.hiddenShortcutBtn', { count: summary.hiddenCount }))}
          </button>
        ` : ''}
        ${!isLatestMessage ? `
          <button type="button" class="yte-btn yte-btn-primary" data-action="branch-from-current" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" title="${esc(t('dock.branchTitle', { num: activeSwipeId + 1 }))}">
            <i class="fa-solid fa-code-branch"></i> ${esc(t('dock.branchBtn'))}
          </button>
        ` : ''}
      </div>
      <div class="yte-bar-bottom">
        <button type="button" class="yte-btn ${activeMeta.starred ? 'is-starred' : ''}" data-action="toggle-star" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" title="${esc(activeMeta.starred ? t('dock.unstarTitle') : t('dock.starTitle'))}">
          <i class="fa-${activeMeta.starred ? 'solid' : 'regular'} fa-star"></i> ${esc(t('dock.starBtn'))}
        </button>
        <button type="button" class="yte-btn" data-action="edit-note" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" title="${esc(t('dock.noteTitle'))}">
          <i class="fa-regular fa-pen-to-square"></i> ${esc(t('common.note'))}
        </button>
        <button type="button" class="yte-btn" data-action="soft-hide-current" data-mesid="${mesId}" data-swipeid="${activeSwipeId}" title="${esc(t('dock.hideTitle'))}">
          <i class="fa-regular ${activeMeta.hidden ? 'fa-eye' : 'fa-eye-slash'}"></i> ${esc(activeMeta.hidden ? t('dock.restoreBtn') : t('dock.hideBtn'))}
        </button>
        <button type="button" class="yte-btn yte-btn-primary" data-action="reroll-floor" data-mesid="${mesId}" ${isRollingThisFloor ? 'disabled' : ''} title="${esc(t('dock.rerollTitle'))}">
          <i class="fa-solid ${isRollingThisFloor ? 'fa-spinner fa-spin' : 'fa-dice'}"></i> ${esc(isRollingThisFloor ? t('common.rolling') : t('common.reroll'))}
        </button>
      </div>
      ${noteEditorHtml}
    </div>
  `;
}

function decorateAllMessages() {
  const settings = getSettings();
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('swipeAllMessages', Boolean(settings.enabled && settings.enableHistoricalSwipes));
    document.body.classList.toggle('yte-enabled', Boolean(settings.enabled));
  }
  const mesElements = document.querySelectorAll('#chat .mes[mesid]');
  mesElements.forEach(el => {
    const mesId = Number(el.getAttribute('mesid'));
    if (Number.isInteger(mesId) && mesId >= 0) {
      decorateMessageElement(mesId);
    }
  });
}

// ============================================================================
// Auto-Retry Engine ("空回 / 截断自动重 Roll") & Fresh Swipe Trigger
// ============================================================================
async function triggerFreshLatestSwipe(mesId) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  const latestMes = chat?.[mesId];
  if (!ctx || !latestMes || mesId !== chat.length - 1) return false;

  const swipes = getMessageSwipes(latestMes);
  const currentIdx = Number(latestMes?.swipe_id ?? 0) || 0;

  // Jump straight to generating a brand-new swipe (`swipes.length`) even when mid-swipe or followed by hidden swipes
  if (Array.isArray(latestMes?.swipes) && latestMes.swipes.length > 0 && currentIdx < latestMes.swipes.length - 1) {
    if (typeof ctx.swipe?.to === 'function') {
      await ctx.swipe.to(null, 'right', {
        forceMesId: mesId,
        forceSwipeId: latestMes.swipes.length,
      });
      return true;
    }
    await setCanonicalSwipeOnMessage(mesId, swipes.length - 1, { keepExpanded: false });
  }

  if (typeof ctx.swipe?.right === 'function') {
    await ctx.swipe.right();
    return true;
  }
  const rightBtn = document.querySelector('#chat .mes.last_mes .swipe_right');
  if (rightBtn) {
    rightBtn.click();
    return true;
  }
  return false;
}

function clearRetryBannerDom() {
  document.querySelectorAll('#chat .yte-retry-banner').forEach(node => node.remove());
}

function renderRetryBannerDom(mesId, label, attempt, maxAttempts) {
  clearRetryBannerDom();
  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  const host = mesEl?.querySelector('.mes_bias') || mesEl?.querySelector('.mes_block');
  if (!host) return;
  const banner = document.createElement('div');
  banner.className = 'yte-retry-banner';
  banner.dataset.mesid = String(mesId);
  banner.innerHTML = `
    <span class="yte-retry-banner-text">
      <i class="fa-solid fa-arrows-rotate fa-spin"></i>
      ${t('retry.bannerText', { reason: esc(label), attempt, max: maxAttempts })}
    </span>
    <button type="button" class="yte-btn" data-yte-cancel-retry="1">${esc(t('common.cancel'))}</button>
  `;
  host.appendChild(banner);
}

function cancelPendingAutoRetry({ clearBanner = true } = {}) {
  if (autoRetryState.timer) {
    clearTimeout(autoRetryState.timer);
    autoRetryState.timer = 0;
  }
  autoRetryState.mesId = -1;
  autoRetryState.pendingLabel = '';
  autoRetryState.pendingAttempt = 0;
  autoRetryState.pendingMax = 0;
  if (clearBanner) {
    clearRetryBannerDom();
  }
}

function resetAutoRetryCounters() {
  cancelPendingAutoRetry({ clearBanner: true });
  autoRetryState.attemptsByFloor.clear();
}

function evaluateAutoRetryForLatestFloor() {
  const settings = getSettings();
  if (!settings.enabled || !settings.autoRetryEnabled) return;
  if (autoRetryState.isGenerating || autoRetryState.userStopped) return;
  if (['quiet', 'impersonate', 'continue'].includes(String(autoRetryState.activeGenType || '').toLowerCase())) {
    return;
  }

  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!ctx || !Array.isArray(chat) || chat.length <= 1) return;

  const mesId = chat.length - 1;
  const message = chat[mesId];
  if (!message || isOpeningGreetingFloor(mesId) || message.is_user || message.is_system || message.extra?.isSmallSys) {
    return;
  }

  const chatId = String(ctx.getCurrentChatId?.() || '');
  const floorKey = `${chatId}::${mesId}`;
  const check = detectAutoRetryReason(message.mes, settings);

  if (!check.shouldRetry) {
    autoRetryState.attemptsByFloor.delete(floorKey);
    cancelPendingAutoRetry({ clearBanner: true });
    return;
  }

  const usedAttempts = Number(autoRetryState.attemptsByFloor.get(floorKey) || 0);
  const reasonLabel = formatAutoRetryReason(check);
  if (usedAttempts >= settings.autoRetryMaxAttempts) {
    cancelPendingAutoRetry({ clearBanner: true });
    notify(t('retry.maxReachedToast', { reason: reasonLabel, used: usedAttempts }), 'warning');
    return;
  }

  const nextAttempt = usedAttempts + 1;
  cancelPendingAutoRetry({ clearBanner: true });
  autoRetryState.mesId = mesId;
  autoRetryState.chatId = chatId;
  autoRetryState.pendingLabel = reasonLabel;
  autoRetryState.pendingAttempt = nextAttempt;
  autoRetryState.pendingMax = settings.autoRetryMaxAttempts;
  renderRetryBannerDom(mesId, reasonLabel, nextAttempt, settings.autoRetryMaxAttempts);

  const failedSwipeId = Math.max(0, Number(message.swipe_id ?? 0) || 0);
  autoRetryState.timer = setTimeout(async () => {
    autoRetryState.timer = 0;
    clearRetryBannerDom();

    const liveSettings = getSettings();
    const liveCtx = getCtx();
    const liveChat = liveCtx?.chat;
    const liveChatId = String(liveCtx?.getCurrentChatId?.() || '');
    if (
      !liveSettings.enabled ||
      !liveSettings.autoRetryEnabled ||
      autoRetryState.isGenerating ||
      autoRetryState.userStopped ||
      liveChatId !== chatId ||
      !Array.isArray(liveChat) ||
      liveChat.length - 1 !== mesId
    ) {
      return;
    }

    const liveMes = liveChat[mesId];
    if (!liveMes || liveMes.is_user || liveMes.is_system) return;
    if (Math.max(0, Number(liveMes.swipe_id ?? 0) || 0) !== failedSwipeId) return;

    autoRetryState.attemptsByFloor.set(floorKey, nextAttempt);
    if (liveSettings.autoRetryHideFailed) {
      setSwipeMeta(liveMes, failedSwipeId, { hidden: true });
      persistChatQuietly();
      decorateMessageElement(mesId);
    }

    notify(t('retry.triggeringToast', { reason: formatAutoRetryReason(check), attempt: nextAttempt, max: liveSettings.autoRetryMaxAttempts }), 'info');
    try {
      await triggerFreshLatestSwipe(mesId);
    } catch (err) {
      console.warn('[Echoes] Auto-retry trigger failed:', err);
    }
  }, settings.autoRetryDelayMs);
}

// ============================================================================
// Historical Floor Re-rolling ("过去的楼层看爽了还想重 roll")
// ============================================================================
async function rollHistoricalMessage(mesId) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!ctx || !Array.isArray(chat) || !chat[mesId]) return;

  const message = chat[mesId];
  const isLatestFloor = mesId === chat.length - 1;
  const isHiddenFloor = Boolean(message.is_system);

  if (isLatestFloor && !isHiddenFloor) {
    await triggerFreshLatestSwipe(mesId);
    return;
  }

  if (rollingMesId !== -1 || autoRetryState.isGenerating || ctx.streamingProcessor) {
    notify(t('roll.busy'), 'warning');
    return;
  }

  if (!isEchoesEligibleMessage(mesId, message)) return;

  // In group chats, resolve the exact member who authored this message before generating
  const groupTarget = resolveGroupMemberChIdForMessage(message, {
    groupId: ctx.groupId ?? null,
    groups: ctx.groups,
    characters: ctx.characters,
  });
  if (groupTarget.inGroup && groupTarget.chId === -1) {
    notify(t('roll.groupMemberMissing', { name: groupTarget.memberName || '?' }), 'warning');
    return;
  }

  // Restore any previews on earlier floors so prompt context up to mesId - 1 is canonical
  restoreAllPreviews(mesId);

  const originSnapshot = {
    chatId: String(ctx.getCurrentChatId?.() ?? ctx.chatId ?? ''),
    groupId: ctx.groupId ?? null,
    characterId: ctx.characterId ?? null,
    chatRef: chat,
    mesId,
    messageRef: message,
  };
  const keepCount = countCoreChatMessagesBefore(chat, mesId);
  const keepTrailingTools = hasTrailingToolInvocationsBefore(chat, mesId);
  const scope = {
    snapshot: originSnapshot,
    keepCount,
    keepTrailingTools,
    consumed: false,
  };

  rollingMesId = mesId;
  const state = ensureFloorState(mesId, message);
  state.expanded = true;

  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  mesEl?.setAttribute('data-yte-rolling', 'true');
  decorateMessageElement(mesId);
  if (modalState.open && modalState.mesId === mesId) {
    renderOverviewModal();
  }

  const genStartedIso = new Date().toISOString();
  let stoppedByUser = false;
  const onGenStopped = () => {
    stoppedByUser = true;
  };
  const eventSource = ctx.eventSource;
  const eventTypes = ctx.eventTypes || ctx.event_types;
  eventSource?.on?.(eventTypes?.GENERATION_STOPPED, onGenStopped);

  try {
    if (groupTarget.inGroup && groupTarget.chId !== -1) {
      await ctx.unshallowCharacter?.(groupTarget.chId);
      if (!isSameActiveChatMessage(getCtx(), originSnapshot)) {
        notify(t('roll.chatChangedDiscard'), 'info');
        return;
      }
    }

    const generateOptions = {
      quiet_prompt: '',
      quietToLoud: true,
      force_name2: true,
    };
    if (groupTarget.inGroup && groupTarget.chId !== -1) {
      generateOptions.force_chid = groupTarget.chId;
    }

    // Leave live `chat` untouched: `yantaiEchoesGenerateInterceptor` slices only Generate()'s private `coreChat` copy.
    pendingHistoricalPromptScope = scope;
    let rawResult;
    try {
      rawResult = await ctx.generate('quiet', generateOptions);
    } finally {
      if (pendingHistoricalPromptScope === scope) {
        pendingHistoricalPromptScope = null;
      }
    }

    if (stoppedByUser) {
      notify(t('roll.stopped'), 'info');
      return;
    }

    // Ensure the exact same chat and message are still open before mutating or saving anything
    const liveCtx = getCtx();
    if (!isSameActiveChatMessage(liveCtx, originSnapshot)) {
      notify(t('roll.chatChangedDiscard'), 'info');
      return;
    }

    if (!scope.consumed && mesId < liveCtx.chat.length - 1) {
      notify(t('roll.reloadRequired'), 'warning');
      return;
    }

    let finalText = typeof rawResult === 'string'
      ? rawResult
      : (rawResult instanceof String ? String(rawResult) : '');
    let finalReasoning = '';

    const reasoningMod = await import('../../../reasoning.js').catch(() => null);
    if (typeof reasoningMod?.parseReasoningFromString === 'function') {
      const parsed = reasoningMod.parseReasoningFromString(finalText);
      if (parsed && parsed.reasoning) {
        finalReasoning = parsed.reasoning;
        finalText = parsed.content;
      }
    }

    // Re-check immediately after dynamic import so zero async gap exists before mutating/saving
    const commitCtx = getCtx();
    if (!isSameActiveChatMessage(commitCtx, originSnapshot)) {
      notify(t('roll.chatChangedDiscard'), 'info');
      return;
    }

    finalText = String(finalText ?? '').trim();
    if (!finalText) {
      throw new Error(t('roll.emptyResponseError'));
    }

    if (!Array.isArray(message.swipes) || message.swipes.length === 0) {
      message.swipes = [String(message.mes ?? '')];
    }
    if (!Array.isArray(message.swipe_info)) {
      message.swipe_info = message.swipes.map(() => ({}));
    }
    while (message.swipe_info.length < message.swipes.length) {
      message.swipe_info.push({});
    }

    const genFinishedIso = new Date().toISOString();
    message.swipes.push(finalText);
    message.swipe_info.push({
      send_date: genFinishedIso,
      gen_started: genStartedIso,
      gen_finished: genFinishedIso,
      extra: {
        api: commitCtx.mainApi || '',
        reasoning: finalReasoning || '',
      },
    });

    const newSwipeId = message.swipes.length - 1;
    await persistChatNow();

    if (!isSameActiveChatMessage(getCtx(), originSnapshot)) {
      return;
    }

    if (isLatestFloor && isHiddenFloor) {
      await setCanonicalSwipeOnMessage(mesId, newSwipeId, { keepExpanded: true });
      notify(t('roll.hiddenSuccess', { mesId, num: newSwipeId + 1 }), 'success');
    } else {
      applyInPlacePreview(mesId, newSwipeId, { expandBar: true });
      notify(t('roll.previewSuccess', { mesId, num: newSwipeId + 1 }), 'success');
    }
  } catch (err) {
    if (stoppedByUser || err?.name === 'AbortError') {
      notify(t('roll.stopped'), 'info');
      return;
    }
    console.error('[Echoes] Historical floor reroll failed:', err);
    notify(t('roll.failed', { error: err?.message || String(err) }), 'error');
  } finally {
    eventSource?.removeListener?.(eventTypes?.GENERATION_STOPPED, onGenStopped);
    if (pendingHistoricalPromptScope === scope) {
      pendingHistoricalPromptScope = null;
    }
    rollingMesId = -1;
    const liveCtx = getCtx();
    if (!autoRetryState.isGenerating) {
      liveCtx?.swipe?.show?.();
    }
    if (isSameActiveChatMessage(liveCtx, originSnapshot)) {
      const liveMesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
      liveMesEl?.removeAttribute('data-yte-rolling');
      decorateMessageElement(mesId);
      if (modalState.open && modalState.mesId === mesId) {
        renderOverviewModal();
      }
    }
  }
}

/**
 * Save the current chat (Route A, with all its later floors and canonical swipe intact),
 * then create and open a new branch chat starting from `mesId` with `targetSwipeId` (Route B)!
 * @param {number} mesId
 * @param {number} targetSwipeId
 */
async function saveRouteAAndBranchRouteB(mesId, targetSwipeId) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  const message = chat?.[mesId];
  if (!ctx || !message) return;

  const swipes = getMessageSwipes(message);
  if (targetSwipeId < 0 || targetSwipeId >= swipes.length) return;

  if (!Array.isArray(message.swipes) || message.swipes.length === 0) {
    message.swipes = [...swipes];
    message.swipe_id = Number(message.swipe_id ?? 0) || 0;
  }
  if (!Array.isArray(message.swipe_info)) {
    message.swipe_info = message.swipes.map(() => ({}));
  }
  while (message.swipe_info.length < message.swipes.length) {
    message.swipe_info.push({});
  }

  restoreAllPreviews();
  await persistChatNow();

  try {
    const bookmarksMod = await import('../../../bookmarks.js');
    if (typeof bookmarksMod.createBranch === 'function') {
      const branchFileName = await bookmarksMod.createBranch(mesId, { swipeId: targetSwipeId });
      if (!branchFileName) return;

      await persistChatNow();

      if (ctx.groupId && typeof ctx.openGroupChat === 'function') {
        await ctx.openGroupChat(ctx.groupId, branchFileName);
      } else if (typeof ctx.openCharacterChat === 'function') {
        await ctx.openCharacterChat(branchFileName);
      }
      notify(t('branch.createdFull', { mesId, num: targetSwipeId + 1, name: branchFileName }), 'success');
      return;
    }
    if (typeof bookmarksMod.branchChat === 'function') {
      const branchFileName = await bookmarksMod.branchChat(mesId, { swipeId: targetSwipeId });
      if (branchFileName) {
        notify(t('branch.createdShort', { name: branchFileName }), 'success');
      }
      return;
    }
  } catch (err) {
    console.error('[Echoes] Create branch chat failed:', err);
    notify(t('branch.failed', { error: err?.message || String(err) }), 'error');
  }
}

// ============================================================================
// Overview Modal ("全部列表" 弹窗)
// ============================================================================
const modalState = {
  open: false,
  mesId: -1,
  filter: 'visible', // 'visible' | 'starred' | 'hidden'
  query: '',
  expandedSwipeIds: new Set(),
  editingNoteSwipeId: -1,
  confirmMakeCanonicalSwipeId: -1,
  confirmDeleteSwipeId: -1,
  confirmPurgeFloorHidden: false,
  confirmPurgeFloorUnselected: false,
};

const settingsModalState = {
  confirmPurgeChatHidden: false,
  confirmPurgeChatUnselected: false,
};

function closeOverviewModal() {
  modalState.open = false;
  modalState.editingNoteSwipeId = -1;
  modalState.confirmMakeCanonicalSwipeId = -1;
  modalState.confirmDeleteSwipeId = -1;
  modalState.confirmPurgeFloorHidden = false;
  modalState.confirmPurgeFloorUnselected = false;
  const modal = document.getElementById(MODAL_ID);
  if (modal) {
    try {
      if (typeof modal.close === 'function' && modal.open) {
        modal.close();
      }
    } catch (_) {
      // ignore
    }
    modal.remove();
  }
}

function openOverviewModal(mesId, { initialFilter = 'visible' } = {}) {
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  if (!message) return;

  modalState.open = true;
  modalState.mesId = mesId;
  modalState.filter = ['visible', 'starred', 'hidden'].includes(initialFilter) ? initialFilter : 'visible';
  modalState.query = '';
  modalState.expandedSwipeIds = new Set();
  modalState.editingNoteSwipeId = -1;
  modalState.confirmMakeCanonicalSwipeId = -1;
  modalState.confirmDeleteSwipeId = -1;
  modalState.confirmPurgeFloorHidden = false;
  modalState.confirmPurgeFloorUnselected = false;

  renderOverviewModal({ rebuildShell: true });
}

function renderOverviewModal({ rebuildShell = false } = {}) {
  if (!modalState.open) return;
  const ctx = getCtx();
  const mesId = modalState.mesId;
  const message = ctx?.chat?.[mesId];
  if (!message) {
    closeOverviewModal();
    return;
  }

  const summary = summarizeMessageEchoes(message);
  const isLatestMessage = mesId === (ctx.chat.length - 1);
  const previewState = previewMap.get(mesId);
  const activeSwipeId = (!isLatestMessage && previewState) ? previewState.previewSwipeId : summary.canonicalSwipeId;
  const isRollingThisFloor = rollingMesId === mesId;

  let modal = document.getElementById(MODAL_ID);
  let needShell = rebuildShell || !modal;
  if (!modal) {
    modal = document.createElement('dialog');
    modal.id = MODAL_ID;
    modal.className = 'yte-modal-dialog';
    modal.addEventListener('click', onModalClick);
    modal.addEventListener('input', onModalInput);
    modal.addEventListener('keydown', onModalKeyDown);
    modal.addEventListener('close', () => {
      modalState.open = false;
      modalState.editingNoteSwipeId = -1;
      modalState.confirmMakeCanonicalSwipeId = -1;
      modalState.confirmDeleteSwipeId = -1;
      modalState.confirmPurgeFloorHidden = false;
      modalState.confirmPurgeFloorUnselected = false;
      modal.remove();
    });
    document.body.appendChild(modal);
    needShell = true;
  }
  if (!modal.open) {
    try {
      modal.showModal?.();
    } catch (_) {
      modal.setAttribute('open', '');
    }
  }

  if (needShell || !modal.querySelector('.yte-modal-list')) {
    modal.innerHTML = `
      <section class="yte-modal" aria-label="${esc(t('overview.ariaLabel'))}">
        <header class="yte-modal-head">
          <h3 class="yte-modal-title"></h3>
          <div class="yte-modal-head-actions">
            <button type="button" class="yte-btn" data-modal-action="open-favorites" title="${esc(t('overview.favTitle'))}">
              <i class="fa-solid fa-star"></i> ${esc(t('common.favorites'))}
            </button>
            <button type="button" class="yte-btn" data-modal-action="open-settings" title="${esc(t('overview.settingsTitle'))}">
              <i class="fa-solid fa-gear"></i> ${esc(t('common.settings'))}
            </button>
            <button type="button" class="yte-btn yte-btn-primary yte-modal-reroll-btn" data-modal-action="reroll-floor"></button>
            <button type="button" class="yte-modal-close" data-modal-action="close" title="${esc(t('common.close'))}"><i class="fa-solid fa-xmark"></i></button>
          </div>
        </header>
        <div class="yte-modal-toolbar">
          <div class="yte-filter-tabs" role="tablist"></div>
          <input type="search" class="yte-search-input" value="${esc(modalState.query)}" placeholder="${esc(t('overview.searchPlaceholder'))}">
        </div>
        <div class="yte-modal-subbar" hidden></div>
        <div class="yte-modal-list"></div>
      </section>
    `;
  }

  const titleEl = modal.querySelector('.yte-modal-title');
  if (titleEl) {
    titleEl.innerHTML = `<i class="fa-solid fa-layer-group"></i> ${esc(t('overview.title', { mesId, total: summary.total }))}`;
  }

  const rerollBtn = modal.querySelector('.yte-modal-reroll-btn');
  if (rerollBtn) {
    rerollBtn.disabled = isRollingThisFloor;
    rerollBtn.innerHTML = `<i class="fa-solid ${isRollingThisFloor ? 'fa-spinner fa-spin' : 'fa-dice'}"></i> ${esc(isRollingThisFloor ? t('common.rolling') : t('common.reroll'))}`;
  }

  const q = modalState.query.trim().toLowerCase();
  const filteredItems = summary.items.filter(item => {
    if (modalState.filter === 'visible' && item.meta.hidden) return false;
    if (modalState.filter === 'starred' && !item.meta.starred && !item.meta.note) return false;
    if (modalState.filter === 'hidden' && !item.meta.hidden) return false;
    if (q) {
      const hay = `${item.number} #${item.number} ${item.meta.note} ${item.text}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const starredOrNotedCount = summary.items.filter(i => i.meta.starred || i.meta.note).length;

  const tabsEl = modal.querySelector('.yte-filter-tabs');
  if (tabsEl) {
    tabsEl.innerHTML = `
      <button type="button" class="yte-filter-tab ${modalState.filter === 'visible' ? 'is-active' : ''}" data-modal-action="filter" data-filter="visible">
        ${esc(t('overview.tabVisible', { count: summary.visibleCount }))}
      </button>
      <button type="button" class="yte-filter-tab ${modalState.filter === 'starred' ? 'is-active' : ''}" data-modal-action="filter" data-filter="starred">
        ${esc(t('overview.tabStarred', { count: starredOrNotedCount }))}
      </button>
      <button type="button" class="yte-filter-tab ${modalState.filter === 'hidden' ? 'is-active' : ''}" data-modal-action="filter" data-filter="hidden">
        ${esc(t('overview.tabHidden', { count: summary.hiddenCount }))}
      </button>
    `;
  }

  const subbarEl = modal.querySelector('.yte-modal-subbar');
  if (subbarEl) {
    if (modalState.filter === 'hidden' && summary.hiddenCount > 0) {
      modalState.confirmPurgeFloorUnselected = false;
      const purgePlan = getMessagePurgeableHiddenSwipes(message);
      const canPurgeCount = purgePlan.purgeableIndices.length;
      const skippedCount = purgePlan.skippedCanonicalCount + purgePlan.skippedStarredCount;
      subbarEl.hidden = false;
      if (modalState.confirmPurgeFloorHidden && canPurgeCount > 0) {
        const skippedTip = skippedCount > 0
          ? t('overview.subbarSkippedTip', { count: skippedCount })
          : '';
        subbarEl.innerHTML = `
          <div class="yte-confirm-strip is-danger yte-subbar-confirm">
            <span>${t('overview.subbarConfirm', { count: canPurgeCount, size: formatByteSize(purgePlan.reclaimBytes), skippedTip: esc(skippedTip) })}</span>
            <div class="yte-confirm-btns">
              <button type="button" class="yte-btn yte-btn-danger" data-modal-action="confirm-purge-floor-hidden">${esc(t('overview.confirmDeleteBtn'))}</button>
              <button type="button" class="yte-btn" data-modal-action="cancel-purge-floor-hidden">${esc(t('common.cancel'))}</button>
            </div>
          </div>
        `;
      } else {
        modalState.confirmPurgeFloorHidden = false;
        const sizeBadge = formatByteSize(purgePlan.reclaimBytes);
        subbarEl.innerHTML = `
          <span class="yte-modal-subbar-tip">${esc(t('overview.subbarTip'))}</span>
          <div class="yte-modal-subbar-actions">
            <button type="button" class="yte-btn" data-modal-action="unhide-all">
              <i class="fa-regular fa-eye"></i> ${esc(t('overview.unhideAllBtn', { count: summary.hiddenCount }))}
            </button>
            ${canPurgeCount > 0 ? `
              <button type="button" class="yte-btn yte-btn-danger-ghost" data-modal-action="ask-purge-floor-hidden" title="${esc(t('overview.purgeTitle', { count: canPurgeCount, size: sizeBadge }))}">
                <i class="fa-regular fa-trash-can"></i> ${esc(t('overview.purgeBtn', { count: canPurgeCount, size: sizeBadge }))}
              </button>
            ` : ''}
          </div>
        `;
      }
    } else if (modalState.filter === 'visible') {
      modalState.confirmPurgeFloorHidden = false;
      const unselectedPlan = getMessagePurgeableUnselectedSwipes(message);
      const canPurgeCount = unselectedPlan.purgeableIndices.length;
      if (canPurgeCount > 0) {
        subbarEl.hidden = false;
        const sizeBadge = formatByteSize(unselectedPlan.reclaimBytes);
        if (modalState.confirmPurgeFloorUnselected) {
          const skippedTip = unselectedPlan.skippedStarredCount > 0
            ? t('overview.unselectedSkippedTip', { count: unselectedPlan.skippedStarredCount })
            : '';
          subbarEl.innerHTML = `
            <div class="yte-confirm-strip is-danger yte-subbar-confirm">
              <span>${t('overview.unselectedConfirm', { count: canPurgeCount, size: sizeBadge, skippedTip: esc(skippedTip) })}</span>
              <div class="yte-confirm-btns">
                <button type="button" class="yte-btn yte-btn-danger" data-modal-action="confirm-purge-floor-unselected">${esc(t('overview.confirmDeleteBtn'))}</button>
                <button type="button" class="yte-btn" data-modal-action="cancel-purge-floor-unselected">${esc(t('common.cancel'))}</button>
              </div>
            </div>
          `;
        } else {
          subbarEl.innerHTML = `
            <span class="yte-modal-subbar-tip">${esc(t('overview.unselectedTip', { count: canPurgeCount, size: sizeBadge }))}</span>
            <div class="yte-modal-subbar-actions">
              <button type="button" class="yte-btn yte-btn-danger-ghost" data-modal-action="ask-purge-floor-unselected" title="${esc(t('overview.unselectedTitle', { count: canPurgeCount, size: sizeBadge }))}">
                <i class="fa-regular fa-trash-can"></i> ${esc(t('overview.unselectedBtn', { count: canPurgeCount, size: sizeBadge }))}
              </button>
            </div>
          `;
        }
      } else {
        modalState.confirmPurgeFloorUnselected = false;
        subbarEl.hidden = true;
        subbarEl.innerHTML = '';
      }
    } else {
      modalState.confirmPurgeFloorHidden = false;
      modalState.confirmPurgeFloorUnselected = false;
      subbarEl.hidden = true;
      subbarEl.innerHTML = '';
    }
  }

  const cardsHtml = filteredItems.length
    ? filteredItems.map(item => {
      const { preview, charCount } = getLocalizedPreview(item.text);
      const isExpanded = modalState.expandedSwipeIds.has(item.index);
      const isEditingNote = modalState.editingNoteSwipeId === item.index;
      const isConfirmingCanonical = modalState.confirmMakeCanonicalSwipeId === item.index;
      const isConfirmingDelete = modalState.filter === 'hidden' && modalState.confirmDeleteSwipeId === item.index;
      const canPermanentDeleteSingle = modalState.filter === 'hidden'
        && item.meta.hidden
        && summary.total > 1
        && !item.isCanonical;

      const badges = [
        `<span class="yte-card-num">#${item.number}</span>`,
        item.isCanonical ? `<span class="yte-badge yte-badge-canonical">${esc(t('overview.badgeCanonical'))}</span>` : '',
        (!item.isCanonical && item.index === activeSwipeId) ? `<span class="yte-badge yte-badge-preview">${esc(t('overview.badgePreview'))}</span>` : '',
        item.meta.starred ? `<span class="yte-badge yte-badge-star"><i class="fa-solid fa-star"></i></span>` : '',
        item.meta.hidden ? `<span class="yte-badge yte-badge-hidden">${esc(t('overview.badgeHidden'))}</span>` : '',
        `<span class="yte-card-chars">${esc(t('common.charCount', { count: charCount }))}</span>`,
      ].filter(Boolean).join('');

      const noteBanner = item.meta.note && !isEditingNote
        ? `<div class="yte-card-note" data-modal-action="start-edit-note" data-swipeid="${item.index}" title="${esc(t('dock.noteEditTitle'))}"><i class="fa-solid fa-tag"></i> <span>${esc(item.meta.note)}</span></div>`
        : '';

      const noteInputRow = isEditingNote
        ? `<div class="yte-note-inline yte-card-note-editor">
             <input type="text" class="yte-modal-note-input" data-swipeid="${item.index}" value="${esc(item.meta.note)}" placeholder="${esc(t('dock.notePlaceholder', { num: item.number }))}" maxlength="80">
             <button type="button" class="yte-btn yte-btn-primary" data-modal-action="save-note" data-swipeid="${item.index}">${esc(t('common.save'))}</button>
             <button type="button" class="yte-btn" data-modal-action="cancel-note">${esc(t('common.cancel'))}</button>
           </div>`
        : '';

      const bodyHtml = isExpanded
        ? `<div class="yte-card-full mes_text">${formatSwipeTextToHtml(mesId, message, item.text, false)}</div>`
        : `<p class="yte-card-excerpt">${esc(preview)}</p>`;

      const confirmRow = isConfirmingCanonical
        ? `<div class="yte-confirm-strip">
             <span>${t('overview.confirmCanonical', { num: item.number, canonical: summary.canonicalSwipeId + 1 })}</span>
             <div class="yte-confirm-btns">
               <button type="button" class="yte-btn yte-btn-primary" data-modal-action="confirm-make-canonical" data-swipeid="${item.index}">${esc(t('common.confirm'))}</button>
               <button type="button" class="yte-btn" data-modal-action="cancel-make-canonical">${esc(t('common.cancel'))}</button>
             </div>
           </div>`
        : (isConfirmingDelete && canPermanentDeleteSingle
          ? `<div class="yte-confirm-strip is-danger">
               <span>${t('overview.confirmDeleteSingle', { num: item.number, size: formatByteSize(estimateSwipeBytes(message, item.index)), protectedNote: item.meta.starred || item.meta.note ? esc(t('overview.confirmDeleteSingleProtected')) : '' })}</span>
               <div class="yte-confirm-btns">
                 <button type="button" class="yte-btn yte-btn-danger" data-modal-action="confirm-delete-swipe" data-swipeid="${item.index}">${esc(t('overview.confirmDeleteBtn'))}</button>
                 <button type="button" class="yte-btn" data-modal-action="cancel-delete-swipe">${esc(t('common.cancel'))}</button>
               </div>
             </div>`
          : '');

      return `
        <article class="yte-card ${item.isCanonical ? 'is-canonical' : ''} ${item.meta.hidden ? 'is-hidden' : ''}" data-swipeid="${item.index}">
          <header class="yte-card-head">
            <div class="yte-card-badges">${badges}</div>
            <div class="yte-card-tools">
              <button type="button" class="yte-btn ${item.meta.starred ? 'is-starred' : ''}" data-modal-action="toggle-star" data-swipeid="${item.index}" title="${esc(item.meta.starred ? t('dock.unstarTitle') : t('dock.starTitle'))}">
                <i class="fa-${item.meta.starred ? 'solid' : 'regular'} fa-star"></i>
              </button>
              <button type="button" class="yte-btn" data-modal-action="start-edit-note" data-swipeid="${item.index}" title="${esc(t('common.note'))}">
                <i class="fa-regular fa-pen-to-square"></i> ${esc(t('common.note'))}
              </button>
              <button type="button" class="yte-btn" data-modal-action="toggle-hide" data-swipeid="${item.index}" title="${esc(item.meta.hidden ? t('overview.restoreTitle') : t('overview.hideTitle'))}">
                <i class="fa-regular ${item.meta.hidden ? 'fa-eye' : 'fa-eye-slash'}"></i> ${esc(item.meta.hidden ? t('common.restore') : t('common.hide'))}
              </button>
              <button type="button" class="yte-btn" data-modal-action="copy-text" data-swipeid="${item.index}" title="${esc(t('overview.copyTitle'))}">
                <i class="fa-regular fa-copy"></i> ${esc(t('common.copy'))}
              </button>
            </div>
          </header>
          ${noteBanner}
          ${noteInputRow}
          <div class="yte-card-body">${bodyHtml}</div>
          ${confirmRow}
          <footer class="yte-card-foot">
            <button type="button" class="yte-btn" data-modal-action="toggle-expand" data-swipeid="${item.index}">
              <i class="fa-solid fa-chevron-${isExpanded ? 'up' : 'down'}"></i> ${esc(isExpanded ? t('common.collapse') : t('common.expand'))}
            </button>
            <button type="button" class="yte-btn yte-btn-primary" data-modal-action="preview-in-floor" data-swipeid="${item.index}">
              <i class="fa-regular fa-eye"></i> ${esc(item.meta.hidden ? t('overview.restoreAndViewBtn') : t('overview.viewBtn'))}
            </button>
            ${!isLatestMessage ? `
              <button type="button" class="yte-btn" data-modal-action="branch-from-echo" data-swipeid="${item.index}" title="${esc(t('overview.branchTitle', { num: item.number }))}">
                <i class="fa-solid fa-code-branch"></i> ${esc(t('dock.branchBtn'))}
              </button>
            ` : ''}
            ${!isLatestMessage && !item.isCanonical ? `
              <button type="button" class="yte-btn" data-modal-action="ask-make-canonical" data-swipeid="${item.index}" title="${esc(t('overview.makeCanonicalTitle', { num: item.number }))}">
                <i class="fa-solid fa-thumbtack"></i> ${esc(t('overview.makeCanonicalBtn'))}
              </button>
            ` : ''}
            ${canPermanentDeleteSingle ? `
              <button type="button" class="yte-btn yte-btn-danger-ghost" data-modal-action="ask-delete-swipe" data-swipeid="${item.index}" title="${esc(t('overview.deleteTitle', { num: item.number }))}">
                <i class="fa-regular fa-trash-can"></i> ${esc(t('overview.deleteBtn'))}
              </button>
            ` : ''}
          </footer>
        </article>
      `;
    }).join('')
    : `<div class="yte-empty">
         <i class="fa-regular fa-folder-open"></i>
         <p>${esc(modalState.filter === 'hidden' ? t('overview.emptyHidden') : modalState.filter === 'starred' ? t('overview.emptyStarred') : t('overview.emptyDefault'))}</p>
       </div>`;

  const listEl = modal.querySelector('.yte-modal-list');
  if (listEl) {
    listEl.innerHTML = cardsHtml;
  }
}

/**
 * Switch the canonical swipe on a message (only when explicitly requested by user).
 * @param {number} mesId
 * @param {number} targetSwipeId
 * @param {{ keepExpanded?: boolean }} [options]
 */
async function setCanonicalSwipeOnMessage(mesId, targetSwipeId, { keepExpanded = false } = {}) {
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  if (!message) return;
  const swipes = getMessageSwipes(message);
  if (targetSwipeId < 0 || targetSwipeId >= swipes.length) return;

  const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  mesEl?.removeAttribute('data-yte-previewing');
  mesEl?.removeAttribute('data-yte-preview-swipe');
  if (!keepExpanded) {
    previewMap.delete(mesId);
  }

  message.swipe_id = targetSwipeId;
  message.mes = swipes[targetSwipeId];
  const info = message.swipe_info?.[targetSwipeId];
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

  if (typeof ctx.updateMessageBlock === 'function') {
    ctx.updateMessageBlock(mesId, message, { rerenderMessage: true });
  } else {
    const textEl = mesEl?.querySelector('.mes_text');
    if (textEl) {
      textEl.innerHTML = formatSwipeTextToHtml(mesId, message, message.mes, false);
    }
  }

  if (keepExpanded) {
    const st = ensureFloorState(mesId, message);
    st.expanded = true;
    st.previewSwipeId = targetSwipeId;
    st.editingNote = false;
    st.originalHtml = null;
    st.originalReasoningHtml = null;
  }

  await persistChatNow();
  decorateMessageElement(mesId);
  notifyMessageDomUpdated(mesId);
}

function onModalInput(event) {
  const search = event.target.closest('.yte-search-input');
  if (!search) return;
  modalState.query = search.value || '';
  renderOverviewModal({ rebuildShell: false });
}

function onModalKeyDown(event) {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeOverviewModal();
    return;
  }
  const noteInput = event.target.closest('.yte-modal-note-input');
  if (noteInput && event.key === 'Enter') {
    event.preventDefault();
    const swipeId = Number(noteInput.dataset.swipeid);
    const ctx = getCtx();
    const message = ctx?.chat?.[modalState.mesId];
    if (message && Number.isInteger(swipeId)) {
      setSwipeMeta(message, swipeId, { note: noteInput.value });
      persistChatQuietly();
      modalState.editingNoteSwipeId = -1;
      decorateMessageElement(modalState.mesId);
      renderOverviewModal();
    }
  }
}

async function onModalClick(event) {
  if (event.target.id === MODAL_ID) {
    closeOverviewModal();
    return;
  }
  const btn = event.target.closest('[data-modal-action]');
  if (!btn) return;
  event.preventDefault();
  event.stopPropagation();

  const action = btn.dataset.modalAction;
  const swipeId = Number(btn.dataset.swipeid);
  const mesId = modalState.mesId;
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  if (!message) return;

  if (action === 'close') {
    closeOverviewModal();
    return;
  }
  if (action === 'open-settings') {
    closeOverviewModal();
    openSettingsModal();
    return;
  }
  if (action === 'open-favorites') {
    closeOverviewModal();
    openFavoritesOverviewModal();
    return;
  }
  if (action === 'unhide-all') {
    const swipes = getMessageSwipes(message);
    let restored = 0;
    for (let i = 0; i < swipes.length; i++) {
      if (getSwipeMeta(message, i).hidden) {
        setSwipeMeta(message, i, { hidden: false });
        restored++;
      }
    }
    if (restored > 0) {
      persistChatQuietly();
      modalState.filter = 'visible';
      decorateMessageElement(mesId);
      renderOverviewModal();
      notify(t('toast.unhideAllDone', { count: restored }), 'success');
    }
    return;
  }
  if (action === 'filter') {
    modalState.filter = btn.dataset.filter || 'visible';
    modalState.confirmDeleteSwipeId = -1;
    modalState.confirmPurgeFloorHidden = false;
    modalState.confirmPurgeFloorUnselected = false;
    renderOverviewModal();
    return;
  }
  if (action === 'ask-delete-swipe') {
    modalState.confirmMakeCanonicalSwipeId = -1;
    modalState.confirmPurgeFloorHidden = false;
    modalState.confirmPurgeFloorUnselected = false;
    modalState.confirmDeleteSwipeId = swipeId;
    renderOverviewModal();
    return;
  }
  if (action === 'cancel-delete-swipe') {
    modalState.confirmDeleteSwipeId = -1;
    renderOverviewModal();
    return;
  }
  if (action === 'confirm-delete-swipe') {
    if (rollingMesId !== -1 || autoRetryState.isGenerating) {
      notify(t('toast.generatingCannotDelete'), 'warning');
      return;
    }
    modalState.confirmDeleteSwipeId = -1;
    const res = permanentlyDeleteSwipes(message, [swipeId], { allowCanonical: false });
    if (!res.ok) {
      notify(
        res.reason === 'canonical_protected'
          ? t('toast.canonicalProtected')
          : t('toast.cannotDeleteLast'),
        'warning',
      );
      renderOverviewModal();
      return;
    }
    if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
      ctx.chatMetadata.tainted = true;
    }
    restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    modalState.expandedSwipeIds.clear();
    await persistChatNow();
    decorateMessageElement(mesId);
    renderOverviewModal();
    if (favoritesModalState.open) renderFavoritesOverviewModal({ rebuildShell: false });
    notify(t('toast.deleteSingleDone', { num: swipeId + 1, size: formatByteSize(res.reclaimBytes) }), 'success');
    return;
  }
  if (action === 'ask-purge-floor-hidden') {
    modalState.confirmDeleteSwipeId = -1;
    modalState.confirmMakeCanonicalSwipeId = -1;
    modalState.confirmPurgeFloorUnselected = false;
    modalState.confirmPurgeFloorHidden = true;
    renderOverviewModal();
    return;
  }
  if (action === 'cancel-purge-floor-hidden') {
    modalState.confirmPurgeFloorHidden = false;
    renderOverviewModal();
    return;
  }
  if (action === 'confirm-purge-floor-hidden') {
    if (rollingMesId !== -1 || autoRetryState.isGenerating) {
      notify(t('toast.generatingCannotPurge'), 'warning');
      return;
    }
    modalState.confirmPurgeFloorHidden = false;
    const plan = getMessagePurgeableHiddenSwipes(message);
    if (!plan.purgeableIndices.length) {
      renderOverviewModal();
      notify(t('toast.nothingToPurge'), 'info');
      return;
    }
    const res = permanentlyDeleteSwipes(message, plan.purgeableIndices, { allowCanonical: false });
    if (!res.ok || res.deletedCount === 0) {
      renderOverviewModal();
      notify(t('toast.purgeFailed'), 'warning');
      return;
    }
    if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
      ctx.chatMetadata.tainted = true;
    }
    restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    modalState.expandedSwipeIds.clear();
    await persistChatNow();
    decorateMessageElement(mesId);
    renderOverviewModal();
    if (favoritesModalState.open) renderFavoritesOverviewModal({ rebuildShell: false });
    notify(t('toast.purgeFloorDone', { count: res.deletedCount, size: formatByteSize(res.reclaimBytes) }), 'success');
    return;
  }
  if (action === 'ask-purge-floor-unselected') {
    modalState.confirmDeleteSwipeId = -1;
    modalState.confirmMakeCanonicalSwipeId = -1;
    modalState.confirmPurgeFloorHidden = false;
    modalState.confirmPurgeFloorUnselected = true;
    renderOverviewModal();
    return;
  }
  if (action === 'cancel-purge-floor-unselected') {
    modalState.confirmPurgeFloorUnselected = false;
    renderOverviewModal();
    return;
  }
  if (action === 'confirm-purge-floor-unselected') {
    if (rollingMesId !== -1 || autoRetryState.isGenerating) {
      notify(t('toast.generatingCannotPurge'), 'warning');
      return;
    }
    modalState.confirmPurgeFloorUnselected = false;
    const plan = getMessagePurgeableUnselectedSwipes(message);
    if (!plan.purgeableIndices.length) {
      renderOverviewModal();
      notify(t('toast.nothingToPurgeUnselected'), 'info');
      return;
    }
    const res = permanentlyDeleteSwipes(message, plan.purgeableIndices, { allowCanonical: false });
    if (!res.ok || res.deletedCount === 0) {
      renderOverviewModal();
      notify(t('toast.purgeFailed'), 'warning');
      return;
    }
    if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') {
      ctx.chatMetadata.tainted = true;
    }
    restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    modalState.expandedSwipeIds.clear();
    await persistChatNow();
    decorateMessageElement(mesId);
    renderOverviewModal();
    if (favoritesModalState.open) renderFavoritesOverviewModal({ rebuildShell: false });
    notify(t('toast.purgeFloorUnselectedDone', { count: res.deletedCount, size: formatByteSize(res.reclaimBytes) }), 'success');
    return;
  }
  if (action === 'reroll-floor') {
    await rollHistoricalMessage(mesId);
    return;
  }
  if (action === 'restore-canonical') {
    restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    decorateMessageElement(mesId);
    renderOverviewModal();
    return;
  }
  if (action === 'toggle-expand') {
    if (modalState.expandedSwipeIds.has(swipeId)) {
      modalState.expandedSwipeIds.delete(swipeId);
    } else {
      modalState.expandedSwipeIds.add(swipeId);
    }
    renderOverviewModal();
    return;
  }
  if (action === 'toggle-star') {
    const current = getSwipeMeta(message, swipeId);
    setSwipeMeta(message, swipeId, { starred: !current.starred });
    persistChatQuietly();
    decorateMessageElement(mesId);
    renderOverviewModal();
    return;
  }
  if (action === 'start-edit-note') {
    modalState.editingNoteSwipeId = modalState.editingNoteSwipeId === swipeId ? -1 : swipeId;
    renderOverviewModal();
    const input = document.querySelector(`#${MODAL_ID} .yte-modal-note-input[data-swipeid="${swipeId}"]`);
    if (input) {
      input.focus();
      input.select();
    }
    return;
  }
  if (action === 'save-note') {
    const input = document.querySelector(`#${MODAL_ID} .yte-modal-note-input[data-swipeid="${swipeId}"]`);
    setSwipeMeta(message, swipeId, { note: input ? input.value : '' });
    persistChatQuietly();
    modalState.editingNoteSwipeId = -1;
    decorateMessageElement(mesId);
    renderOverviewModal();
    return;
  }
  if (action === 'cancel-note') {
    modalState.editingNoteSwipeId = -1;
    renderOverviewModal();
    return;
  }
  if (action === 'toggle-hide') {
    const current = getSwipeMeta(message, swipeId);
    const nextHidden = !current.hidden;
    setSwipeMeta(message, swipeId, { hidden: nextHidden });
    persistChatQuietly();
    decorateMessageElement(mesId);
    renderOverviewModal();
    notify(nextHidden ? t('toast.hideDone', { num: swipeId + 1 }) : t('toast.restoreDone', { num: swipeId + 1 }));
    return;
  }
  if (action === 'soft-hide-active') {
    const current = getSwipeMeta(message, swipeId);
    const isLatestMessage = mesId === (ctx.chat.length - 1);
    if (current.hidden) {
      setSwipeMeta(message, swipeId, { hidden: false });
      persistChatQuietly();
      decorateMessageElement(mesId);
      renderOverviewModal();
      notify(t('toast.restoreDone', { num: swipeId + 1 }));
      return;
    }
    setSwipeMeta(message, swipeId, { hidden: true });
    persistChatQuietly();
    const updatedSummary = summarizeMessageEchoes(message);
    if (updatedSummary.visibleCount > 0) {
      const nextVisible = findAdjacentVisibleSwipeId(message, swipeId, -1, { wrap: true });
      if (isLatestMessage) {
        await setCanonicalSwipeOnMessage(mesId, nextVisible, { keepExpanded: true });
      } else {
        applyInPlacePreview(mesId, nextVisible, { expandBar: true });
      }
      renderOverviewModal();
      notify(t('toast.hideAndSwitchDone', { num: swipeId + 1, next: nextVisible + 1 }));
    } else {
      decorateMessageElement(mesId);
      renderOverviewModal();
      notify(t('toast.hideShortDone', { num: swipeId + 1 }));
    }
    return;
  }
  if (action === 'copy-text') {
    const swipes = getMessageSwipes(message);
    const ok = await copyTextWithFallback(swipes[swipeId] ?? '');
    notify(ok ? t('toast.copyDone', { num: swipeId + 1 }) : t('toast.copyFailed'), ok ? 'success' : 'warning');
    return;
  }
  if (action === 'preview-in-floor') {
    const isLatestMessage = mesId === (ctx.chat.length - 1);
    const wasHidden = getSwipeMeta(message, swipeId).hidden;
    if (wasHidden) {
      setSwipeMeta(message, swipeId, { hidden: false });
      persistChatQuietly();
    }
    closeOverviewModal();
    if (isLatestMessage) {
      await setCanonicalSwipeOnMessage(mesId, swipeId, { keepExpanded: true });
    } else {
      applyInPlacePreview(mesId, swipeId, { expandBar: true });
    }
    if (wasHidden) {
      notify(t('toast.restoreAndViewDone', { num: swipeId + 1 }), 'success');
    }
    const mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
    mesEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }
  if (action === 'branch-from-echo') {
    closeOverviewModal();
    await saveRouteAAndBranchRouteB(mesId, swipeId);
    return;
  }
  if (action === 'ask-make-canonical') {
    modalState.confirmMakeCanonicalSwipeId = swipeId;
    renderOverviewModal();
    return;
  }
  if (action === 'cancel-make-canonical') {
    modalState.confirmMakeCanonicalSwipeId = -1;
    renderOverviewModal();
    return;
  }
  if (action === 'confirm-make-canonical') {
    modalState.confirmMakeCanonicalSwipeId = -1;
    await setCanonicalSwipeOnMessage(mesId, swipeId, { keepExpanded: true });
    renderOverviewModal();
    notify(t('toast.makeCanonicalDone', { num: swipeId + 1, mesId }), 'success');
  }
}

// ============================================================================
// Chat-Wide Favorites Overview Modal ("收藏总览" 一键查看与跳楼)
// ============================================================================
const favoritesModalState = {
  open: false,
  filter: 'all', // 'all' | 'starred' | 'noted' | 'hidden-floor'
  query: '',
  expandedKeys: new Set(),
  expandedFloors: new Set(),
  collapsedFloors: new Set(),
  floorCollapseDefault: null, // 'collapsed' | 'expanded' | null
  editingNoteKey: '',
  editingFloorNoteMesId: -1,
  highlightKey: '',
};

function saveFavoritesDisplayPref(patch) {
  const ctx = getCtx();
  const root = ctx?.extensionSettings;
  const next = normalizeSettings({ ...getSettings(), ...patch });
  if (root) {
    root[EXTENSION_KEY] = { ...next };
  }
  saveSettings();
  return next;
}

function isFavoritesFloorExpanded(mesId, { hasSearch = false } = {}) {
  if (hasSearch) return true;
  if (favoritesModalState.floorCollapseDefault === 'collapsed') {
    return favoritesModalState.expandedFloors.has(mesId);
  }
  return !favoritesModalState.collapsedFloors.has(mesId);
}

function filterFavoriteItemsByState(items) {
  const q = favoritesModalState.query.trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter(item => {
    if (favoritesModalState.filter === 'starred' && !item.starred) return false;
    if (favoritesModalState.filter === 'noted' && !item.note) return false;
    if (favoritesModalState.filter === 'hidden-floor' && !item.isHiddenFloor) return false;
    if (q) {
      const hay = `${item.mesId} #${item.mesId} ${item.number} #${item.number} ${item.charName} ${item.floorNote || ''} ${item.note} ${item.text}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function setFavoritesFloorExpanded(mesId, expanded) {
  if (favoritesModalState.floorCollapseDefault === 'collapsed') {
    if (expanded) favoritesModalState.expandedFloors.add(mesId);
    else favoritesModalState.expandedFloors.delete(mesId);
  } else if (expanded) {
    favoritesModalState.collapsedFloors.delete(mesId);
  } else {
    favoritesModalState.collapsedFloors.add(mesId);
  }
}

async function copyTextWithFallback(text) {
  const str = String(text ?? '');
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch (_) {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    const host = document.querySelector('dialog[open]') || document.body;
    host.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand?.('copy');
    ta.remove();
    return Boolean(ok);
  } catch (_) {
    return false;
  }
}

async function ensureFloorInDom(mesId) {
  let mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
  if (mesEl) return mesEl;

  // 若目标楼层在更早期未被酒馆渲染进 DOM，尝试自动触发「显示更多消息」加载
  for (let tries = 0; tries < 8; tries++) {
    const loadMoreBtn = document.getElementById('show_more_messages');
    if (!loadMoreBtn || loadMoreBtn.hidden) break;
    const style = globalThis.getComputedStyle?.(loadMoreBtn);
    if (style && (style.display === 'none' || style.visibility === 'hidden')) break;
    loadMoreBtn.click();
    await new Promise(resolve => setTimeout(resolve, 140));
    mesEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`);
    if (mesEl) return mesEl;
  }
  return document.querySelector(`#chat .mes[mesid="${mesId}"]`);
}

function flashJumpedFloor(mesEl) {
  if (!mesEl) return;
  mesEl.classList.remove('yte-jump-flash');
  // 强制重排以重新触发脉冲动画
  void mesEl.offsetWidth;
  mesEl.classList.add('yte-jump-flash');
  setTimeout(() => mesEl.classList.remove('yte-jump-flash'), 1700);
}

async function jumpToFloorAndSwipe(mesId, swipeId) {
  const ctx = getCtx();
  const chat = ctx?.chat;
  const message = chat?.[mesId];
  if (!ctx || !Array.isArray(chat) || !message) {
    notify(t('toast.floorNotFound'), 'warning');
    return;
  }

  const mesEl = await ensureFloorInDom(mesId);
  if (!mesEl) {
    notify(t('toast.floorNotLoaded', { mesId }), 'warning');
    return;
  }

  const isLatestMessage = mesId === chat.length - 1;
  const wasHiddenSwipe = getSwipeMeta(message, swipeId).hidden;
  if (wasHiddenSwipe) {
    setSwipeMeta(message, swipeId, { hidden: false });
    persistChatQuietly();
  }

  if (isLatestMessage) {
    await setCanonicalSwipeOnMessage(mesId, swipeId, { keepExpanded: true });
  } else {
    applyInPlacePreview(mesId, swipeId, { expandBar: true });
  }

  const scrollOnce = (behavior) => {
    const liveEl = document.querySelector(`#chat .mes[mesid="${mesId}"]`) || mesEl;
    liveEl?.scrollIntoView?.({ behavior, block: 'center' });
    return liveEl;
  };

  const firstEl = scrollOnce('smooth');
  flashJumpedFloor(firstEl);
  // 若目标楼层或周边楼层刚从流式休眠/内容延迟渲染中唤醒，短延迟再微校准一次位置
  setTimeout(() => {
    const liveEl = scrollOnce('auto');
    flashJumpedFloor(liveEl);
  }, 180);

  if (wasHiddenSwipe) {
    notify(t('toast.jumpAndRestored', { mesId, num: swipeId + 1 }), 'success');
  }
}

function closeFavoritesOverviewModal() {
  favoritesModalState.open = false;
  const modal = document.getElementById(FAVORITES_MODAL_ID);
  if (modal) {
    try {
      if (typeof modal.close === 'function' && modal.open) {
        modal.close();
      }
    } catch (_) {
      // ignore
    }
    modal.remove();
  }
}

function openFavoritesOverviewModal({ initialFilter = 'all' } = {}) {
  const ctx = getCtx();
  if (!Array.isArray(ctx?.chat) || ctx.chat.length <= 1) {
    notify(t('toast.openChatFirst'), 'info');
    return;
  }

  favoritesModalState.open = true;
  favoritesModalState.filter = ['all', 'starred', 'noted', 'hidden-floor'].includes(initialFilter)
    ? initialFilter
    : 'all';
  favoritesModalState.query = '';
  favoritesModalState.expandedKeys = new Set();
  favoritesModalState.expandedFloors = new Set();
  favoritesModalState.collapsedFloors = new Set();
  favoritesModalState.floorCollapseDefault = null;
  favoritesModalState.editingNoteKey = '';
  favoritesModalState.editingFloorNoteMesId = -1;
  favoritesModalState.highlightKey = '';

  renderFavoritesOverviewModal({ rebuildShell: true });
}

function renderFavoriteItemCard(item, { chat, inFloorGroup = false } = {}) {
  const itemKey = `${item.mesId}:${item.swipeId}`;
  const isExpanded = favoritesModalState.expandedKeys.has(itemKey);
  const isEditingNote = favoritesModalState.editingNoteKey === itemKey;
  const isHighlighted = favoritesModalState.highlightKey === itemKey;
  const { preview, charCount } = getLocalizedPreview(item.text);
  const message = chat[item.mesId];

  const badges = [
    !inFloorGroup ? `<span class="yte-fav-floor-chip">${esc(t('favorites.floorChip', { mesId: item.mesId }))}</span>` : '',
    !inFloorGroup && item.floorNote ? `<span class="yte-fav-floor-title" title="${esc(item.floorNote)}">${esc(item.floorNote)}</span>` : '',
    `<span class="yte-card-num">${esc(t('favorites.swipeNum', { num: item.number, total: item.total }))}</span>`,
    !inFloorGroup && item.isHiddenFloor ? `<span class="yte-badge yte-badge-hidden">${esc(t('dock.hiddenFloorTag'))}</span>` : '',
    item.isCanonical ? `<span class="yte-badge yte-badge-canonical">${esc(t('overview.badgeCanonical'))}</span>` : '',
    item.starred ? `<span class="yte-badge yte-badge-star"><i class="fa-solid fa-star"></i></span>` : '',
    item.isHiddenSwipe ? `<span class="yte-badge yte-badge-hidden">${esc(t('favorites.badgeHiddenSwipe'))}</span>` : '',
    `<span class="yte-card-chars">${esc(t('common.charCount', { count: charCount }))}</span>`,
  ].filter(Boolean).join('');

  const noteBanner = item.note && !isEditingNote
    ? `<div class="yte-card-note yte-fav-note" data-fav-action="start-edit-note" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(t('dock.noteEditTitle'))}"><i class="fa-solid fa-tag"></i> <span>${esc(item.note)}</span></div>`
    : '';

  const noteInputRow = isEditingNote
    ? `<div class="yte-note-inline yte-card-note-editor">
         <input type="text" class="yte-modal-note-input" data-fav-note-key="${esc(itemKey)}" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" value="${esc(item.note)}" placeholder="${esc(t('favorites.notePlaceholder', { mesId: item.mesId, num: item.number }))}" maxlength="80">
         <button type="button" class="yte-btn yte-btn-primary" data-fav-action="save-note" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}">${esc(t('common.save'))}</button>
         <button type="button" class="yte-btn" data-fav-action="cancel-note">${esc(t('common.cancel'))}</button>
       </div>`
    : '';

  const bodyHtml = isExpanded
    ? `<div class="yte-card-full mes_text">${formatSwipeTextToHtml(item.mesId, message, item.text, false)}</div>`
    : `<p class="yte-card-excerpt">${esc(preview)}</p>`;

  return `
    <article class="yte-card ${item.isCanonical ? 'is-canonical' : ''} ${item.isHiddenFloor ? 'is-hidden-floor' : ''} ${inFloorGroup ? 'is-in-group' : ''} ${isHighlighted ? 'is-fav-highlight' : ''}" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" data-fav-key="${esc(itemKey)}">
      <header class="yte-card-head">
        <div class="yte-card-badges">${badges}</div>
        <div class="yte-card-tools">
          <button type="button" class="yte-btn ${item.starred ? 'is-starred' : ''}" data-fav-action="toggle-star" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(item.starred ? t('dock.unstarTitle') : t('dock.starTitle'))}">
            <i class="fa-${item.starred ? 'solid' : 'regular'} fa-star"></i>
          </button>
          <button type="button" class="yte-btn" data-fav-action="start-edit-note" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(t('favorites.editNoteTitle'))}">
            <i class="fa-regular fa-pen-to-square"></i> ${esc(t('common.note'))}
          </button>
          <button type="button" class="yte-btn" data-fav-action="copy-text" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(t('overview.copyTitle'))}">
            <i class="fa-regular fa-copy"></i> ${esc(t('common.copy'))}
          </button>
        </div>
      </header>
      ${noteBanner}
      ${noteInputRow}
      <div class="yte-card-body">${bodyHtml}</div>
      <footer class="yte-card-foot">
        <button type="button" class="yte-btn yte-btn-primary" data-fav-action="jump-to-fav" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(t('favorites.jumpTitle', { mesId: item.mesId, num: item.number }))}">
          <i class="fa-solid fa-location-arrow"></i> ${esc(t('favorites.jumpBtn'))}
        </button>
        <button type="button" class="yte-btn" data-fav-action="toggle-expand" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}">
          <i class="fa-solid fa-chevron-${isExpanded ? 'up' : 'down'}"></i> ${esc(isExpanded ? t('common.collapse') : t('common.expand'))}
        </button>
        ${!inFloorGroup ? `
          <button type="button" class="yte-btn" data-fav-action="open-floor-overview" data-mesid="${item.mesId}" title="${esc(t('favorites.floorAllTitle', { mesId: item.mesId, total: item.total }))}">
            <i class="fa-solid fa-layer-group"></i> ${esc(t('favorites.floorAllBtn', { total: item.total }))}
          </button>
        ` : ''}
      </footer>
    </article>
  `;
}

function renderFavoritesOverviewModal({ rebuildShell = false } = {}) {
  if (!favoritesModalState.open) return;
  const ctx = getCtx();
  const chat = ctx?.chat;
  if (!Array.isArray(chat)) {
    closeFavoritesOverviewModal();
    return;
  }

  const settings = getSettings();
  const viewMode = settings.favoritesViewMode === 'flat' ? 'flat' : 'grouped';
  const sortOrder = settings.favoritesSortOrder === 'desc' ? 'desc' : 'asc';

  const favData = collectChatFavorites(chat);
  if (favoritesModalState.filter === 'hidden-floor' && favData.hiddenFloorCount === 0) {
    favoritesModalState.filter = 'all';
  }

  let modal = document.getElementById(FAVORITES_MODAL_ID);
  let needShell = rebuildShell || !modal;
  if (!modal) {
    modal = document.createElement('dialog');
    modal.id = FAVORITES_MODAL_ID;
    modal.className = 'yte-modal-dialog yte-fav-dialog';
    modal.addEventListener('click', onFavoritesModalClick);
    modal.addEventListener('input', onFavoritesModalInput);
    modal.addEventListener('keydown', onFavoritesModalKeyDown);
    modal.addEventListener('close', () => {
      favoritesModalState.open = false;
      modal.remove();
    });
    document.body.appendChild(modal);
    needShell = true;
  }
  if (!modal.open) {
    try {
      modal.showModal?.();
    } catch (_) {
      modal.setAttribute('open', '');
    }
  }

  if (needShell || !modal.querySelector('.yte-modal-list') || !modal.querySelector('.yte-fav-organize-bar')) {
    modal.innerHTML = `
      <section class="yte-modal yte-fav-modal" aria-label="${esc(t('favorites.ariaLabel'))}">
        <header class="yte-modal-head">
          <h3 class="yte-modal-title"></h3>
          <div class="yte-modal-head-actions">
            <button type="button" class="yte-btn" data-fav-action="open-settings" title="${esc(t('overview.settingsTitle'))}">
              <i class="fa-solid fa-gear"></i> ${esc(t('common.settings'))}
            </button>
            <button type="button" class="yte-modal-close" data-fav-action="close" title="${esc(t('common.close'))}"><i class="fa-solid fa-xmark"></i></button>
          </div>
        </header>
        <div class="yte-modal-toolbar">
          <div class="yte-filter-tabs" role="tablist"></div>
          <input type="search" class="yte-search-input" value="${esc(favoritesModalState.query)}" placeholder="${esc(t('favorites.searchPlaceholder'))}">
          <div class="yte-fav-organize-bar"></div>
        </div>
        <div class="yte-modal-list"></div>
      </section>
    `;
  }

  const titleEl = modal.querySelector('.yte-modal-title');
  if (titleEl) {
    const floorTip = favData.floorCount > 0 ? `<small class="yte-ver-tag">${esc(t('favorites.floorCountTag', { count: favData.floorCount }))}</small>` : '';
    titleEl.innerHTML = `<i class="fa-solid fa-star"></i> ${esc(t('favorites.title', { total: favData.totalCount }))} ${floorTip}`;
  }

  const tabsEl = modal.querySelector('.yte-filter-tabs');
  if (tabsEl) {
    tabsEl.innerHTML = `
      <button type="button" class="yte-filter-tab ${favoritesModalState.filter === 'all' ? 'is-active' : ''}" data-fav-action="filter" data-filter="all">
        ${esc(t('favorites.tabAll', { count: favData.totalCount }))}
      </button>
      <button type="button" class="yte-filter-tab ${favoritesModalState.filter === 'starred' ? 'is-active' : ''}" data-fav-action="filter" data-filter="starred">
        ${esc(t('favorites.tabStarred', { count: favData.starredCount }))}
      </button>
      <button type="button" class="yte-filter-tab ${favoritesModalState.filter === 'noted' ? 'is-active' : ''}" data-fav-action="filter" data-filter="noted">
        ${esc(t('favorites.tabNoted', { count: favData.notedCount }))}
      </button>
      ${favData.hiddenFloorCount > 0 ? `
        <button type="button" class="yte-filter-tab ${favoritesModalState.filter === 'hidden-floor' ? 'is-active' : ''}" data-fav-action="filter" data-filter="hidden-floor">
          ${esc(t('favorites.tabHiddenFloor', { count: favData.hiddenFloorCount }))}
        </button>
      ` : ''}
    `;
  }

  const q = favoritesModalState.query.trim().toLowerCase();
  const hasSearch = q.length > 0;
  const filtered = filterFavoriteItemsByState(favData.items);

  const groups = groupFavoritesByFloor(filtered, { sortOrder });
  if (viewMode === 'grouped' && favoritesModalState.floorCollapseDefault === null) {
    favoritesModalState.floorCollapseDefault = groups.length > 3 ? 'collapsed' : 'expanded';
  }
  const allGroupsExpanded =
    groups.length > 0 && groups.every(g => isFavoritesFloorExpanded(g.mesId, { hasSearch }));

  const orgBarEl = modal.querySelector('.yte-fav-organize-bar');
  if (orgBarEl) {
    orgBarEl.innerHTML = `
      <div class="yte-fav-seg" role="group" aria-label="${esc(t('favorites.viewGroupAria'))}">
        <button type="button" class="yte-fav-seg-btn ${viewMode === 'grouped' ? 'is-active' : ''}" data-fav-action="set-view" data-view="grouped" title="${esc(t('favorites.viewGroupedTitle'))}">
          <i class="fa-solid fa-folder-tree"></i> ${esc(t('favorites.viewGrouped'))}
        </button>
        <button type="button" class="yte-fav-seg-btn ${viewMode === 'flat' ? 'is-active' : ''}" data-fav-action="set-view" data-view="flat" title="${esc(t('favorites.viewFlatTitle'))}">
          <i class="fa-solid fa-list"></i> ${esc(t('favorites.viewFlat'))}
        </button>
      </div>
      <button type="button" class="yte-btn yte-fav-org-btn" data-fav-action="toggle-sort" title="${esc(t('favorites.sortTitle'))}">
        <i class="fa-solid ${sortOrder === 'desc' ? 'fa-arrow-down-9-1' : 'fa-arrow-up-1-9'}"></i>
        ${esc(sortOrder === 'desc' ? t('favorites.sortDesc') : t('favorites.sortAsc'))}
      </button>
      ${viewMode === 'grouped' && groups.length > 0 && !hasSearch ? `
        <button type="button" class="yte-btn yte-fav-org-btn" data-fav-action="toggle-all-floors" title="${esc(allGroupsExpanded ? t('favorites.collapseAllTitle') : t('favorites.expandAllTitle'))}">
          <i class="fa-solid ${allGroupsExpanded ? 'fa-compress' : 'fa-expand'}"></i>
          ${esc(allGroupsExpanded ? t('favorites.collapseAll') : t('favorites.expandAll'))}
        </button>
      ` : ''}
    `;
  }

  const listEl = modal.querySelector('.yte-modal-list');
  if (!listEl) return;

  if (!filtered.length) {
    listEl.innerHTML = `
      <div class="yte-empty">
        <i class="fa-regular fa-star"></i>
        <p>${esc(favData.totalCount === 0
          ? t('favorites.emptyNone')
          : t('favorites.emptyFiltered'))}</p>
        ${favData.totalCount === 0
          ? `<p class="yte-empty-sub">${esc(t('favorites.emptyNoneSub'))}</p>`
          : ''}
      </div>
    `;
    return;
  }

  if (viewMode === 'flat') {
    const sortedFlat = sortFavoriteItems(filtered, { sortOrder });
    listEl.innerHTML = sortedFlat
      .map(item => renderFavoriteItemCard(item, { chat, inFloorGroup: false }))
      .join('');
    return;
  }

  listEl.innerHTML = groups.map(group => {
    const floorOpen = isFavoritesFloorExpanded(group.mesId, { hasSearch });
    const isEditingFloorNote = favoritesModalState.editingFloorNoteMesId === group.mesId;
    const countLabel = t('favorites.groupCount', { count: group.items.length });
    const totalLabel = group.total > 0 ? t('favorites.groupTotal', { total: group.total }) : '';
    const floorNoteEditorHtml = isEditingFloorNote
      ? `<div class="yte-note-inline yte-fav-floor-note-editor">
          <input type="text" class="yte-modal-floor-note-input" data-fav-floor-note-mesid="${group.mesId}" value="${esc(group.floorNote)}" placeholder="${esc(t('favorites.floorNotePlaceholder', { mesId: group.mesId }))}" maxlength="60">
          <button type="button" class="yte-btn yte-btn-primary" data-fav-action="save-floor-note" data-mesid="${group.mesId}">${esc(t('common.save'))}</button>
          <button type="button" class="yte-btn" data-fav-action="cancel-floor-note">${esc(t('common.cancel'))}</button>
        </div>`
      : '';
    const chipsHtml = !floorOpen
      ? `<div class="yte-fav-group-chips">
          ${group.items.map(item => {
            const shortNote = item.note
              ? (item.note.length > 14 ? `${item.note.slice(0, 14)}…` : item.note)
              : '';
            return `
              <button type="button" class="yte-fav-chip-btn ${item.isCanonical ? 'is-canonical' : ''}" data-fav-action="open-floor-item" data-mesid="${item.mesId}" data-swipeid="${item.swipeId}" title="${esc(t('favorites.chipOpenTitle', { mesId: item.mesId, num: item.number }))}">
                ${item.starred ? '<i class="fa-solid fa-star yte-fav-chip-star"></i>' : '<i class="fa-solid fa-tag yte-fav-chip-tag"></i>'}
                <span>#${item.number}</span>
                ${shortNote ? `<span class="yte-fav-chip-note">${esc(shortNote)}</span>` : ''}
              </button>
            `;
          }).join('')}
        </div>`
      : '';

    const bodyHtml = floorOpen
      ? `<div class="yte-fav-group-body">
          ${group.items.map(item => renderFavoriteItemCard(item, { chat, inFloorGroup: true })).join('')}
        </div>`
      : '';

    return `
      <section class="yte-fav-group ${floorOpen ? 'is-open' : 'is-collapsed'} ${group.isHiddenFloor ? 'is-hidden-floor' : ''}" data-fav-floor="${group.mesId}">
        <header class="yte-fav-group-head">
          <button type="button" class="yte-fav-group-toggle" data-fav-action="toggle-floor" data-mesid="${group.mesId}" aria-expanded="${floorOpen ? 'true' : 'false'}">
            <i class="fa-solid fa-chevron-${floorOpen ? 'down' : 'right'} yte-fav-group-caret"></i>
            <span class="yte-fav-floor-chip">${esc(t('favorites.floorChip', { mesId: group.mesId }))}</span>
            ${group.floorNote ? `<span class="yte-fav-floor-title" title="${esc(group.floorNote)}">${esc(group.floorNote)}</span>` : ''}
            <span class="yte-fav-group-count">${esc(countLabel)}</span>
            ${totalLabel ? `<span class="yte-fav-group-total">${esc(totalLabel)}</span>` : ''}
            ${group.isHiddenFloor ? `<span class="yte-badge yte-badge-hidden">${esc(t('dock.hiddenFloorTag'))}</span>` : ''}
          </button>
          <div class="yte-fav-group-actions">
            <button type="button" class="yte-btn yte-fav-floor-note-btn ${group.floorNote ? 'is-active' : ''}" data-fav-action="start-edit-floor-note" data-mesid="${group.mesId}" title="${esc(group.floorNote ? t('favorites.floorNoteEditTitle', { mesId: group.mesId }) : t('favorites.floorNoteBtnTitle', { mesId: group.mesId }))}">
              <i class="fa-regular fa-pen-to-square"></i>
            </button>
            <button type="button" class="yte-btn yte-fav-group-all-btn" data-fav-action="open-floor-overview" data-mesid="${group.mesId}" title="${esc(t('favorites.floorAllTitle', { mesId: group.mesId, total: group.total }))}">
              <i class="fa-solid fa-layer-group"></i> ${esc(t('favorites.groupAllBtn', { total: group.total }))}
            </button>
          </div>
        </header>
        ${floorNoteEditorHtml}
        ${chipsHtml}
        ${bodyHtml}
      </section>
    `;
  }).join('');
}

function onFavoritesModalInput(event) {
  const search = event.target.closest('.yte-search-input');
  if (!search) return;
  favoritesModalState.query = search.value || '';
  renderFavoritesOverviewModal({ rebuildShell: false });
}

function onFavoritesModalKeyDown(event) {
  const floorNoteInput = event.target?.closest?.('.yte-modal-floor-note-input');
  if (floorNoteInput) {
    if (event.key === 'Enter') {
      event.preventDefault();
      const mesId = Number(floorNoteInput.dataset.favFloorNoteMesid);
      const ctx = getCtx();
      const message = ctx?.chat?.[mesId];
      if (message && Number.isInteger(mesId)) {
        setFloorNote(message, floorNoteInput.value || '');
        persistChatQuietly();
        favoritesModalState.editingFloorNoteMesId = -1;
        renderFavoritesOverviewModal({ rebuildShell: false });
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      favoritesModalState.editingFloorNoteMesId = -1;
      renderFavoritesOverviewModal({ rebuildShell: false });
      return;
    }
  }
  const noteInput = event.target?.closest?.('.yte-modal-note-input');
  if (noteInput) {
    if (event.key === 'Enter') {
      event.preventDefault();
      const mesId = Number(noteInput.dataset.mesid);
      const swipeId = Number(noteInput.dataset.swipeid);
      const ctx = getCtx();
      const message = ctx?.chat?.[mesId];
      if (message && Number.isInteger(mesId) && Number.isInteger(swipeId)) {
        setSwipeMeta(message, swipeId, { note: noteInput.value || '' });
        persistChatQuietly();
        favoritesModalState.editingNoteKey = '';
        decorateMessageElement(mesId);
        renderFavoritesOverviewModal({ rebuildShell: false });
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      favoritesModalState.editingNoteKey = '';
      renderFavoritesOverviewModal({ rebuildShell: false });
      return;
    }
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    closeFavoritesOverviewModal();
  }
}

async function onFavoritesModalClick(event) {
  if (event.target.id === FAVORITES_MODAL_ID) {
    closeFavoritesOverviewModal();
    return;
  }
  const btn = event.target.closest('[data-fav-action]');
  if (!btn) return;
  event.preventDefault();
  event.stopPropagation();

  const action = btn.dataset.favAction;
  if (action === 'close') {
    closeFavoritesOverviewModal();
    return;
  }
  if (action === 'open-settings') {
    closeFavoritesOverviewModal();
    openSettingsModal();
    return;
  }
  if (action === 'filter') {
    favoritesModalState.filter = btn.dataset.filter || 'all';
    favoritesModalState.editingNoteKey = '';
    favoritesModalState.editingFloorNoteMesId = -1;
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'set-view') {
    const nextView = btn.dataset.view === 'flat' ? 'flat' : 'grouped';
    favoritesModalState.editingNoteKey = '';
    favoritesModalState.editingFloorNoteMesId = -1;
    favoritesModalState.highlightKey = '';
    saveFavoritesDisplayPref({ favoritesViewMode: nextView });
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'toggle-sort') {
    const curOrder = getSettings().favoritesSortOrder === 'desc' ? 'desc' : 'asc';
    const nextOrder = curOrder === 'desc' ? 'asc' : 'desc';
    saveFavoritesDisplayPref({ favoritesSortOrder: nextOrder });
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'toggle-all-floors') {
    const ctx = getCtx();
    const favData = collectChatFavorites(ctx?.chat);
    const groups = groupFavoritesByFloor(filterFavoriteItemsByState(favData.items));
    const allOpen = groups.length > 0 && groups.every(g => isFavoritesFloorExpanded(g.mesId, { hasSearch: false }));
    favoritesModalState.floorCollapseDefault = allOpen ? 'collapsed' : 'expanded';
    favoritesModalState.expandedFloors.clear();
    favoritesModalState.collapsedFloors.clear();
    favoritesModalState.highlightKey = '';
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'cancel-note') {
    favoritesModalState.editingNoteKey = '';
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'cancel-floor-note') {
    favoritesModalState.editingFloorNoteMesId = -1;
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }

  const mesId = Number(btn.dataset.mesid);
  const swipeId = Number(btn.dataset.swipeid);
  if (action === 'toggle-floor') {
    if (!Number.isInteger(mesId)) return;
    const isOpenNow = isFavoritesFloorExpanded(mesId, { hasSearch: false });
    setFavoritesFloorExpanded(mesId, !isOpenNow);
    favoritesModalState.highlightKey = '';
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'open-floor-item') {
    if (!Number.isInteger(mesId) || !Number.isInteger(swipeId)) return;
    const key = `${mesId}:${swipeId}`;
    setFavoritesFloorExpanded(mesId, true);
    favoritesModalState.highlightKey = key;
    renderFavoritesOverviewModal({ rebuildShell: false });
    const targetCard = document.querySelector(`#${FAVORITES_MODAL_ID} .yte-card[data-fav-key="${key}"]`);
    targetCard?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  if (!message || !Number.isInteger(mesId)) return;

  if (action === 'start-edit-floor-note') {
    favoritesModalState.editingNoteKey = '';
    favoritesModalState.editingFloorNoteMesId = favoritesModalState.editingFloorNoteMesId === mesId ? -1 : mesId;
    renderFavoritesOverviewModal({ rebuildShell: false });
    if (favoritesModalState.editingFloorNoteMesId === mesId) {
      const input = document.querySelector(`#${FAVORITES_MODAL_ID} .yte-modal-floor-note-input[data-fav-floor-note-mesid="${mesId}"]`);
      if (input) {
        input.focus();
        input.select();
      }
    }
    return;
  }
  if (action === 'save-floor-note') {
    const input = document.querySelector(`#${FAVORITES_MODAL_ID} .yte-modal-floor-note-input[data-fav-floor-note-mesid="${mesId}"]`);
    setFloorNote(message, input ? input.value : '');
    persistChatQuietly();
    favoritesModalState.editingFloorNoteMesId = -1;
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'start-edit-note') {
    const key = `${mesId}:${swipeId}`;
    favoritesModalState.editingFloorNoteMesId = -1;
    favoritesModalState.editingNoteKey = key;
    renderFavoritesOverviewModal({ rebuildShell: false });
    const input = document.querySelector(`#${FAVORITES_MODAL_ID} .yte-modal-note-input[data-fav-note-key="${key}"]`);
    if (input) {
      input.focus();
      input.select();
    }
    return;
  }
  if (action === 'save-note') {
    const key = `${mesId}:${swipeId}`;
    const input = document.querySelector(`#${FAVORITES_MODAL_ID} .yte-modal-note-input[data-fav-note-key="${key}"]`);
    setSwipeMeta(message, swipeId, { note: input ? input.value : '' });
    persistChatQuietly();
    favoritesModalState.editingNoteKey = '';
    decorateMessageElement(mesId);
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'toggle-expand') {
    const key = `${mesId}:${swipeId}`;
    if (favoritesModalState.expandedKeys.has(key)) {
      favoritesModalState.expandedKeys.delete(key);
    } else {
      favoritesModalState.expandedKeys.add(key);
    }
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'toggle-star') {
    const current = getSwipeMeta(message, swipeId);
    setSwipeMeta(message, swipeId, { starred: !current.starred });
    persistChatQuietly();
    decorateMessageElement(mesId);
    renderFavoritesOverviewModal({ rebuildShell: false });
    return;
  }
  if (action === 'copy-text') {
    const swipes = getMessageSwipes(message);
    const ok = await copyTextWithFallback(swipes[swipeId] ?? '');
    notify(ok ? t('toast.favCopyDone', { mesId, num: swipeId + 1 }) : t('toast.favCopyFailed'), ok ? 'success' : 'warning');
    return;
  }
  if (action === 'open-floor-overview') {
    closeFavoritesOverviewModal();
    openOverviewModal(mesId);
    return;
  }
  if (action === 'jump-to-fav') {
    closeFavoritesOverviewModal();
    await jumpToFloorAndSwipe(mesId, swipeId);
  }
}

// ============================================================================
// Inline Action Bar Click & Keyboard Handlers + Native `< 2/3 >` Interception
// ============================================================================
async function onDocumentClickCapture(event) {
  const settings = getSettings();
  if (!settings.enabled) return;

  const target = event.target;
  if (!(target instanceof Element)) return;

  // 0. Cancel pending auto-retry countdown if user clicks the banner's cancel button
  if (target.closest('[data-yte-cancel-retry="1"]')) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    cancelPendingAutoRetry({ clearBanner: true });
    notify(t('retry.cancelToast'), 'info');
    return;
  }

  // 1. Handle clicks inside our inline `.yte-dock` bar first
  const actionBtn = target.closest('.yte-dock [data-action]');
  if (actionBtn) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const action = actionBtn.dataset.action;
    const mesId = Number(actionBtn.dataset.mesid ?? actionBtn.closest('.yte-dock')?.dataset.mesid);
    const ctx = getCtx();
    const message = ctx?.chat?.[mesId];
    if (!message || !Number.isInteger(mesId)) return;

    const summary = summarizeMessageEchoes(message);
    const isLatestMessage = mesId === (ctx.chat.length - 1);
    const state = ensureFloorState(mesId, message);
    const activeSwipeId = Number(actionBtn.dataset.swipeid ?? (!isLatestMessage ? state.previewSwipeId : summary.canonicalSwipeId));

    if (action === 'collapse-bar') {
      restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
      decorateMessageElement(mesId);
      return;
    }
    if (action === 'toggle-star') {
      const current = getSwipeMeta(message, activeSwipeId);
      setSwipeMeta(message, activeSwipeId, { starred: !current.starred });
      persistChatQuietly();
      decorateMessageElement(mesId);
      return;
    }
    if (action === 'edit-note') {
      state.expanded = true;
      state.editingNote = !state.editingNote;
      decorateMessageElement(mesId);
      if (state.editingNote) {
        const input = document.querySelector(`#chat .mes[mesid="${mesId}"] .yte-note-input`);
        if (input) {
          input.focus();
          input.select();
        }
      }
      return;
    }
    if (action === 'save-note') {
      const input = document.querySelector(`#chat .mes[mesid="${mesId}"] .yte-note-input`);
      setSwipeMeta(message, activeSwipeId, { note: input ? input.value : '' });
      state.editingNote = false;
      persistChatQuietly();
      decorateMessageElement(mesId);
      return;
    }
    if (action === 'cancel-note') {
      state.editingNote = false;
      decorateMessageElement(mesId);
      return;
    }
    if (action === 'soft-hide-current') {
      const current = getSwipeMeta(message, activeSwipeId);
      if (current.hidden) {
        setSwipeMeta(message, activeSwipeId, { hidden: false });
        persistChatQuietly();
        decorateMessageElement(mesId);
        notify(t('toast.restoreDone', { num: activeSwipeId + 1 }));
        return;
      }
      setSwipeMeta(message, activeSwipeId, { hidden: true });
      persistChatQuietly();
      const updatedSummary = summarizeMessageEchoes(message);
      if (updatedSummary.visibleCount > 0) {
        const nextVisible = findAdjacentVisibleSwipeId(message, activeSwipeId, -1, { wrap: true });
        if (isLatestMessage) {
          await setCanonicalSwipeOnMessage(mesId, nextVisible, { keepExpanded: true });
        } else {
          applyInPlacePreview(mesId, nextVisible, { expandBar: true });
        }
        notify(t('toast.hideAndSwitchDetailDone', { num: activeSwipeId + 1, next: nextVisible + 1 }));
      } else {
        decorateMessageElement(mesId);
        notify(t('toast.hideShortDone', { num: activeSwipeId + 1 }));
      }
      return;
    }
    if (action === 'reroll-floor') {
      await rollHistoricalMessage(mesId);
      return;
    }
    if (action === 'branch-from-current') {
      await saveRouteAAndBranchRouteB(mesId, activeSwipeId);
      return;
    }
    if (action === 'make-current-canonical') {
      await setCanonicalSwipeOnMessage(mesId, activeSwipeId, { keepExpanded: true });
      notify(t('toast.makeCanonicalPresetDone', { num: activeSwipeId + 1, mesId }), 'success');
      return;
    }
    if (action === 'open-modal') {
      openOverviewModal(mesId);
      return;
    }
    if (action === 'open-modal-hidden') {
      openOverviewModal(mesId, { initialFilter: 'hidden' });
      return;
    }
    if (action === 'open-favorites') {
      openFavoritesOverviewModal();
      return;
    }
    if (action === 'open-settings') {
      openSettingsModal();
    }
    return;
  }

  const mesEl = target.closest('#chat .mes[mesid]');
  if (!mesEl) return;

  const mesId = Number(mesEl.getAttribute('mesid'));
  const ctx = getCtx();
  const chat = ctx?.chat;
  const message = chat?.[mesId];

  // 被动监听酒馆原生隐藏/取消隐藏按钮（绝不拦截事件），在酒馆完成 is_system 切换后立即补刷本楼 <页码>
  if (target.closest('.mes_hide, .mes_unhide') && Number.isInteger(mesId) && mesId > 0) {
    setTimeout(() => decorateMessageElement(mesId), 80);
    setTimeout(() => decorateMessageElement(mesId), 260);
    return;
  }

  if (!isEchoesEligibleMessage(mesId, message)) return;

  const isLatestMessage = mesId === chat.length - 1;

  // 2. Clicking `.swipes-counter` (`2/3`) toggles the inline action bar right on this floor!
  if (target.closest('.swipes-counter')) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const state = ensureFloorState(mesId, message);
    state.expanded = !state.expanded;
    if (!state.expanded && !isLatestMessage) {
      restoreMessageToCanonicalDom(mesId, { keepExpanded: false });
    }
    decorateMessageElement(mesId);
    return;
  }

  // Clicking `.mes_swipe_picker` (in the `...` menu) opens the full overview modal
  if (target.closest('.mes_swipe_picker')) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    openOverviewModal(mesId);
    return;
  }

  if (isLatestMessage) {
    const summary = summarizeMessageEchoes(message);
    const currentSwipeId = summary.canonicalSwipeId;

    if (target.closest('.swipe_left')) {
      cancelPendingAutoRetry({ clearBanner: true });
      const state = ensureFloorState(mesId, message);
      state.expanded = true;
      if (settings.skipHiddenOnNativeSwipe && summary.hiddenCount > 0) {
        const prevVisible = findDirectionalVisibleSwipeId(message, currentSwipeId, -1);
        if (prevVisible === -1 && currentSwipeId > 0) {
          // 左侧全是已隐藏条目：拦截防闪烁弹回，直接展开底部工具栏并提示点「已隐藏」恢复
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          decorateMessageElement(mesId);
          notify(t('toast.leftAllHidden', { count: summary.hiddenCount }), 'info');
          return;
        }
      }
      return;
    }

    if (target.closest('.swipe_right')) {
      cancelPendingAutoRetry({ clearBanner: true });
      if (message.is_system && summary.total <= 1) {
        // 已隐藏的末楼只有 1 条时，酒馆原生 overswipe 为 LOOP 不会生成新条；展开工具栏方便用户主动点「重 roll」
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const state = ensureFloorState(mesId, message);
        state.expanded = true;
        decorateMessageElement(mesId);
        const rerollBtn = mesEl.querySelector('[data-action="reroll-floor"]');
        rerollBtn?.classList.add('yte-pulse-highlight');
        setTimeout(() => rerollBtn?.classList.remove('yte-pulse-highlight'), 1200);
        return;
      }
      if (settings.skipHiddenOnNativeSwipe && summary.hiddenCount > 0 && currentSwipeId < summary.total - 1) {
        const nextVisible = findDirectionalVisibleSwipeId(message, currentSwipeId, 1);
        if (nextVisible === -1) {
          // 右侧全是已隐藏条目（例如有 #1/#2，隐藏了 #2 后停在 #1 再点 `>`）：
          // 直接跳过隐藏条新 roll 一条 #3，绝不再撞进 #2 又弹回 #1 死循环！
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          await triggerFreshLatestSwipe(mesId);
          return;
        }
      }
      return;
    }
    return;
  }
  if (!settings.enableHistoricalSwipes) return;

  // 3. Historical floor `.swipe_left` (`<`): flip to previous & automatically open inline action bar!
  if (target.closest('.swipe_left')) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const summary = summarizeMessageEchoes(message);
    const state = ensureFloorState(mesId, message);
    state.expanded = true;

    if (summary.total > 1) {
      const currentId = state.previewSwipeId;
      const prevId = findAdjacentVisibleSwipeId(message, currentId, -1, { wrap: false });
      applyInPlacePreview(mesId, prevId, { expandBar: true });
    } else {
      decorateMessageElement(mesId);
    }
    return;
  }

  // 4. Historical floor `.swipe_right` (`>`):
  //    - If there is a next visible swipe, flip to it & open the inline action bar!
  //    - If already at the last swipe, DO NOT accidentally fire an API reroll; instead,
  //      expand the inline action bar so the user can intentionally click `[🎲 在本楼重 roll]`!
  if (target.closest('.swipe_right')) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const state = ensureFloorState(mesId, message);
    const currentId = state.previewSwipeId;
    const nextId = findAdjacentVisibleSwipeId(message, currentId, 1, { wrap: false });

    if (nextId !== currentId) {
      applyInPlacePreview(mesId, nextId, { expandBar: true });
      return;
    }

    // Already at the last visible swipe on this historical floor:
    // Open the inline bar (or if user explicitly enabled direct arrow reroll in settings, reroll)
    if (settings.directRerollOnRightArrow) {
      await rollHistoricalMessage(mesId);
    } else {
      state.expanded = true;
      decorateMessageElement(mesId);
      const rerollBtn = mesEl.querySelector('[data-action="reroll-floor"]');
      rerollBtn?.classList.add('yte-pulse-highlight');
      setTimeout(() => rerollBtn?.classList.remove('yte-pulse-highlight'), 1200);
    }
  }
}

function onDocumentKeyDown(event) {
  const input = event.target.closest?.('.yte-note-input');
  if (!input) return;
  const mesId = Number(input.dataset.mesid);
  const swipeId = Number(input.dataset.swipeid);
  const ctx = getCtx();
  const message = ctx?.chat?.[mesId];
  if (!message || !Number.isInteger(mesId)) return;

  if (event.key === 'Enter') {
    event.preventDefault();
    setSwipeMeta(message, swipeId, { note: input.value });
    const state = previewMap.get(mesId);
    if (state) state.editingNote = false;
    persistChatQuietly();
    decorateMessageElement(mesId);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    const state = previewMap.get(mesId);
    if (state) state.editingNote = false;
    decorateMessageElement(mesId);
  }
}

// ============================================================================
// Standalone Settings Modal ("重Roll助手设置") & Extensions Drawer Panel
// ============================================================================
function closeSettingsModal() {
  const modal = document.getElementById(SETTINGS_MODAL_ID);
  if (modal) {
    try {
      if (typeof modal.close === 'function' && modal.open) modal.close();
    } catch (_) { /* ignore */ }
    modal.remove();
  }
}

function renderSettingsModal() {
  const settings = getSettings();
  let modal = document.getElementById(SETTINGS_MODAL_ID);
  if (!modal) {
    modal = document.createElement('dialog');
    modal.id = SETTINGS_MODAL_ID;
    modal.className = 'yte-modal-dialog yte-settings-dialog';
    modal.addEventListener('click', async event => {
      if (event.target === modal) {
        closeSettingsModal();
        return;
      }
      const actBtn = event.target.closest('[data-settings-action]');
      if (!actBtn) return;
      const action = actBtn.dataset.settingsAction;
      if (action === 'close') {
        closeSettingsModal();
      } else if (action === 'open-favorites') {
        closeSettingsModal();
        openFavoritesOverviewModal();
      } else if (action === 'reset') {
        settingsModalState.confirmPurgeChatHidden = false;
        settingsModalState.confirmPurgeChatUnselected = false;
        const keepLang = getSettings().language;
        updateSettings({ ...DEFAULT_SETTINGS, language: keepLang });
        notify(t('toast.settingsResetDone'), 'info');
      } else if (action === 'pick-language') {
        updateSettings({ language: actBtn.dataset.val || 'auto' });
      } else if (action === 'pick-attempts') {
        updateSettings({ autoRetryMaxAttempts: Number(actBtn.dataset.val) || 2 });
      } else if (action === 'pick-minchars') {
        updateSettings({ autoRetryMinChars: Number(actBtn.dataset.val) || 0 });
      } else if (action === 'ask-purge-chat-hidden') {
        settingsModalState.confirmPurgeChatUnselected = false;
        settingsModalState.confirmPurgeChatHidden = true;
        renderSettingsModal();
      } else if (action === 'cancel-purge-chat-hidden') {
        settingsModalState.confirmPurgeChatHidden = false;
        renderSettingsModal();
      } else if (action === 'confirm-purge-chat-hidden') {
        if (rollingMesId !== -1 || autoRetryState.isGenerating) {
          notify(t('toast.generatingCannotCleanup'), 'warning');
          return;
        }
        settingsModalState.confirmPurgeChatHidden = false;
        const liveCtx = getCtx();
        const liveChat = liveCtx?.chat;
        if (!Array.isArray(liveChat) || liveChat.length <= 1) {
          renderSettingsModal();
          notify(t('toast.noActiveChat'), 'info');
          return;
        }
        const res = purgeChatHiddenSwipes(liveChat);
        if (res.deletedCount === 0) {
          renderSettingsModal();
          notify(t('toast.nothingToCleanup'), 'info');
          return;
        }
        if (liveCtx.chatMetadata && typeof liveCtx.chatMetadata === 'object') {
          liveCtx.chatMetadata.tainted = true;
        }
        for (const affectedMesId of res.affectedMesIds) {
          restoreMessageToCanonicalDom(affectedMesId, { keepExpanded: false });
          decorateMessageElement(affectedMesId);
        }
        await persistChatNow();
        if (modalState.open) {
          modalState.expandedSwipeIds.clear();
          modalState.confirmDeleteSwipeId = -1;
          modalState.confirmMakeCanonicalSwipeId = -1;
          modalState.confirmPurgeFloorHidden = false;
          modalState.confirmPurgeFloorUnselected = false;
          renderOverviewModal();
        }
        if (favoritesModalState.open) {
          renderFavoritesOverviewModal({ rebuildShell: false });
        }
        renderSettingsModal();
        notify(t('toast.cleanupDone', { floors: res.floorCount, count: res.deletedCount, size: formatByteSize(res.reclaimBytes) }), 'success');
      } else if (action === 'ask-purge-chat-unselected') {
        settingsModalState.confirmPurgeChatHidden = false;
        settingsModalState.confirmPurgeChatUnselected = true;
        renderSettingsModal();
      } else if (action === 'cancel-purge-chat-unselected') {
        settingsModalState.confirmPurgeChatUnselected = false;
        renderSettingsModal();
      } else if (action === 'confirm-purge-chat-unselected') {
        if (rollingMesId !== -1 || autoRetryState.isGenerating) {
          notify(t('toast.generatingCannotCleanup'), 'warning');
          return;
        }
        settingsModalState.confirmPurgeChatUnselected = false;
        const liveCtx = getCtx();
        const liveChat = liveCtx?.chat;
        if (!Array.isArray(liveChat) || liveChat.length <= 1) {
          renderSettingsModal();
          notify(t('toast.noActiveChat'), 'info');
          return;
        }
        const res = purgeChatUnselectedSwipes(liveChat);
        if (res.deletedCount === 0) {
          renderSettingsModal();
          notify(t('toast.nothingToCleanupUnselected'), 'info');
          return;
        }
        if (liveCtx.chatMetadata && typeof liveCtx.chatMetadata === 'object') {
          liveCtx.chatMetadata.tainted = true;
        }
        for (const affectedMesId of res.affectedMesIds) {
          restoreMessageToCanonicalDom(affectedMesId, { keepExpanded: false });
          decorateMessageElement(affectedMesId);
        }
        await persistChatNow();
        if (modalState.open) {
          modalState.expandedSwipeIds.clear();
          modalState.confirmDeleteSwipeId = -1;
          modalState.confirmMakeCanonicalSwipeId = -1;
          modalState.confirmPurgeFloorHidden = false;
          modalState.confirmPurgeFloorUnselected = false;
          renderOverviewModal();
        }
        if (favoritesModalState.open) {
          renderFavoritesOverviewModal({ rebuildShell: false });
        }
        renderSettingsModal();
        notify(t('toast.cleanupUnselectedDone', { floors: res.floorCount, count: res.deletedCount, size: formatByteSize(res.reclaimBytes) }), 'success');
      }
    });
    modal.addEventListener('change', event => {
      const toggle = event.target.closest('input[type="checkbox"][data-yte-setting]');
      if (toggle) {
        updateSettings({ [toggle.dataset.yteSetting]: Boolean(toggle.checked) });
        return;
      }
      const markerInput = event.target.closest('input[data-yte-text="autoRetryMustContain"]');
      if (markerInput) {
        updateSettings({ autoRetryMustContain: markerInput.value });
        return;
      }
      const attemptsInput = event.target.closest('input[data-yte-number="autoRetryMaxAttempts"]');
      if (attemptsInput) {
        const rawText = String(attemptsInput.value ?? '').trim();
        const parsed = rawText === '' ? NaN : Number(rawText);
        updateSettings({
          autoRetryMaxAttempts: Number.isFinite(parsed) ? parsed : getSettings().autoRetryMaxAttempts,
        });
      }
    });
    modal.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      const attemptsInput = event.target.closest('input[data-yte-number="autoRetryMaxAttempts"]');
      if (attemptsInput) {
        event.preventDefault();
        attemptsInput.blur();
      }
    });
    modal.addEventListener('close', () => {
      settingsModalState.confirmPurgeChatHidden = false;
      settingsModalState.confirmPurgeChatUnselected = false;
      modal.remove();
    });
    document.body.appendChild(modal);
  }

  const languageHtml = [
    ['auto', t('settings.langAuto')],
    ['zh', t('settings.langZh')],
    ['en', t('settings.langEn')],
  ]
    .map(([val, label]) => `<button type="button" class="yte-pill-opt ${settings.language === val ? 'is-active' : ''}" data-settings-action="pick-language" data-val="${val}">${esc(label)}</button>`)
    .join('');

  const ATTEMPTS_PRESETS = [1, 2, 3, 5, 10];
  const isCustomAttempts = !ATTEMPTS_PRESETS.includes(settings.autoRetryMaxAttempts);
  const attemptsHtml = ATTEMPTS_PRESETS
    .map(n => `<button type="button" class="yte-pill-opt ${settings.autoRetryMaxAttempts === n ? 'is-active' : ''}" data-settings-action="pick-attempts" data-val="${n}">${esc(t('settings.attemptsOption', { n }))}</button>`)
    .join('')
    + `<label class="yte-attempts-custom ${isCustomAttempts ? 'is-active' : ''}">`
    + `<span>${esc(t('settings.attemptsCustomLabel'))}</span>`
    + `<input type="number" class="yte-attempts-input" data-yte-number="autoRetryMaxAttempts" min="1" max="${AUTO_RETRY_MAX_ATTEMPTS_CAP}" step="1" inputmode="numeric" value="${settings.autoRetryMaxAttempts}" aria-label="${esc(t('settings.attemptsCustomAria', { max: AUTO_RETRY_MAX_ATTEMPTS_CAP }))}">`
    + `</label>`;
  const minCharsHtml = [
    [0, t('settings.minCharsEmptyOnly')],
    [12, t('settings.minCharsOption', { n: 12 })],
    [30, t('settings.minCharsOption', { n: 30 })],
    [80, t('settings.minCharsOption', { n: 80 })],
  ]
    .map(([n, label]) => `<button type="button" class="yte-pill-opt ${settings.autoRetryMinChars === n ? 'is-active' : ''}" data-settings-action="pick-minchars" data-val="${n}">${esc(label)}</button>`)
    .join('');

  const liveChatForStats = getCtx()?.chat;
  const hasActiveChat = Array.isArray(liveChatForStats) && liveChatForStats.length > 1;
  const chatHiddenStats = hasActiveChat ? summarizeChatHiddenSwipes(liveChatForStats) : null;
  const chatUnselectedStats = hasActiveChat ? summarizeChatUnselectedSwipes(liveChatForStats) : null;
  const chatPurgeSizeLabel = chatHiddenStats ? formatByteSize(chatHiddenStats.reclaimBytes) : '0 B';
  const chatUnselectedSizeLabel = chatUnselectedStats ? formatByteSize(chatUnselectedStats.reclaimBytes) : '0 B';
  if (!chatHiddenStats || chatHiddenStats.purgeableCount === 0) {
    settingsModalState.confirmPurgeChatHidden = false;
  }
  if (!chatUnselectedStats || chatUnselectedStats.purgeableCount === 0) {
    settingsModalState.confirmPurgeChatUnselected = false;
  }
  const chatCleanupHiddenHtml = chatHiddenStats && chatHiddenStats.purgeableCount > 0
    ? (settingsModalState.confirmPurgeChatHidden
      ? `<div class="yte-setting-row is-stack">
           <div class="yte-confirm-strip is-danger">
             <span>${t('settings.cleanupConfirm', {
               floors: chatHiddenStats.floorCount,
               count: chatHiddenStats.purgeableCount,
               size: chatPurgeSizeLabel,
               protectedNote: chatHiddenStats.skippedProtectedCount > 0
                 ? esc(t('settings.cleanupConfirmProtected', { count: chatHiddenStats.skippedProtectedCount }))
                 : '',
             })}</span>
             <div class="yte-confirm-btns">
               <button type="button" class="yte-btn yte-btn-danger" data-settings-action="confirm-purge-chat-hidden">${esc(t('settings.cleanupConfirmBtn'))}</button>
               <button type="button" class="yte-btn" data-settings-action="cancel-purge-chat-hidden">${esc(t('common.cancel'))}</button>
             </div>
           </div>
         </div>`
      : `<div class="yte-setting-row is-stack">
           <div class="yte-setting-copy">
             <b>${esc(t('settings.cleanupReadyTitle'))}</b>
             <small>${t('settings.cleanupReadyDesc', {
               floors: chatHiddenStats.floorCount,
               count: chatHiddenStats.purgeableCount,
               size: chatPurgeSizeLabel,
               protectedNote: chatHiddenStats.skippedProtectedCount > 0
                 ? esc(t('settings.cleanupReadyProtected', { count: chatHiddenStats.skippedProtectedCount }))
                 : '',
             })}</small>
           </div>
           <div class="yte-settings-cleanup-actions">
             <button type="button" class="yte-btn yte-btn-danger-ghost" data-settings-action="ask-purge-chat-hidden">
               <i class="fa-regular fa-trash-can"></i> ${esc(t('settings.cleanupBtn', { count: chatHiddenStats.purgeableCount, size: chatPurgeSizeLabel }))}
             </button>
           </div>
         </div>`)
    : `<div class="yte-setting-row is-stack">
         <div class="yte-setting-copy">
           <b>${esc(t('settings.cleanupCleanTitle'))}</b>
           <small>${esc(t('settings.cleanupCleanDesc', {
             protectedNote: chatHiddenStats && chatHiddenStats.skippedProtectedCount > 0
               ? t('settings.cleanupCleanProtected', { count: chatHiddenStats.skippedProtectedCount })
               : '',
           }))}</small>
         </div>
       </div>`;

  const chatCleanupUnselectedHtml = chatUnselectedStats && chatUnselectedStats.purgeableCount > 0
    ? (settingsModalState.confirmPurgeChatUnselected
      ? `<div class="yte-setting-row is-stack">
           <div class="yte-confirm-strip is-danger">
             <span>${t('settings.cleanupUnselectedConfirm', {
               floors: chatUnselectedStats.floorCount,
               count: chatUnselectedStats.purgeableCount,
               size: chatUnselectedSizeLabel,
               protectedNote: chatUnselectedStats.skippedStarredCount > 0
                 ? esc(t('settings.cleanupUnselectedConfirmProtected', { count: chatUnselectedStats.skippedStarredCount }))
                 : '',
             })}</span>
             <div class="yte-confirm-btns">
               <button type="button" class="yte-btn yte-btn-danger" data-settings-action="confirm-purge-chat-unselected">${esc(t('settings.cleanupConfirmBtn'))}</button>
               <button type="button" class="yte-btn" data-settings-action="cancel-purge-chat-unselected">${esc(t('common.cancel'))}</button>
             </div>
           </div>
         </div>`
      : `<div class="yte-setting-row is-stack">
           <div class="yte-setting-copy">
             <b>${esc(t('settings.cleanupUnselectedReadyTitle'))}</b>
             <small>${t('settings.cleanupUnselectedReadyDesc', {
               floors: chatUnselectedStats.floorCount,
               count: chatUnselectedStats.purgeableCount,
               size: chatUnselectedSizeLabel,
               protectedNote: chatUnselectedStats.skippedStarredCount > 0
                 ? esc(t('settings.cleanupUnselectedReadyProtected', { count: chatUnselectedStats.skippedStarredCount }))
                 : '',
             })}</small>
           </div>
           <div class="yte-settings-cleanup-actions">
             <button type="button" class="yte-btn yte-btn-danger-ghost" data-settings-action="ask-purge-chat-unselected">
               <i class="fa-regular fa-trash-can"></i> ${esc(t('settings.cleanupUnselectedBtn', { count: chatUnselectedStats.purgeableCount, size: chatUnselectedSizeLabel }))}
             </button>
           </div>
         </div>`)
    : `<div class="yte-setting-row is-stack">
         <div class="yte-setting-copy">
           <b>${esc(t('settings.cleanupUnselectedCleanTitle'))}</b>
           <small>${esc(t('settings.cleanupUnselectedCleanDesc', {
             protectedNote: chatUnselectedStats && chatUnselectedStats.skippedStarredCount > 0
               ? t('settings.cleanupUnselectedCleanProtected', { count: chatUnselectedStats.skippedStarredCount })
               : '',
           }))}</small>
         </div>
       </div>`;

  const chatCleanupHtml = !hasActiveChat
    ? `<div class="yte-setting-row is-stack">
         <div class="yte-setting-copy">
           <b>${esc(t('settings.cleanupNoChatTitle'))}</b>
           <small>${esc(t('settings.cleanupNoChatDesc'))}</small>
         </div>
       </div>`
    : `${chatCleanupUnselectedHtml}${chatCleanupHiddenHtml}`;

  modal.innerHTML = `
    <section class="yte-modal yte-settings-modal" aria-label="${esc(t('settings.ariaLabel'))}">
      <header class="yte-modal-head">
        <h3><i class="fa-solid fa-sliders"></i> ${esc(t('settings.title'))} <small class="yte-ver-tag">v${ECHOES_VERSION}</small></h3>
        <div class="yte-modal-head-actions">
          <button type="button" class="yte-btn" data-settings-action="open-favorites" title="${esc(t('settings.favTitle'))}">
            <i class="fa-solid fa-star"></i> ${esc(t('common.favorites'))}
          </button>
          <button type="button" class="yte-btn" data-settings-action="reset" title="${esc(t('settings.resetTitle'))}">${esc(t('settings.resetBtn'))}</button>
          <button type="button" class="yte-modal-close" data-settings-action="close" title="${esc(t('common.close'))}"><i class="fa-solid fa-xmark"></i></button>
        </div>
      </header>
      <div class="yte-settings-body">
        <div class="yte-settings-group">
          <div class="yte-settings-group-title">${esc(t('settings.groupBehavior'))}</div>
          <div class="yte-setting-row is-stack">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.languageTitle'))}</b>
              <small>${esc(t('settings.languageDesc'))}</small>
            </div>
            <div class="yte-pill-group">${languageHtml}</div>
          </div>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.enabledTitle'))}</b>
              <small>${esc(t('settings.enabledDesc'))}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="enabled" ${settings.enabled ? 'checked' : ''}>
          </label>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.historicalTitle'))}</b>
              <small>${t('settings.historicalDesc')}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="enableHistoricalSwipes" ${settings.enableHistoricalSwipes ? 'checked' : ''}>
          </label>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${t('settings.directRerollTitle')}</b>
              <small>${t('settings.directRerollDesc')}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="directRerollOnRightArrow" ${settings.directRerollOnRightArrow ? 'checked' : ''}>
          </label>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.skipHiddenTitle'))}</b>
              <small>${t('settings.skipHiddenDesc')}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="skipHiddenOnNativeSwipe" ${settings.skipHiddenOnNativeSwipe ? 'checked' : ''}>
          </label>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.rescueTitle'))}</b>
              <small>${esc(t('settings.rescueDesc'))}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="rescueOnRegenerate" ${settings.rescueOnRegenerate ? 'checked' : ''}>
          </label>
        </div>

        <div class="yte-settings-group">
          <div class="yte-settings-group-title">${esc(t('settings.groupAutoRetry'))}</div>
          <label class="yte-setting-row">
            <div class="yte-setting-copy">
              <b>${esc(t('settings.autoRetryEnabledTitle'))}</b>
              <small>${esc(t('settings.autoRetryEnabledDesc'))}</small>
            </div>
            <input type="checkbox" class="yte-switch" data-yte-setting="autoRetryEnabled" ${settings.autoRetryEnabled ? 'checked' : ''}>
          </label>
          ${settings.autoRetryEnabled ? `
            <div class="yte-setting-row is-stack">
              <div class="yte-setting-copy">
                <b>${esc(t('settings.maxAttemptsTitle'))}</b>
                <small>${esc(t('settings.maxAttemptsDesc'))}</small>
              </div>
              <div class="yte-pill-group">${attemptsHtml}</div>
            </div>
            <label class="yte-setting-row">
              <div class="yte-setting-copy">
                <b>${esc(t('settings.onEmptyTitle'))}</b>
                <small>${esc(t('settings.onEmptyDesc'))}</small>
              </div>
              <input type="checkbox" class="yte-switch" data-yte-setting="autoRetryOnEmpty" ${settings.autoRetryOnEmpty ? 'checked' : ''}>
            </label>
            ${settings.autoRetryOnEmpty ? `
              <div class="yte-setting-row is-stack">
                <div class="yte-setting-copy">
                  <b>${esc(t('settings.minCharsTitle'))}</b>
                  <small>${esc(t('settings.minCharsDesc'))}</small>
                </div>
                <div class="yte-pill-group">${minCharsHtml}</div>
              </div>
            ` : ''}
            <label class="yte-setting-row">
              <div class="yte-setting-copy">
                <b>${esc(t('settings.onTruncatedTitle'))}</b>
                <small>${t('settings.onTruncatedDesc')}</small>
              </div>
              <input type="checkbox" class="yte-switch" data-yte-setting="autoRetryOnTruncated" ${settings.autoRetryOnTruncated ? 'checked' : ''}>
            </label>
            <label class="yte-setting-row">
              <div class="yte-setting-copy">
                <b>${esc(t('settings.hideFailedTitle'))}</b>
                <small>${esc(t('settings.hideFailedDesc'))}</small>
              </div>
              <input type="checkbox" class="yte-switch" data-yte-setting="autoRetryHideFailed" ${settings.autoRetryHideFailed ? 'checked' : ''}>
            </label>
            <div class="yte-setting-row is-stack">
              <div class="yte-setting-copy">
                <b>${esc(t('settings.mustContainTitle'))}</b>
                <small>${t('settings.mustContainDesc')}</small>
              </div>
              <input type="text" class="yte-setting-text-input" data-yte-text="autoRetryMustContain" value="${esc(settings.autoRetryMustContain)}" placeholder="${esc(t('settings.mustContainPlaceholder'))}">
            </div>
          ` : ''}
        </div>

        <div class="yte-settings-group">
          <div class="yte-settings-group-title">${esc(t('settings.groupCleanup'))}</div>
          ${chatCleanupHtml}
        </div>
      </div>
    </section>
  `;

  if (!modal.open) {
    try {
      modal.showModal?.();
    } catch (_) {
      modal.setAttribute('open', '');
    }
  }
}

function openSettingsModal() {
  settingsModalState.confirmPurgeChatHidden = false;
  settingsModalState.confirmPurgeChatUnselected = false;
  renderSettingsModal();
}

function syncExtensionDrawerSettingsUi() {
  const wrapper = document.getElementById('yte-settings-panel');
  if (!wrapper) return;
  const settings = getSettings();
  wrapper.querySelectorAll('input[type="checkbox"][data-yte-setting]').forEach(box => {
    const key = box.dataset.yteSetting;
    if (key in settings) box.checked = Boolean(settings[key]);
  });
}

function buildExtensionDrawerInnerHtml(settings) {
  return `
    <div class="inline-drawer">
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>${esc(t('drawer.title'))}</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <p class="yte-settings-desc">${t('drawer.desc')}</p>
        <div class="yte-drawer-actions">
          <button type="button" class="menu_button menu_button_icon" data-yte-open-favorites="1">
            <i class="fa-solid fa-star"></i>
            <span>${esc(t('drawer.openFavBtn'))}</span>
          </button>
          <button type="button" class="menu_button menu_button_icon" data-yte-open-settings="1">
            <i class="fa-solid fa-sliders"></i>
            <span>${esc(t('drawer.openSettingsBtn'))}</span>
          </button>
        </div>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="enabled" ${settings.enabled ? 'checked' : ''}>
          <span>${esc(t('drawer.enabled'))}</span>
        </label>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="enableHistoricalSwipes" ${settings.enableHistoricalSwipes ? 'checked' : ''}>
          <span>${t('drawer.historical')}</span>
        </label>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="directRerollOnRightArrow" ${settings.directRerollOnRightArrow ? 'checked' : ''}>
          <span>${t('drawer.directReroll')}</span>
        </label>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="skipHiddenOnNativeSwipe" ${settings.skipHiddenOnNativeSwipe ? 'checked' : ''}>
          <span>${esc(t('drawer.skipHidden'))}</span>
        </label>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="rescueOnRegenerate" ${settings.rescueOnRegenerate ? 'checked' : ''}>
          <span>${esc(t('drawer.rescue'))}</span>
        </label>
        <label class="checkbox_label">
          <input type="checkbox" data-yte-setting="autoRetryEnabled" ${settings.autoRetryEnabled ? 'checked' : ''}>
          <span>${esc(t('drawer.autoRetry'))}</span>
        </label>
      </div>
    </div>
  `;
}

function refreshExtensionDrawerLocalization() {
  const wrapper = document.getElementById('yte-settings-panel');
  if (!wrapper) return;
  const contentEl = wrapper.querySelector('.inline-drawer-content');
  const iconEl = wrapper.querySelector('.inline-drawer-icon');
  const wasOpen = Boolean(contentEl && (contentEl.style.display === 'block' || iconEl?.classList.contains('up')));
  wrapper.innerHTML = buildExtensionDrawerInnerHtml(getSettings());
  if (wasOpen) {
    const newContent = wrapper.querySelector('.inline-drawer-content');
    const newIcon = wrapper.querySelector('.inline-drawer-icon');
    if (newContent) newContent.style.display = 'block';
    if (newIcon) {
      newIcon.classList.remove('down');
      newIcon.classList.add('up');
    }
  }
}

function mountSettingsPanel() {
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!container || document.getElementById('yte-settings-panel')) return;

  const settings = getSettings();
  const wrapper = document.createElement('div');
  wrapper.id = 'yte-settings-panel';
  wrapper.className = 'extension_container';
  wrapper.innerHTML = buildExtensionDrawerInnerHtml(settings);

  wrapper.addEventListener('click', event => {
    if (event.target.closest('[data-yte-open-favorites="1"]')) {
      openFavoritesOverviewModal();
      return;
    }
    if (event.target.closest('[data-yte-open-settings="1"]')) {
      openSettingsModal();
    }
  });

  wrapper.addEventListener('change', event => {
    const checkbox = event.target.closest('[data-yte-setting]');
    if (!checkbox) return;
    const key = checkbox.dataset.yteSetting;
    updateSettings({ [key]: Boolean(checkbox.checked) });
  });

  container.appendChild(wrapper);
}

function syncWandFavoritesButton() {
  const menu = document.getElementById('extensionsMenu');
  const settings = getSettings();
  let btn = document.getElementById(WAND_FAV_BTN_ID);
  if (!menu) return;
  if (!btn) {
    btn = document.createElement('div');
    btn.id = WAND_FAV_BTN_ID;
    btn.className = 'list-group-item flex-container flexGap5 interactable';
    btn.tabIndex = 0;
    btn.addEventListener('click', () => {
      openFavoritesOverviewModal();
    });
    btn.addEventListener('keydown', evt => {
      if (evt.key === 'Enter' || evt.key === ' ') {
        evt.preventDefault();
        openFavoritesOverviewModal();
      }
    });
    menu.appendChild(btn);
  }
  btn.title = t('wand.title');
  btn.innerHTML = `<i class="fa-solid fa-star fa-fw extensionsMenuExtensionButton"></i><span>${esc(t('wand.label'))}</span>`;
  btn.style.display = settings.enabled ? '' : 'none';
}

// ============================================================================
// Companion Control Registry Bridge (SillyTavern 伴侣互通)
// ============================================================================
function registerControlModule() {
  const root = globalThis;
  const registry = root[CONTROL_KEY] && typeof root[CONTROL_KEY] === 'object'
    ? root[CONTROL_KEY]
    : (root[CONTROL_KEY] = { version: 1, modules: new Map() });
  if (!(registry.modules instanceof Map)) {
    registry.modules = new Map();
  }
  registry.modules.set('yantai-echoes', {
    id: 'yantai-echoes',
    name: t('meta.pluginName'),
    version: ECHOES_VERSION,
    getEnabled: () => Boolean(getSettings().enabled),
    setEnabled: val => {
      updateSettings({ enabled: Boolean(val) }, { notifyExternal: false });
      return Boolean(getSettings().enabled);
    },
    getSettings: () => ({ ...getSettings() }),
    updateSettings: patch => updateSettings(patch, { notifyExternal: false }),
    openSettings: () => openSettingsModal(),
    openFavorites: () => openFavoritesOverviewModal(),
    getLanguage: () => getActiveLang(),
    setLanguage: lang => updateSettings({ language: lang }),
  });
  globalThis.__yantaiEchoes = {
    version: ECHOES_VERSION,
    openFavoritesModal: openFavoritesOverviewModal,
    openSettingsModal,
    openOverviewModal,
    getLanguage: () => getActiveLang(),
    setLanguage: lang => updateSettings({ language: lang }),
  };
  globalThis.dispatchEvent?.(new CustomEvent('yantai:control:updated'));
}

// ============================================================================
// SillyTavern Event Hooks
// ============================================================================
function bindEvents() {
  const ctx = getCtx();
  const eventSource = ctx?.eventSource;
  const eventTypes = ctx?.eventTypes || ctx?.event_types;
  if (!eventSource || !eventTypes) return false;

  let delayedRefreshTimer1 = null;
  let delayedRefreshTimer2 = null;
  let retryEvalTimer = 0;
  const refreshAll = () => {
    requestAnimationFrame(() => {
      decorateAllMessages();
      if (modalState.open) renderOverviewModal();
      if (favoritesModalState.open) renderFavoritesOverviewModal();
    });
  };
  const scheduleFollowUpRefresh = () => {
    if (delayedRefreshTimer1) clearTimeout(delayedRefreshTimer1);
    if (delayedRefreshTimer2) clearTimeout(delayedRefreshTimer2);
    delayedRefreshTimer1 = setTimeout(() => {
      ctx.swipe?.refresh?.();
      decorateAllMessages();
    }, 140);
    delayedRefreshTimer2 = setTimeout(() => {
      decorateAllMessages();
    }, 380);
  };

  if (eventTypes.CHAT_CHANGED) {
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
      previewMap.clear();
      pendingRegenerateRescue = null;
      pendingHistoricalPromptScope = null;
      lastObservedLatestSwipe = { mesId: -1, swipeId: -1 };
      autoRetryState.isGenerating = false;
      autoRetryState.userStopped = false;
      autoRetryState.activeGenType = '';
      if (retryEvalTimer) { clearTimeout(retryEvalTimer); retryEvalTimer = 0; }
      resetAutoRetryCounters();
      closeOverviewModal();
      closeFavoritesOverviewModal();
      refreshAll();
    });
  }

  if (eventTypes.GENERATION_STARTED) {
    eventSource.on(eventTypes.GENERATION_STARTED, (type, _options, dryRun) => {
      if (dryRun) return;
      const genType = String(type || 'normal');
      if (genType === 'quiet') return;
      autoRetryState.isGenerating = true;
      autoRetryState.userStopped = false;
      autoRetryState.activeGenType = genType;
      if (retryEvalTimer) { clearTimeout(retryEvalTimer); retryEvalTimer = 0; }
      cancelPendingAutoRetry({ clearBanner: true });
    });
  }

  if (eventTypes.GENERATION_STOPPED) {
    eventSource.on(eventTypes.GENERATION_STOPPED, () => {
      autoRetryState.isGenerating = false;
      autoRetryState.userStopped = true;
      if (retryEvalTimer) { clearTimeout(retryEvalTimer); retryEvalTimer = 0; }
      cancelPendingAutoRetry({ clearBanner: true });
    });
  }

  if (eventTypes.GENERATION_AFTER_COMMANDS) {
    eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, (type, _params, dryRun) => {
      if (dryRun) return;
      const genType = String(type || 'normal');
      if (genType === 'quiet') return;
      autoRetryState.activeGenType = genType;
      if (genType !== 'swipe') {
        autoRetryState.userStopped = false;
      }
      restoreAllPreviews();

      const settings = getSettings();
      if (settings.enabled && settings.rescueOnRegenerate && type === 'regenerate') {
        const chat = ctx.chat;
        if (Array.isArray(chat) && chat.length > 1) {
          const lastIdx = chat.length - 1;
          const lastMes = chat[lastIdx];
          if (!isOpeningGreetingFloor(lastIdx) && lastMes && !lastMes.is_user && !lastMes.is_system) {
            const swipes = getMessageSwipes(lastMes);
            if (swipes.length > 0) {
              pendingRegenerateRescue = {
                chatId: ctx.getCurrentChatId?.() || '',
                mesId: lastIdx,
                swipes: [...swipes],
                swipe_info: Array.isArray(lastMes.swipe_info) ? structuredClone(lastMes.swipe_info) : [],
                echoesMap: lastMes.extra?.yantai_echoes_map ? structuredClone(lastMes.extra.yantai_echoes_map) : {},
              };
            }
          }
        }
      }
    });
  }

  if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
    eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, (mesId) => {
      if (isInternalRenderEmit) return;
      const targetId = Number(mesId);
      const chat = ctx.chat;
      if (
        pendingRegenerateRescue &&
        Array.isArray(chat) &&
        targetId === pendingRegenerateRescue.mesId &&
        (ctx.getCurrentChatId?.() || '') === pendingRegenerateRescue.chatId
      ) {
        const newMes = chat[targetId];
        if (newMes && mergeRescuedSwipesOnRegenerate(newMes, pendingRegenerateRescue)) {
          pendingRegenerateRescue = null;
          ctx.swipe?.refresh?.();
          persistChatQuietly();
        }
      }
      if (Number.isInteger(targetId)) {
        lastObservedLatestSwipe = {
          mesId: targetId,
          swipeId: Number(chat?.[targetId]?.swipe_id ?? 0),
        };
      }
      refreshAll();
      scheduleFollowUpRefresh();
    });
  }

  if (eventTypes.MESSAGE_SWIPED) {
    eventSource.on(eventTypes.MESSAGE_SWIPED, async (mesId) => {
      cancelPendingAutoRetry({ clearBanner: true });
      const targetId = Number(mesId);
      const chat = ctx.chat;
      const message = chat?.[targetId];
      if (!message || isOpeningGreetingFloor(targetId)) return;

      const currentSwipeId = Number(message.swipe_id ?? 0);
      const prevSwipeId = lastObservedLatestSwipe.mesId === targetId ? lastObservedLatestSwipe.swipeId : -1;
      lastObservedLatestSwipe = { mesId: targetId, swipeId: currentSwipeId };

      const settings = getSettings();
      if (
        settings.enabled &&
        settings.skipHiddenOnNativeSwipe &&
        !isAutoSkippingHiddenSwipe &&
        targetId === chat.length - 1 &&
        currentSwipeId < (message.swipes?.length ?? 0)
      ) {
        const meta = getSwipeMeta(message, currentSwipeId);
        const summary = summarizeMessageEchoes(message);
        if (meta.hidden && summary.visibleCount > 0) {
          const step = (prevSwipeId !== -1 && currentSwipeId < prevSwipeId) ? -1 : 1;
          const nextVisible = findDirectionalVisibleSwipeId(message, currentSwipeId, step);
          if (nextVisible !== -1 && nextVisible !== currentSwipeId) {
            isAutoSkippingHiddenSwipe = true;
            try {
              await setCanonicalSwipeOnMessage(targetId, nextVisible);
              lastObservedLatestSwipe = { mesId: targetId, swipeId: nextVisible };
            } finally {
              isAutoSkippingHiddenSwipe = false;
            }
            return;
          }
          // 该方向上已无可见条目（例如键盘/手势撞进唯一隐藏项）：温和退回原可见项并展开底部栏方便点「已隐藏」恢复
          const safeBack = (prevSwipeId !== -1 && prevSwipeId !== currentSwipeId && !getSwipeMeta(message, prevSwipeId).hidden)
            ? prevSwipeId
            : (summary.visibleIndices[0] ?? currentSwipeId);
          if (safeBack !== currentSwipeId) {
            isAutoSkippingHiddenSwipe = true;
            try {
              await setCanonicalSwipeOnMessage(targetId, safeBack, { keepExpanded: true });
              lastObservedLatestSwipe = { mesId: targetId, swipeId: safeBack };
            } finally {
              isAutoSkippingHiddenSwipe = false;
            }
            notify(t('toast.dirAllHidden', { count: summary.hiddenCount }), 'info');
            return;
          }
        }
      }

      decorateMessageElement(targetId);
      scheduleFollowUpRefresh();
      if (modalState.open && modalState.mesId === targetId) {
        renderOverviewModal();
      }
    });
  }

  for (const evt of [
    eventTypes.MESSAGE_SENT,
    eventTypes.USER_MESSAGE_RENDERED,
  ]) {
    if (evt) {
      eventSource.on(evt, () => {
        resetAutoRetryCounters();
        refreshAll();
      });
    }
  }

  for (const evt of [
    eventTypes.MESSAGE_RECEIVED,
    eventTypes.MESSAGE_UPDATED,
    eventTypes.MESSAGE_DELETED,
    eventTypes.MORE_MESSAGES_LOADED,
  ]) {
    if (evt) eventSource.on(evt, refreshAll);
  }
  if (eventTypes.GENERATION_ENDED) {
    eventSource.on(eventTypes.GENERATION_ENDED, () => {
      autoRetryState.isGenerating = false;
      refreshAll();
      scheduleFollowUpRefresh();
      if (retryEvalTimer) clearTimeout(retryEvalTimer);
      retryEvalTimer = setTimeout(() => {
        retryEvalTimer = 0;
        evaluateAutoRetryForLatestFloor();
      }, 220);
    });
  }

  return true;
}

function init() {
  document.addEventListener('click', onDocumentClickCapture, true);
  document.addEventListener('keydown', onDocumentKeyDown, true);
  globalThis.addEventListener?.('yantai:echoes:settings-updated', () => {
    const s = getSettings();
    if (!s.enabled || !s.autoRetryEnabled) {
      cancelPendingAutoRetry({ clearBanner: true });
    }
    if (!s.enabled) {
      restoreAllPreviews();
    }
    refreshExtensionDrawerLocalization();
    syncExtensionDrawerSettingsUi();
    syncWandFavoritesButton();
    if (document.getElementById(SETTINGS_MODAL_ID)?.open) {
      renderSettingsModal();
    }
    decorateAllMessages();
    if (modalState.open) {
      renderOverviewModal({ rebuildShell: true });
    }
    if (favoritesModalState.open) {
      renderFavoritesOverviewModal({ rebuildShell: true });
    }
  });
  registerControlModule();

  const tryBoot = () => {
    mountSettingsPanel();
    syncWandFavoritesButton();
    if (bindEvents()) {
      decorateAllMessages();
      return true;
    }
    return false;
  };

  if (!tryBoot()) {
    const timer = setInterval(() => {
      if (tryBoot()) clearInterval(timer);
    }, 500);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
}
