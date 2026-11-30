// Renderer registry for OpenWidgets items.
//
// Every item module under public/render/<type>.js implements the contract from
// docs/CONTRACT.md §6:
//
//   export const type = '<type>';
//   export const label = { en, de };
//   export function mount(container, ctx) => {
//     getResponse(), setResponse(response), setResult(result), focus(), destroy()
//   }
//
// ctx = { item, response, mode: 'student'|'preview'|'review', locale, seed,
//         disabled, showAnswers, answerText, reviewZones, result }
//
// Page-independent: the student player and the teacher app both mount these.
import { registerMessages, t } from '../lib/i18n.js';
import { h, renderRichText } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import { notice, focusRoot } from './_shared.js';

registerMessages({
  de: {
    'item.scaffolds.label': 'Starthilfen',
    'item.scaffolds.show': 'Tipp {n} anzeigen',
    'item.scaffolds.points': 'Pkt.',
  },
  en: {
    'item.scaffolds.label': 'Hints',
    'item.scaffolds.show': 'Show hint {n}',
    'item.scaffolds.points': 'pts',
  },
});

import * as text from './text.js';
import * as multipleChoice from './multiple_choice.js';
import * as shortAnswer from './short_answer.js';
import * as numeric from './numeric.js';
import * as fillBlanks from './fill_blanks.js';
import * as match from './match.js';
import * as ordering from './ordering.js';
import * as pins from './pins.js';
import * as imageBoxes from './image_boxes.js';
import * as longAnswer from './long_answer.js';
import * as hotspot from './hotspot.js';
import * as table from './table.js';
import * as groups from './groups.js';
import * as markSentence from './mark_sentence.js';
import * as audioAnswer from './audio_answer.js';
import * as vocabulary from './vocabulary.js';
import * as hangman from './hangman.js';
import * as crossword from './crossword.js';
import * as writing from './writing.js';

const modules = [text, multipleChoice, shortAnswer, numeric, fillBlanks, match, ordering, pins, imageBoxes, longAnswer, hotspot, table, groups, markSentence, audioAnswer, vocabulary, hangman, crossword, writing];

/** Map<type, rendererModule> — e.g. for palette listings. */
export const renderers = new Map(modules.map((module) => [module.type, module]));

/** All supported item type ids in registry order. */
export function rendererTypes() {
  return Array.from(renderers.keys());
}

/** Renderer module for a type, or null. */
export function getRenderer(type) {
  return renderers.get(String(type === undefined || type === null ? '' : type)) || null;
}

export function isSupportedType(type) {
  return getRenderer(type) !== null;
}

/** Localized human label for an item type ({en, de}), or null. */
export function rendererLabel(type) {
  const module = getRenderer(type);
  return module && module.label ? module.label : null;
}

/**
 * Graceful fallback used for unknown item types (and as an error boundary when
 * a renderer throws on malformed data): the caller gets the same object shape
 * as a real renderer so the page never ends up blank.
 */
function mountFallback(container, ctx, reason) {
  const item = ctx && ctx.item && typeof ctx.item === 'object' ? ctx.item : {};
  const root = h('div.ow-item.ow-item-unknown', {
    dataset: { itemType: String(item.type === undefined ? 'unknown' : item.type) },
  });
  const box = h('div.item-notice.item-notice-warning');
  box.appendChild(h('span.item-notice-icon', { html: icon('warning', { size: 20 }) }));
  box.appendChild(h('span', { text: t('item.unknown_type') }));
  root.appendChild(box);
  root.appendChild(h('p.item-help', { text: t('item.unknown_type_hint') }));
  const stemText = String(item.stem || '').trim();
  if (stemText) {
    const stem = h('div.item-stem');
    renderRichText(stem, stemText);
    root.appendChild(stem);
  }
  if (reason) root.dataset.fallbackReason = String(reason);
  container.replaceChildren(root);
  return {
    getResponse() {
      return {};
    },
    setResponse() {
      /* nothing to restore */
    },
    setResult() {
      /* nothing to mark */
    },
    focus() {
      focusRoot(root);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}

/**
 * Scaffolding scaffolds (Starthilfen): when the item carries scaffolds and the pupil
 * is actively answering (student mode, not disabled/review), render a hint bar
 * above the item. Revealing a hint records its id in the response
 * (`scaffoldsUsed`) so the server deducts the configured penalty in scoreItem().
 */
function withHintBar(container, ctx, instance) {
  const item = ctx && ctx.item && typeof ctx.item === 'object' ? ctx.item : {};
  const scaffolds = Array.isArray(item.scaffolds) ? item.scaffolds.filter((x) => x && x.text) : [];
  const interactive = ctx.mode !== 'preview' && ctx.mode !== 'review' && ctx.disabled !== true;
  if (!scaffolds.length || !interactive || !instance || typeof instance.getResponse !== 'function') {
    return instance;
  }
  const used = new Set();
  const bar = h('div.item-scaffolds');
  bar.setAttribute('aria-label', t('item.scaffolds.label'));
  const revealRow = h('div.item-scaffolds-revealed');
  scaffolds.forEach((hint, index) => {
    const penaltyLabel = Number(hint.penalty) > 0 ? ` (-${hint.penalty} ${t('item.scaffolds.points')})` : '';
    const btn = h(
      'button.btn.btn-sm.btn-secondary.item-hint-btn',
      { type: 'button' },
      h('span', { html: icon('lightbulb', { size: 15 }) }),
      ` ${t('item.scaffolds.show', { n: index + 1 })}${penaltyLabel}`,
    );
    const revealed = h('p.item-hint-text', { hidden: true, text: hint.text });
    btn.addEventListener('click', () => {
      if (used.has(hint.id)) return;
      used.add(hint.id);
      btn.disabled = true;
      revealed.hidden = false;
    });
    bar.appendChild(btn);
    revealRow.appendChild(revealed);
  });
  bar.appendChild(revealRow);
  container.prepend(bar);
  // restore already-revealed scaffolds from a saved response
  const saved = Array.isArray(ctx.response && ctx.response.scaffoldsUsed) ? ctx.response.scaffoldsUsed : [];
  for (const id of saved) {
    if (used.has(id)) continue;
    used.add(id);
  }
  if (saved.length) {
    bar.querySelectorAll('.item-hint-btn').forEach((btn, index) => {
      if (used.has(scaffolds[index] && scaffolds[index].id)) btn.disabled = true;
    });
    scaffolds.forEach((hint, index) => {
      if (used.has(hint.id)) {
        const node = revealRow.children[index];
        if (node) node.hidden = false;
      }
    });
  }
  const baseGetResponse = instance.getResponse.bind(instance);
  const baseSetResponse = typeof instance.setResponse === 'function' ? instance.setResponse.bind(instance) : null;
  return {
    ...instance,
    getResponse() {
      const response = baseGetResponse() || {};
      if (used.size) response.scaffoldsUsed = Array.from(used);
      return response;
    },
    setResponse(response) {
      if (baseSetResponse) baseSetResponse(response);
      const ids = Array.isArray(response && response.scaffoldsUsed) ? response.scaffoldsUsed : [];
      for (const id of ids) used.add(id);
      scaffolds.forEach((hint, index) => {
        if (used.has(hint.id)) {
          const btn = bar.querySelectorAll('.item-hint-btn')[index];
          if (btn) btn.disabled = true;
          const node = revealRow.children[index];
          if (node) node.hidden = false;
        }
      });
    },
  };
}

/**
 * Mount the renderer for `ctx.item.type` into `container`.
 * Unknown types and renderer crashes fall back to a visible notice.
 */
export function mountItem(container, ctx = {}) {
  if (!container || typeof container.replaceChildren !== 'function') {
    throw new TypeError('mountItem(container, ctx): container must be a DOM element');
  }
  const module = getRenderer(ctx && ctx.item && ctx.item.type);
  if (!module || typeof module.mount !== 'function') {
    return mountFallback(container, ctx, 'unknown_type');
  }
  try {
    return withHintBar(container, ctx, module.mount(container, ctx));
  } catch (error) {
    if (typeof console !== 'undefined' && console.error) {
      console.error(`[openwidgets] renderer failed for type "${module.type}"`, error);
    }
    return mountFallback(container, ctx, 'renderer_error');
  }
}

/** Contract alias: some callers refer to static rendering as renderItemStatic. */
export const renderItemStatic = mountItem;
