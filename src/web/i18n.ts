import { EN_DICTIONARY } from './language-catalog.js';

export type AppLanguage = 'ko' | 'en';

export const LANGUAGE_STORAGE_KEY = 'hcom_gui_language';

const STATIC_ATTR_MAPPINGS: ReadonlyArray<readonly [dataAttr: string, targetAttr: string]> = [
  ['data-i18n-title', 'title'],
  ['data-i18n-placeholder', 'placeholder'],
  ['data-i18n-aria-label', 'aria-label'],
  ['data-i18n-alt', 'alt'],
];

let memoryLanguage: AppLanguage = 'ko';
let languageLoaded = false;

function normalizeLanguage(raw: unknown): AppLanguage | null {
  return raw === 'ko' || raw === 'en' ? raw : null;
}

function readStoredLanguage(): AppLanguage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return normalizeLanguage(localStorage.getItem(LANGUAGE_STORAGE_KEY));
  } catch {
    return null;
  }
}

function syncDocumentLang(language: AppLanguage): void {
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.lang = language;
    }
  } catch {
    // DOM이 없는 환경에서는 무시한다.
  }
}

/**
 * 현재 앱 언어를 반환한다. 저장값이 유효하지 않거나 접근할 수 없으면 기본값('ko') 또는 메모리 값을 사용한다.
 */
export function getLanguage(): AppLanguage {
  if (!languageLoaded) {
    memoryLanguage = readStoredLanguage() ?? 'ko';
    languageLoaded = true;
  }
  return memoryLanguage;
}

/**
 * 앱 언어를 변경하고 localStorage 및 document.documentElement.lang에 반영한다.
 * 저장소 접근에 실패해도 메모리 상태는 정상 갱신된다.
 */
export function setLanguage(language: AppLanguage): void {
  const next: AppLanguage = normalizeLanguage(language) ?? 'ko';
  memoryLanguage = next;
  languageLoaded = true;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
    }
  } catch {}
  syncDocumentLang(next);
}

/**
 * 한국어 원문을 현재 언어에 맞게 번역하고, 필요 시 `{key}` 자리표시자를 텍스트로 보간한다.
 */
export function t(source: string, values?: Record<string, string | number>): string {
  const lang = getLanguage();
  const template = lang === 'en' && Object.hasOwn(EN_DICTIONARY, source)
    ? EN_DICTIONARY[source]!
    : source;
  if (!values) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) => (
    Object.hasOwn(values, key) && values[key] !== undefined ? String(values[key]) : match
  ));
}

function applyAttributesToElement(el: Element): void {
  const textKey = el.getAttribute('data-i18n');
  if (textKey !== null && el.children.length === 0) {
    el.textContent = t(textKey);
  }
  for (const [dataAttr, targetAttr] of STATIC_ATTR_MAPPINGS) {
    const attrKey = el.getAttribute(dataAttr);
    if (attrKey !== null) {
      el.setAttribute(targetAttr, t(attrKey));
    }
  }
}

/**
 * root 하위(및 root 자신이 Element인 경우 포함)의 정적 `data-i18n*` 속성을 현재 언어로 반영한다.
 * innerHTML을 사용하지 않고 textContent와 속성만 갱신해 이벤트와 자식 노드를 보존한다.
 */
export function applyStaticTranslations(root: ParentNode | undefined = typeof document === 'undefined' ? undefined : document): void {
  syncDocumentLang(getLanguage());
  if (!root || typeof root.querySelectorAll !== 'function') return;

  if (typeof (root as Element).getAttribute === 'function') {
    applyAttributesToElement(root as Element);
  }

  for (const attr of ['data-i18n', ...STATIC_ATTR_MAPPINGS.map(([dataAttr]) => dataAttr)]) {
    for (const el of root.querySelectorAll(`[${attr}]`)) {
      applyAttributesToElement(el);
    }
  }
}
