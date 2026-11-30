// Item-type registry. This is the only entry point the server, the authoring UI
// and the student player should use to talk about item types. Everything here
// is pure and safe to import in the browser.
import { shortId } from '../util.js';
import { uniqueId } from './common.js';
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

export const itemTypes = [
  text,
  multipleChoice,
  shortAnswer,
  numeric,
  fillBlanks,
  match,
  ordering,
  pins,
  imageBoxes,
  longAnswer,
  hotspot,
  table,
  groups,
  markSentence,
  audioAnswer,
  vocabulary,
  hangman,
  crossword,
  writing,
];

const byType = new Map(itemTypes.map((module) => [module.type, module]));

export function getType(type) {
  return byType.get(String(type)) || null;
}

/** Palette metadata for the authoring UI / GET /api/capabilities. */
export function itemTypeMeta() {
  return itemTypes.map((module) => ({
    type: module.type,
    label: { en: module.meta.label.en, de: module.meta.label.de },
    scoreable: !!module.meta.scoreable,
    category: module.meta.category || 'assessment',
    defaultPoints: typeof module.defaultPoints === 'function' ? module.defaultPoints() : 1,
  }));
}

export function createItem(type, opts = {}) {
  const module = getType(type);
  if (!module) throw new Error(`Unknown item type: ${type}`);
  return module.createItem(opts || {});
}

const UNKNOWN_RESULT = {
  autoScore: 0,
  maxScore: 0,
  correct: false,
  needsManual: false,
  correctParts: 0,
  totalParts: 0,
  detail: {},
};

function fallbackItem(source) {
  const src = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  const points = Number(src.points);
  return {
    id: typeof src.id === 'string' && src.id.trim() ? src.id.trim() : shortId('it'),
    type: typeof src.type === 'string' && src.type ? src.type : 'text',
    points: Number.isFinite(points) && points >= 0 ? points : 1,
    stem: typeof src.stem === 'string' ? src.stem : '',
    help: typeof src.help === 'string' ? src.help : '',
    media: { type: 'none' },
    config: src.config && typeof src.config === 'object' && !Array.isArray(src.config) ? src.config : {},
    feedback: { correct: '', incorrect: '' },
    scaffolds: [],
  };
}

export function normalizeItem(item) {
  const module = getType(item && item.type);
  if (module) return module.normalizeItem(item);
  return fallbackItem(item);
}

export function validateItem(item) {
  const module = getType(item && item.type);
  if (!module) return [`type: unknown item type "${item && item.type}"`];
  return module.validateItem(item);
}

/**
 * Normalize a raw student response via the type module, but keep the
 * scaffold metadata (`scaffoldsUsed` = revealed hint ids) so scoreItem can
 * deduct the configured penalties. Type-level normalizeResponse would
 * otherwise strip unknown keys.
 */
export function normalizeResponse(item, raw) {
  const module = getType(item && item.type);
  const input = raw === undefined || raw === null ? {} : raw;
  // let the type module validate/normalize (invalid responses must still throw)
  const base = module && typeof module.normalizeResponse === 'function'
    ? module.normalizeResponse(module.normalizeItem(item), input)
    : input;
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  const used = Array.isArray(input && input.scaffoldsUsed)
    ? input.scaffoldsUsed.filter((x) => typeof x === 'string').slice(0, 10)
    : [];
  if (used.length) out.scaffoldsUsed = used;
  return out;
}

/** scoreItem on the normalized response (scaffold penalties included). */
export function scoreResponse(item, raw) {
  return scoreItem(item, normalizeResponse(item, raw));
}

export function scoreItem(item, response) {
  const module = getType(item && item.type);
  if (!module) return { ...UNKNOWN_RESULT };
  try {
    const normalized = module.normalizeItem(item);
    const result = module.score(normalized, response);
    // Scaffolding hints: the pupil revealed scaffolds (response.scaffoldsUsed = [ids]);
    // each revealed hint deducts its penalty from the auto score (floor 0).
    const scaffolds = Array.isArray(normalized.scaffolds) ? normalized.scaffolds : [];
    const usedIds = new Set(Array.isArray(response && response.scaffoldsUsed) ? response.scaffoldsUsed : []);
    const penalty = scaffolds.reduce(
      (sum, hint) => (usedIds.has(hint.id) ? sum + (Number(hint.penalty) || 0) : sum),
      0,
    );
    if (penalty > 0 && result && Number(result.autoScore) > 0) {
      const maxScore = Number(result.maxScore) || Number(normalized.points) || 0;
      const autoScore = Math.max(0, Math.min(Number(result.autoScore) || 0, maxScore) - penalty);
      return {
        ...result,
        autoScore,
        correct: maxScore > 0 ? autoScore >= maxScore - 1e-9 : result.correct,
        detail: { ...(result.detail || {}), scaffoldPenalty: penalty },
      };
    }
    return result;
  } catch {
    return { ...UNKNOWN_RESULT };
  }
}

export function sanitizeItem(item) {
  const module = getType(item && item.type);
  if (!module) {
    const fallback = fallbackItem(item);
    return {
      id: fallback.id,
      type: fallback.type,
      points: fallback.points,
      stem: fallback.stem,
      help: fallback.help,
      media: { ...fallback.media },
      config: {},
    };
  }
  return module.sanitizeItem(item);
}

export function summarizeResponse(item, response) {
  const module = getType(item && item.type);
  if (!module || typeof module.summarizeResponse !== 'function') return '';
  try {
    return module.summarizeResponse(module.normalizeItem(item), response);
  } catch {
    return '';
  }
}

/** Canonical correct response for an item (teacher preview / after submit). */
export function answerKey(item) {
  const module = getType(item && item.type);
  if (!module || typeof module.answerKey !== 'function') return null;
  try {
    return module.answerKey(module.normalizeItem(item));
  } catch {
    return null;
  }
}

/** Human-readable solution lines for the student result screen (showAnswers). */
export function answerText(item) {
  const module = getType(item && item.type);
  if (!module || typeof module.answerText !== 'function') return [];
  try {
    return module.answerText(module.normalizeItem(item));
  } catch {
    return [];
  }
}

/** Post-submit pins solution zones (teacher answer key / review with showAnswers). */
export function answerZones(item) {
  const module = getType(item && item.type);
  if (!module || typeof module.answerZones !== 'function') return null;
  try {
    return module.answerZones(module.normalizeItem(item));
  } catch {
    return null;
  }
}

/**
 * Fresh sub-ids for a copy of an item (activity duplicate / import). The item
 * id itself is regenerated too. Keeps blank keys because they are referenced by
 * the text placeholders.
 */
export function regenerateItemIds(item) {
  const normalized = normalizeItem(item);
  const out = { ...normalized, id: shortId('it') };
  const freshIds = (list, prefix) => {
    const used = new Set();
    return list.map((entry) => {
      let id = shortId(prefix);
      while (used.has(id)) id = shortId(prefix);
      used.add(id);
      return { ...entry, id };
    });
  };
  switch (normalized.type) {
    case 'multiple_choice':
      out.config = { ...normalized.config, choices: freshIds(normalized.config.choices, 'c') };
      break;
    case 'match':
      out.config = { ...normalized.config, pairs: freshIds(normalized.config.pairs, 'p') };
      break;
    case 'ordering':
      out.config = { ...normalized.config, items: freshIds(normalized.config.items, 'i') };
      break;
    case 'pins':
      out.config = { ...normalized.config, zones: freshIds(normalized.config.zones, 'z') };
      break;
    case 'image_boxes':
      out.config = { ...normalized.config, boxes: freshIds(normalized.config.boxes, 'b') };
      break;
    case 'hotspot':
      out.config = { ...normalized.config, zones: freshIds(normalized.config.zones, 'z') };
      break;
    case 'table': {
      const colMap = new Map();
      const columns = freshIds(normalized.config.columns, 'c');
      normalized.config.columns.forEach((oldCol, index) => colMap.set(oldCol.id, columns[index].id));
      const rows = freshIds(normalized.config.rows, 'r').map((row) => {
        const cells = {};
        for (const [oldColId, cell] of Object.entries(row.cells || {})) {
          cells[colMap.get(oldColId) || oldColId] = cell;
        }
        return { ...row, cells };
      });
      out.config = { ...normalized.config, columns, rows };
      break;
    }
    case 'groups': {
      const zoneMap = new Map();
      const zones = freshIds(normalized.config.zones, 'z');
      normalized.config.zones.forEach((oldZone, index) => zoneMap.set(oldZone.id, zones[index].id));
      const items = freshIds(normalized.config.items, 'i').map((entry) => ({ ...entry, zoneId: zoneMap.get(entry.zoneId) || entry.zoneId }));
      out.config = { ...normalized.config, zones, items };
      break;
    }
    case 'vocabulary':
      out.config = { ...normalized.config, entries: freshIds(normalized.config.entries, 'e') };
      break;
    case 'crossword':
      out.config = { ...normalized.config, words: freshIds(normalized.config.words, 'w') };
      break;
    default:
      break;
  }
  return out;
}
