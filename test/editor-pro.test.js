// Editor "Pro" features: per-item level (G/M/E), scaffolding hints with point
// penalty (scaffolds/scaffoldsUsed), defaultPageLayout, and the KI rubric
// prompt/sanitizer. Pure shared-module tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeItem, sanitizeItem, scoreItem, createItem } from '../shared/items/index.js';
import { defaultSettings, normalizeSettings, resolvePageLayout } from '../shared/activity.js';
import { buildRubricPrompt, sanitizeRubric } from '../server/llm/prompts.js';

test('level: normalized, validated, kept in sanitize (student badge)', () => {
  const item = normalizeItem({ id: 'it1', type: 'multiple_choice', level: 'E', config: { choices: [] } });
  assert.equal(item.level, 'E');
  const noLevel = normalizeItem({ id: 'it2', type: 'multiple_choice', level: 'X', config: { choices: [] } });
  assert.equal(noLevel.level, undefined);
  const safe = sanitizeItem(item);
  assert.equal(safe.level, 'E');
});

test('scaffolds: normalized with ids + penalty, kept in sanitize, validated', () => {
  const item = normalizeItem({
    id: 'it1',
    type: 'short_answer',
    scaffolds: [{ text: '  Denk an C… ', penalty: 0.5 }, { text: '', penalty: 1 }, { id: 'h9', text: 'Zweiter', penalty: 99 }],
    config: { accepted: ['chlorophyll'] },
  });
  assert.equal(item.scaffolds.length, 2);
  assert.equal(item.scaffolds[0].penalty, 0.5);
  assert.equal(item.scaffolds[1].id, 'h9');
  assert.equal(item.scaffolds[1].penalty, 10, 'penalty clamped to 10');
  const safe = sanitizeItem(item);
  assert.equal(safe.scaffolds.length, 2, 'scaffolds are student-visible (hint buttons)');
  assert.ok(!JSON.stringify(safe).includes('chlorophyll'), 'answers still stripped');
  const invalid = normalizeItem({ id: 'x', type: 'text', scaffolds: 'nope' });
  assert.deepEqual(invalid.scaffolds, []);
});

test('scoreItem: scaffold penalty deducted when scaffoldsUsed, floor 0, correct recomputed', () => {
  const item = normalizeItem({
    id: 'it1',
    type: 'multiple_choice',
    points: 2,
    scaffolds: [{ id: 'h1', text: 'Tipp', penalty: 0.5 }, { id: 'h2', text: 'Tipp 2', penalty: 1 }],
    config: { choices: [{ id: 'c1', text: 'a', correct: false }, { id: 'c2', text: 'b', correct: true }], multi: false },
  });
  const full = scoreItem(item, { selected: ['c2'] });
  assert.equal(full.autoScore, 2);
  const withHint = scoreItem(item, { selected: ['c2'], scaffoldsUsed: ['h1'] });
  assert.equal(withHint.autoScore, 1.5);
  assert.equal(withHint.correct, false, 'no longer full marks');
  assert.equal(withHint.detail.scaffoldPenalty, 0.5);
  const both = scoreItem(item, { selected: ['c2'], scaffoldsUsed: ['h1', 'h2'] });
  assert.equal(both.autoScore, 0.5);
  const wrongWithHints = scoreItem(item, { selected: ['c1'], scaffoldsUsed: ['h1', 'h2'] });
  assert.equal(wrongWithHints.autoScore, 0, 'floored at 0');
  const noHints = scoreItem(item, { selected: ['c2'], scaffoldsUsed: ['unknown'] });
  assert.equal(noHints.autoScore, 2, 'unknown ids ignored');
});

test('settings: defaultPageLayout + accessibility.lrs defaults and normalize', () => {
  const d = defaultSettings();
  assert.equal(d.defaultPageLayout, 'auto');
  assert.equal(d.accessibility.lrs, false);
  const n = normalizeSettings({ defaultPageLayout: 'split', accessibility: { lrs: true } });
  assert.equal(n.defaultPageLayout, 'split');
  assert.equal(n.accessibility.lrs, true);
  assert.equal(normalizeSettings({ defaultPageLayout: 'weird' }).defaultPageLayout, 'auto');
});

test('resolvePageLayout: settings.defaultPageLayout overrides auto heuristic', () => {
  const items = [
    { id: 't1', type: 'text', points: 0 },
    { id: 'q1', type: 'multiple_choice', points: 1 },
  ];
  const page = { id: 'p1', itemIds: ['t1', 'q1'], layout: 'auto' };
  assert.equal(resolvePageLayout(page, items), 'split', 'auto heuristic: text + task → split');
  assert.equal(resolvePageLayout(page, items, { defaultPageLayout: 'single' }), 'single');
  assert.equal(resolvePageLayout({ id: 'p2', itemIds: ['t1', 'q1'], layout: 'split' }, items, { defaultPageLayout: 'single' }), 'split', 'explicit page layout wins');
});

test('rubric prompt/sanitizer: shape, clamping, empty output rejected', () => {
  const { system, user } = buildRubricPrompt({ locale: 'de', stem: 'Erkläre Photosynthese.', type: 'long_answer', points: 3, level: 'M' });
  assert.match(system, /JSON/);
  assert.match(user, /Photosynthese/);
  const ok = sanitizeRubric({ rubric: [{ label: 'Fachsprache', points: 2, desc: 'Begriffe' }, { label: 'X', points: 99, desc: 'y' }], modelSolution: 'Muster…' }, { points: 3 });
  assert.equal(ok.rubric.length, 2);
  assert.equal(ok.rubric[1].points, 3, 'points clamped to item points');
  assert.equal(ok.modelSolution, 'Muster…');
  assert.throws(() => sanitizeRubric({}, { points: 3 }), /empty rubric/);
  const filtered = sanitizeRubric({ rubric: [{ label: '', desc: '' }, { label: 'ok', points: 1, desc: 'd' }] });
  assert.equal(filtered.rubric.length, 1, 'empty criteria dropped');
});
