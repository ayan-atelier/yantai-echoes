// Lightweight zero-dependency i18n engine for Echoes (yantai-echoes)
import zhDict from './locales/zh.js?v=1.3.2';
import enDict from './locales/en.js?v=1.3.2';

export const SUPPORTED_LANGS = Object.freeze(['zh', 'en']);
export const DICTS = Object.freeze({
  zh: Object.freeze(zhDict),
  en: Object.freeze(enDict),
});

let activeLang = 'zh';

/**
 * Normalize a persisted language preference setting.
 * @param {unknown} raw
 * @returns {'auto' | 'zh' | 'en'}
 */
export function normalizeLanguagePref(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'zh' || s === 'zh-cn' || s === 'zh-tw' || s === 'zh-hk') return 'zh';
  if (s === 'en' || s === 'en-us' || s === 'en-gb') return 'en';
  return 'auto';
}

/**
 * Read optional `?yte_lang=en|zh` URL override for local QA and smoke tests.
 * @returns {'zh' | 'en' | ''}
 */
export function readUrlLangOverride() {
  try {
    const search = globalThis.location?.search;
    if (!search) return '';
    const params = new URLSearchParams(search);
    const val = String(params.get('yte_lang') || '').trim().toLowerCase();
    if (val === 'en' || val === 'zh') return val;
  } catch (_) {
    // ignore
  }
  return '';
}

/**
 * Detect host SillyTavern or browser locale, matching SillyTavern's `public/scripts/i18n.js`:
 * `localStorage.getItem('language') || navigator.language || navigator.userLanguage || 'en'`.
 * @returns {string}
 */
export function detectHostLocale() {
  try {
    const stLang = globalThis.localStorage?.getItem?.('language');
    if (stLang && String(stLang).trim()) {
      return String(stLang).trim().toLowerCase();
    }
  } catch (_) {
    // ignore
  }
  try {
    const navLang = globalThis.navigator?.language || globalThis.navigator?.userLanguage;
    if (navLang && String(navLang).trim()) {
      return String(navLang).trim().toLowerCase();
    }
  } catch (_) {
    // ignore
  }
  return 'en';
}

/**
 * Resolve effective UI language (`'zh'` or `'en'`) from user preference and host locale.
 * Priority: URL test override (`?yte_lang=`) > explicit setting (`zh`/`en`) > ST `localStorage.language` > `navigator.language`.
 * @param {'auto' | 'zh' | 'en'} [pref='auto']
 * @param {{ hostLocale?: string, ignoreUrlOverride?: boolean }} [options]
 * @returns {'zh' | 'en'}
 */
export function resolveLanguage(pref = 'auto', { hostLocale, ignoreUrlOverride = false } = {}) {
  if (!ignoreUrlOverride) {
    const urlLang = readUrlLangOverride();
    if (urlLang === 'zh' || urlLang === 'en') return urlLang;
  }
  const normalized = normalizeLanguagePref(pref);
  if (normalized === 'zh' || normalized === 'en') return normalized;
  const locale = String(hostLocale !== undefined ? hostLocale : detectHostLocale()).trim().toLowerCase();
  return /^(zh|yue|wuu)(?:$|[-_])/i.test(locale) ? 'zh' : 'en';
}

/**
 * Set and return the active UI language, updating `<html data-yte-lang="...">` when in a browser.
 * @param {'auto' | 'zh' | 'en'} [pref='auto']
 * @param {{ hostLocale?: string, ignoreUrlOverride?: boolean }} [options]
 * @returns {'zh' | 'en'}
 */
export function syncActiveLang(pref = 'auto', options = {}) {
  activeLang = resolveLanguage(pref, options);
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.yteLang = activeLang;
    }
  } catch (_) {
    // ignore
  }
  return activeLang;
}

export function getActiveLang() {
  return activeLang;
}

export function isEn(langOverride) {
  return (langOverride || activeLang) === 'en';
}

/**
 * Interpolate `{name}` placeholders and `{name|singular|plural}` plural tokens.
 * @param {string} template
 * @param {Record<string, unknown>} [params]
 * @returns {string}
 */
export function interpolate(template, params = {}) {
  return String(template ?? '').replace(/\{([a-zA-Z0-9_]+)(?:\|([^|{}]*)\|([^{}]*))?\}/g, (_match, key, singular, plural) => {
    const val = params?.[key];
    if (singular !== undefined && plural !== undefined) {
      return Number(val) === 1 ? singular : plural;
    }
    return val !== undefined && val !== null ? String(val) : '';
  });
}

/**
 * Translate a dictionary key using the current active language (or explicit `langOverride`).
 * @param {string} key
 * @param {Record<string, unknown>} [params]
 * @param {'zh' | 'en'} [langOverride]
 * @returns {string}
 */
export function t(key, params = {}, langOverride) {
  const lang = langOverride === 'zh' || langOverride === 'en' ? langOverride : activeLang;
  const dict = DICTS[lang] || DICTS.en;
  const raw = Object.hasOwn(dict, key)
    ? dict[key]
    : (Object.hasOwn(DICTS.en, key) ? DICTS.en[key] : (Object.hasOwn(DICTS.zh, key) ? DICTS.zh[key] : key));
  return interpolate(raw, params);
}
