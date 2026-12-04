// Unit tests for shared/unit5-content.js — the three Unit 5 ("This is our band")
// worksheets — plus the vocabulary `sample` option (random per-pupil check-up).

import test from 'node:test';

import assert from 'node:assert/strict';

import { validateActivity } from '../shared/activity.js';
import { createItem } from '../shared/items/index.js';
import { normalizeItem, sanitizeItem, validateItem } from '../shared/items/vocabulary.js';

import {
  ALL_WORDS,
  BATCH_A,
  BATCH_B,
  BATCH_C,
  UNIT5_TITLE,
  buildUnit5Worksheets,
} from '../shared/unit5-content.js';

test('unit 5 exposes three story worksheets that all validate', () => {
  const { title, worksheets } = buildUnit5Worksheets();
  assert.equal(title, UNIT5_TITLE);
  assert.equal(worksheets.length, 3);
  for (const worksheet of worksheets) {
    const check = validateActivity(worksheet);
    assert.ok(check.ok, check.errors.map((error) => `${error.path}: ${error.message}`).join('; '));
    assert.equal(worksheet.template, 'worksheet');
    assert.equal(worksheet.settings.pagesMode, 'sequential');
    assert.equal(worksheet.settings.showAnswers, false);
    assert.equal(worksheet.settings.instantFeedback, true);
    assert.ok(worksheet.pages.length >= 5, 'multi-page');
    const itemIds = new Set(worksheet.items.map((item) => item.id));
    for (const pg of worksheet.pages) {
      assert.ok(pg.itemIds.length >= 1);
      for (const id of pg.itemIds) assert.ok(itemIds.has(id), `page ${pg.id} references missing item ${id}`);
    }
    const referenced = new Set(worksheet.pages.flatMap((pg) => pg.itemIds));
    for (const item of worksheet.items) assert.ok(referenced.has(item.id), `item ${item.id} is not on any page`);
  }
});

test('every worksheet starts with flashcards of its batch', () => {
  const { worksheets } = buildUnit5Worksheets();
  const batches = [BATCH_A, BATCH_B, BATCH_C];
  worksheets.forEach((worksheet, index) => {
    const firstPage = worksheet.pages[0];
    const firstItem = worksheet.items.find((item) => item.id === firstPage.itemIds[0]);
    assert.equal(firstItem.type, 'vocabulary');
    assert.equal(firstItem.config.mode, 'flashcards');
    const terms = new Set(firstItem.config.entries.map((entry) => entry.term));
    for (const entry of batches[index]) assert.ok(terms.has(entry.term), `flashcards miss ${entry.term}`);
  });
});

test('the pure translation task sits before every Tippen (input fill) and MC item', () => {
  const { worksheets } = buildUnit5Worksheets();
  worksheets.forEach((worksheet) => {
    const pageIndexOf = (itemId) => worksheet.pages.findIndex((pg) => pg.itemIds.includes(itemId));
    const translationItems = worksheet.items.filter(
      (item) => item.type === 'vocabulary' && (item.config.mode === 'translate' || item.config.mode === 'spell') && item.config.sample === 0,
    );
    assert.equal(translationItems.length, 1, `"${worksheet.title}" must have exactly one full-batch translation task`);
    const tPage = pageIndexOf(translationItems[0].id);
    assert.ok(tPage >= 1, 'translation task is not on the flashcards page');
    for (const item of worksheet.items) {
      const isTippen = item.type === 'fill_blanks' && item.config.mode === 'input';
      const isMc = item.type === 'multiple_choice';
      if (isTippen || isMc) {
        assert.ok(tPage < pageIndexOf(item.id), `${translationItems[0].id} (pg ${tPage + 1}) must come before ${item.id} (pg ${pageIndexOf(item.id) + 1})`);
      }
    }
    // the translation task covers the whole batch, not a sample
    assert.equal(translationItems[0].config.sample, 0);
  });
});

test('every worksheet has an emoji-matching task and a diverse mix of types', () => {
  const { worksheets } = buildUnit5Worksheets();
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const worksheet of worksheets) {
    const types = new Set(worksheet.items.map((item) => item.type));
    for (const required of ['vocabulary', 'match', 'fill_blanks', 'hangman']) {
      assert.ok(types.has(required), `"${worksheet.title}" misses type ${required}`);
    }
    const emojiItems = worksheet.items.filter(
      (item) => item.type === 'match' && item.config.pairs.some((p) => emojiRe.test(p.left.text || '')),
    );
    assert.equal(emojiItems.length, 1, `"${worksheet.title}" must have exactly one emoji-match item`);
    assert.ok(emojiItems[0].config.pairs.length >= 8, 'emoji match has at least 8 pairs');
    for (const pair of emojiItems[0].config.pairs) {
      assert.ok(emojiRe.test(pair.left.text), `left side "${pair.left.text}" must be an emoji`);
      assert.ok(!emojiRe.test(pair.right.text), `right side "${pair.right.text}" must be the word`);
    }
  }
});

test('every worksheet ends with a random, case-sensitive vocabulary check', () => {
  const { worksheets } = buildUnit5Worksheets();
  const expectedSamples = [10, 10, 15];
  worksheets.forEach((worksheet, index) => {
    const lastPage = worksheet.pages[worksheet.pages.length - 1];
    const checkItems = lastPage.itemIds
      .map((id) => worksheet.items.find((item) => item.id === id))
      .filter((item) => item.type === 'vocabulary' && item.config.sample > 0);
    assert.equal(checkItems.length, 1, 'exactly one sampled vocabulary item on the last page');
    assert.equal(checkItems[0].config.sample, expectedSamples[index]);
    assert.equal(checkItems[0].config.caseSensitive, true);
  });
  // WS3 checks across ALL words of the unit
  const lastWs = worksheets[2];
  const lastCheck = lastWs.items.find((item) => item.type === 'vocabulary' && item.config.sample > 0);
  assert.equal(lastCheck.config.entries.length, ALL_WORDS.length);
});

test('batches are disjoint and cover all 49 words', () => {
  const seen = new Set();
  for (const batch of [BATCH_A, BATCH_B, BATCH_C]) {
    for (const entry of batch) {
      assert.ok(!seen.has(entry.term), `duplicate word ${entry.term}`);
      seen.add(entry.term);
      assert.ok(entry.term.trim().length > 0);
      assert.ok(entry.translation.trim().length > 0);
    }
  }
  assert.equal(ALL_WORDS.length, 49);
  assert.equal(seen.size, ALL_WORDS.length);
});

test('spelling is enforced where pupils type words', () => {
  const { worksheets } = buildUnit5Worksheets();
  for (const worksheet of worksheets) {
    for (const item of worksheet.items) {
      if (item.type === 'fill_blanks' && item.config.mode === 'input') {
        assert.equal(item.config.caseSensitive, true, `${item.id} must be case sensitive`);
      }
      if (item.type === 'vocabulary' && item.config.mode === 'spell') {
        assert.equal(item.config.caseSensitive, true, `${item.id} spell mode must be case sensitive`);
      }
    }
  }
});

// --- vocabulary sample option -------------------------------------------------

function vocabItem(sample) {
  const item = createItem('vocabulary', { id: 'v1', points: 5 });
  item.config = {
    mode: 'translate',
    direction: 'both',
    shuffle: true,
    caseSensitive: true,
    sample,
    entries: [{ id: 'e1', term: 'band', translation: 'Band', alternatives: [], example: '', imageAssetId: '', audioAssetId: '' }],
  };
  return item;
}

test('normalizeItem clamps sample into 0..50', () => {
  assert.equal(normalizeItem(vocabItem(-5)).config.sample, 0);
  assert.equal(normalizeItem(vocabItem(500)).config.sample, 50);
  assert.equal(normalizeItem(vocabItem(12)).config.sample, 12);
  assert.equal(normalizeItem(vocabItem(undefined)).config.sample, 0);
});

test('validateItem accepts sample 0 or 1..50 and rejects the rest', () => {
  assert.equal(validateItem(vocabItem(0)).length, 0);
  assert.equal(validateItem(vocabItem(1)).length, 0);
  assert.equal(validateItem(vocabItem(50)).length, 0);
  assert.ok(validateItem(vocabItem(51)).some((e) => e.includes('config.sample')));
  assert.ok(validateItem(vocabItem(2.5)).some((e) => e.includes('config.sample')));
  assert.ok(validateItem(vocabItem('10')).some((e) => e.includes('config.sample')));
});

test('sanitize keeps the sample setting', () => {
  const sanitized = sanitizeItem(vocabItem(15));
  assert.equal(sanitized.config.sample, 15);
  assert.equal(sanitizeItem(vocabItem(0)).config.sample, 0);
});

// --- flashcard deck timer -----------------------------------------------------

function flashItem(timerMinutes) {
  const item = createItem('vocabulary', { id: 'v1', points: 3 });
  item.config = {
    mode: 'flashcards',
    direction: 'both',
    shuffle: true,
    caseSensitive: false,
    sample: 0,
    timerMinutes,
    entries: [{ id: 'e1', term: 'house', translation: 'Haus', alternatives: [], example: '', imageAssetId: '', audioAssetId: '' }],
  };
  return item;
}

test('normalizeItem defaults the flashcard timer to 5 minutes and clamps 1..60', () => {
  assert.equal(normalizeItem(flashItem(undefined)).config.timerMinutes, 5);
  assert.equal(normalizeItem(flashItem(0)).config.timerMinutes, 1);
  assert.equal(normalizeItem(flashItem(999)).config.timerMinutes, 60);
  assert.equal(normalizeItem(flashItem(7)).config.timerMinutes, 7);
});

test('validateItem accepts timerMinutes 1..60 and rejects the rest', () => {
  assert.equal(validateItem(flashItem(5)).length, 0);
  assert.equal(validateItem(flashItem(1)).length, 0);
  assert.equal(validateItem(flashItem(60)).length, 0);
  assert.ok(validateItem(flashItem(0)).some((e) => e.includes('config.timerMinutes')));
  assert.ok(validateItem(flashItem(61)).some((e) => e.includes('config.timerMinutes')));
  assert.ok(validateItem(flashItem(2.5)).some((e) => e.includes('config.timerMinutes')));
  assert.ok(validateItem(flashItem('5')).some((e) => e.includes('config.timerMinutes')));
});

test('sanitize keeps the flashcard timer for the student payload', () => {
  assert.equal(sanitizeItem(flashItem(5)).config.timerMinutes, 5);
  assert.equal(sanitizeItem(flashItem(12)).config.timerMinutes, 12);
});
