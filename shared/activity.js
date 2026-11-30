// Activity definition helpers: default document, normalization, validation,
// student sanitization and statistics. Pure module — importable from the
// server and the browser.
import { deepClone, shortId } from './util.js';
import { getType, itemTypeMeta, normalizeItem, sanitizeItem } from './items/index.js';

export const DEFINITION_VERSION = 1;
export const MAX_ITEMS = 300;
export const MAX_PAGES = 50;

const PAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Normalize the optional pages array: [{ id, title, itemIds }]. Returns null
 * when no usable page exists (legacy flat worksheet). Items not referenced by
 * any page are appended to a synthetic trailing page only by the editor —
 * validation requires every item to be covered exactly once.
 */
export function normalizePages(rawPages, items) {
  if (!Array.isArray(rawPages) || rawPages.length === 0) return null;
  const known = new Set((items || []).map((item) => item && item.id));
  const usedPages = new Set();
  const usedItems = new Set();
  const pages = [];
  for (const raw of rawPages.slice(0, MAX_PAGES)) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    let id = typeof src.id === 'string' ? src.id.trim() : '';
    if (!PAGE_ID_RE.test(id) || usedPages.has(id)) id = shortId('pg');
    while (usedPages.has(id)) id = shortId('pg');
    usedPages.add(id);
    const title = typeof src.title === 'string' ? src.title.slice(0, 200) : '';
    const itemIds = [];
    if (Array.isArray(src.itemIds)) {
      for (const value of src.itemIds) {
        if (typeof value === 'string' && known.has(value) && !usedItems.has(value)) {
          usedItems.add(value);
          itemIds.push(value);
        }
      }
    }
    if (itemIds.length === 0) continue; // empty pages are dropped
    // layout: 'auto' (split when the page has a text block + scoreable items),
    // 'single' (one column), 'split' (text left / tasks right — iPad landscape)
    const layout = src.layout === 'split' || src.layout === 'single' ? src.layout : 'auto';
    pages.push({ id, title, itemIds, layout });
  }
  return pages.length > 0 ? pages : null;
}

/**
 * Resolve a page's effective layout: 'split' when the page holds at least one
 * plain text block and at least one scoreable item (reading exercises), else
 * 'single'. Explicit page.layout overrides 'auto'.
 */
/** Austrian 1–5 grade from a percent value (null when not computable). */
export function percentToGrade(percent) {
  const p = Number(percent);
  if (!Number.isFinite(p) || p < 0) return null;
  if (p >= 89) return 1;
  if (p >= 76) return 2;
  if (p >= 63) return 3;
  if (p >= 50) return 4;
  return 5;
}

/** True when the item carries an audio media block. */
export function itemHasAudio(item) {
  if (!item || !item.media) return false;
  if (item.media.type === 'audio') return true;
  return JSON.stringify(item.media).includes('audio');
}

export function resolvePageLayout(page, items, settings = null) {
  if (!page) return 'single';
  if (page.layout === 'split' || page.layout === 'single') return page.layout;
  // "auto" may be overridden worksheet-wide (editor "Split-View Modus" toggle)
  const fallback = settings && (settings.defaultPageLayout === 'split' || settings.defaultPageLayout === 'single')
    ? settings.defaultPageLayout
    : null;
  if (fallback) return fallback;
  const byId = new Map((items || []).map((item) => [item.id, item]));
  const pageItems = page.itemIds.map((itemId) => byId.get(itemId)).filter(Boolean);
  const hasText = pageItems.some((item) => item.type === 'text' && !(Number(item.points) > 0));
  const hasScoreable = pageItems.some((item) => item.type !== 'text' || Number(item.points) > 0);
  return hasText && hasScoreable ? 'split' : 'single';
}

/** Page lookup helpers shared by server and client. */
export function pageOfItem(pages, itemId) {
  if (!Array.isArray(pages)) return null;
  for (const page of pages) {
    if (page.itemIds.includes(itemId)) return page;
  }
  return null;
}

/** True when every page before `pageId` has a passed result (sequential mode). */
export function isPageUnlocked(pages, pageResults, pageId) {
  if (!Array.isArray(pages)) return true;
  const index = pages.findIndex((page) => page.id === pageId);
  if (index <= 0) return true;
  const passed = new Set((pageResults || []).filter((row) => row && row.passed).map((row) => row.pageId));
  return pages.slice(0, index).every((page) => passed.has(page.id));
}

/** Index of the first page without a passed result (where the student continues). */
export function currentPageIndex(pages, pageResults) {
  if (!Array.isArray(pages) || pages.length === 0) return 0;
  const passed = new Set((pageResults || []).filter((row) => row && row.passed).map((row) => row.pageId));
  const index = pages.findIndex((page) => !passed.has(page.id));
  return index === -1 ? pages.length - 1 : index;
}

export function defaultSettings() {
  return {
    instantFeedback: true,
    shuffleItems: false,
    showResults: true,
    allowReview: true,
    showAnswers: false,
    warnUnanswered: true,
    timeLimitMinutes: null,
    requireName: true,
    practice: false,
    // Pages (worksheet sections): 'free' = all items visible at once (legacy),
    // 'sequential' = one page at a time, next page unlocks when the current one
    // is submitted and passed (all answered OR >= pageMinPercent correct).
    pagesMode: 'free',
    pageMinPercent: 80,
    // Name-based rejoin: typing the same name again resumes the in-progress
    // attempt (new token for the same participant) instead of starting over.
    nameRejoin: true,
    // Default layout for pages whose own layout is "auto" (editor Split-View toggle).
    defaultPageLayout: 'auto',
    accessibility: { tts: true, starQuestions: true, fontScale: true, lrs: false },
  };
}

/** Coerce arbitrary settings JSON into the canonical shape. */
export function normalizeSettings(settings) {
  const src = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const accessibility =
    src.accessibility && typeof src.accessibility === 'object' && !Array.isArray(src.accessibility)
      ? src.accessibility
      : {};
  let timeLimitMinutes = null;
  if (src.timeLimitMinutes !== null && src.timeLimitMinutes !== undefined && src.timeLimitMinutes !== '') {
    const minutes = Number(src.timeLimitMinutes);
    if (Number.isFinite(minutes) && minutes > 0) timeLimitMinutes = Math.min(600, Math.round(minutes));
  }
  let pageMinPercent = 80;
  if (src.pageMinPercent !== null && src.pageMinPercent !== undefined && src.pageMinPercent !== '') {
    const pct = Number(src.pageMinPercent);
    if (Number.isFinite(pct)) pageMinPercent = Math.min(100, Math.max(0, Math.round(pct)));
  }
  return {
    instantFeedback: typeof src.instantFeedback === 'boolean' ? src.instantFeedback : true,
    shuffleItems: typeof src.shuffleItems === 'boolean' ? src.shuffleItems : false,
    showResults: typeof src.showResults === 'boolean' ? src.showResults : true,
    allowReview: typeof src.allowReview === 'boolean' ? src.allowReview : true,
    showAnswers: typeof src.showAnswers === 'boolean' ? src.showAnswers : false,
    warnUnanswered: typeof src.warnUnanswered === 'boolean' ? src.warnUnanswered : true,
    timeLimitMinutes,
    requireName: typeof src.requireName === 'boolean' ? src.requireName : true,
    practice: typeof src.practice === 'boolean' ? src.practice : false,
    pagesMode: src.pagesMode === 'sequential' ? 'sequential' : 'free',
    pageMinPercent,
    nameRejoin: typeof src.nameRejoin === 'boolean' ? src.nameRejoin : true,
    defaultPageLayout:
      src.defaultPageLayout === 'split' || src.defaultPageLayout === 'single' ? src.defaultPageLayout : 'auto',
    accessibility: {
      tts: typeof accessibility.tts === 'boolean' ? accessibility.tts : true,
      starQuestions: typeof accessibility.starQuestions === 'boolean' ? accessibility.starQuestions : true,
      fontScale: typeof accessibility.fontScale === 'boolean' ? accessibility.fontScale : true,
      lrs: typeof accessibility.lrs === 'boolean' ? accessibility.lrs : false,
    },
  };
}

/** A fresh, empty activity definition. */
export function createDefinition({ template = 'worksheet', locale = 'de', title = '' } = {}) {
  return {
    v: DEFINITION_VERSION,
    template: template === 'quiz' ? 'quiz' : 'worksheet',
    title: typeof title === 'string' ? title : '',
    description: '',
    locale: locale === 'en' ? 'en' : 'de',
    settings: defaultSettings(),
    items: [],
    pages: null,
  };
}

export function emptyDefinition() {
  return createDefinition();
}

/** Fill in every missing field and normalize all items. Returns a new object. */
export function normalizeActivity(definition) {
  const src = definition && typeof definition === 'object' && !Array.isArray(definition) ? definition : {};
  const items = Array.isArray(src.items) ? src.items : [];
  const normalizedItems = items.map((item) => normalizeItem(item));
  return {
    v: DEFINITION_VERSION,
    template: src.template === 'quiz' ? 'quiz' : 'worksheet',
    title: typeof src.title === 'string' ? src.title : '',
    description: typeof src.description === 'string' ? src.description : '',
    locale: src.locale === 'en' ? 'en' : 'de',
    settings: normalizeSettings(src.settings),
    items: normalizedItems,
    pages: normalizePages(src.pages, normalizedItems),
  };
}

function splitItemError(error) {
  const text = String(error || '');
  const index = text.indexOf(': ');
  if (index > 0) return { path: text.slice(0, index), message: text.slice(index + 2) };
  return { path: '', message: text };
}

/**
 * Validate a definition.
 * @returns {{ok: boolean, errors: Array<{path: string, message: string}>}}
 */
export function validateActivity(definition) {
  const errors = [];
  const push = (path, message) => errors.push({ path, message });

  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    return { ok: false, errors: [{ path: '', message: 'Activity definition must be an object' }] };
  }

  const raw = definition;
  const normalized = normalizeActivity(raw);

  if (raw.v !== undefined && raw.v !== DEFINITION_VERSION) {
    push('v', `Unsupported definition version (expected ${DEFINITION_VERSION})`);
  }
  if (raw.template !== undefined && raw.template !== 'quiz' && raw.template !== 'worksheet') {
    push('template', 'template must be "quiz" or "worksheet"');
  }
  if (raw.locale !== undefined && raw.locale !== 'de' && raw.locale !== 'en') {
    push('locale', 'locale must be "de" or "en"');
  }
  if (normalized.title.length > 200) push('title', 'title must be at most 200 characters');
  if (normalized.description.length > 10000) {
    push('description', 'description must be at most 10000 characters');
  }

  const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  if (rawSettings.timeLimitMinutes !== undefined && rawSettings.timeLimitMinutes !== null) {
    const minutes = Number(rawSettings.timeLimitMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
      push('settings.timeLimitMinutes', 'timeLimitMinutes must be null or a number between 1 and 600');
    }
  }
  if (rawSettings.pagesMode !== undefined && rawSettings.pagesMode !== 'free' && rawSettings.pagesMode !== 'sequential') {
    push('settings.pagesMode', 'pagesMode must be "free" or "sequential"');
  }
  if (rawSettings.pageMinPercent !== undefined && rawSettings.pageMinPercent !== null) {
    const pct = Number(rawSettings.pageMinPercent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      push('settings.pageMinPercent', 'pageMinPercent must be a number between 0 and 100');
    }
  }
  for (const key of [
    'instantFeedback',
    'shuffleItems',
    'showResults',
    'allowReview',
    'showAnswers',
    'warnUnanswered',
    'requireName',
    'practice',
    'nameRejoin',
  ]) {
    if (rawSettings[key] !== undefined && typeof rawSettings[key] !== 'boolean') {
      push(`settings.${key}`, `${key} must be a boolean`);
    }
  }

  // Pages: when present, every item must be in exactly one page.
  if (raw.pages !== undefined && raw.pages !== null) {
    if (!Array.isArray(raw.pages)) {
      push('pages', 'pages must be an array or null');
    } else {
      if (raw.pages.length > MAX_PAGES) push('pages', `at most ${MAX_PAGES} pages are allowed`);
      const pageIds = new Set();
      const covered = new Set();
      raw.pages.forEach((page, index) => {
        const src = page && typeof page === 'object' && !Array.isArray(page) ? page : null;
        if (!src) {
          push(`pages[${index}]`, 'page must be an object');
          return;
        }
        if (typeof src.id !== 'string' || !PAGE_ID_RE.test(src.id)) {
          push(`pages[${index}].id`, 'page id must be 1-64 characters (letters, digits, "_" or "-")');
        } else if (pageIds.has(src.id)) {
          push(`pages[${index}].id`, `duplicate page id "${src.id}"`);
        } else {
          pageIds.add(src.id);
        }
        if (src.title !== undefined && typeof src.title !== 'string') {
          push(`pages[${index}].title`, 'title must be a string');
        } else if (typeof src.title === 'string' && src.title.length > 200) {
          push(`pages[${index}].title`, 'title must be at most 200 characters');
        }
        if (src.layout !== undefined && !['auto', 'single', 'split'].includes(src.layout)) {
          push(`pages[${index}].layout`, 'layout must be "auto", "single" or "split"');
        }
        const ids = Array.isArray(src.itemIds) ? src.itemIds : [];
        if (ids.length === 0) push(`pages[${index}].itemIds`, 'a page needs at least one item');
        for (const itemId of ids) {
          if (typeof itemId !== 'string' || !itemId) {
            push(`pages[${index}].itemIds`, 'item ids must be non-empty strings');
          } else if (!normalized.items.some((item) => item.id === itemId)) {
            push(`pages[${index}].itemIds`, `unknown item id "${itemId}"`);
          } else if (covered.has(itemId)) {
            push(`pages[${index}].itemIds`, `item "${itemId}" is in more than one page`);
          } else {
            covered.add(itemId);
          }
        }
      });
      for (const item of normalized.items) {
        if (!covered.has(item.id)) {
          push('pages', `item "${item.id}" is not assigned to any page`);
        }
      }
    }
  }

  const rawItems = raw.items;
  if (rawItems !== undefined && !Array.isArray(rawItems)) {
    push('items', 'items must be an array');
  } else {
    const items = normalized.items;
    if (items.length > MAX_ITEMS) push('items', `an activity supports at most ${MAX_ITEMS} items`);
    const seenIds = new Map();
    items.forEach((item, index) => {
      const duplicateAt = seenIds.get(item.id);
      if (duplicateAt !== undefined) {
        push(`items[${index}].id`, `duplicate item id "${item.id}" (also used by item ${duplicateAt + 1})`);
      } else {
        seenIds.set(item.id, index);
      }
      const module = getType(item.type);
      if (!module) {
        push(`items[${index}].type`, `unknown item type "${item.type}"`);
        return;
      }
      for (const error of module.validateItem(item)) {
        const { path, message } = splitItemError(error);
        push(path ? `items[${index}].${path}` : `items[${index}]`, message);
      }
    });
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Student-safe activity: no answers, hints, rubric, zone radii, feedback.
 * Note: the server additionally re-orders items per assignment settings.
 */
export function sanitizeActivity(definition) {
  const normalized = normalizeActivity(definition);
  return {
    v: DEFINITION_VERSION,
    template: normalized.template,
    title: normalized.title,
    description: normalized.description,
    locale: normalized.locale,
    settings: deepClone(normalized.settings),
    items: normalized.items.map((item) => sanitizeItem(item)),
    // Pages carry no answer material — safe for students.
    pages: normalized.pages ? deepClone(normalized.pages) : null,
  };
}

/** @returns {{itemCount: number, scoreableCount: number, maxScore: number}} */
export function activityStats(definition) {
  const normalized = normalizeActivity(definition);
  let scoreableCount = 0;
  let maxScore = 0;
  for (const item of normalized.items) {
    const module = getType(item.type);
    if (module && isScoreable(module, item)) {
      scoreableCount += 1;
      maxScore += Number(item.points) || 0;
    }
  }
  return {
    itemCount: normalized.items.length,
    scoreableCount,
    maxScore: Math.round(maxScore * 10000) / 10000,
  };
}

function isScoreable(module, item) {
  if (!module || !module.meta) return false;
  if (module.meta.scoreable) return true;
  // text blocks become scoreable when they contain <<gap>> markers — even
  // when points is still 0 (legacy data; normalizeItem defaults 1 pt per gap)
  if (module.type === 'text' && item) {
    return String((item.config && item.config.text) || '').includes('<<');
  }
  return false;
}

/** Item-level scoreable check (used by server helpers and the student player). */
export function itemIsScoreable(item) {
  const module = item && getType(item.type);
  return isScoreable(module, item);
}

/** Palette metadata passthrough (re-exported for convenience). */
export { itemTypeMeta };
