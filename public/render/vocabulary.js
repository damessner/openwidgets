// Vocabulary trainer renderer: flashcards (self-rated, unknown cards repeat
// once at the end) or typed modes (translate / listen / example). The student
// payload is already sanitized per mode — the answer side is not present here.
import { registerMessages, t } from '../lib/i18n.js';
import { h, clear } from '../lib/dom.js';
import { icon } from '../lib/icons.js';
import {
  normalizeCtx,
  isReadOnly,
  itemRoot,
  stemBlock,
  helpBlock,
  notice,
  shuffled,
  createResultRegion,
  applyResult,
  solutionBlock,
  focusFirst,
  focusRoot,
  liveRegion,
  announce,
} from './_shared.js';

export const type = 'vocabulary';
export const label = { en: 'Vocabulary trainer', de: 'Vokabeln' };

registerMessages({
  de: {
    'item.vocab.legend': 'Vokabeln',
    'item.vocab.flip': 'Umdrehen',
    'item.vocab.known': 'Gewusst',
    'item.vocab.unknown': 'Nicht gewusst',
    'item.vocab.next': 'Weiter',
    'item.vocab.progress': 'Karte {n} von {total}',
    'item.vocab.done': 'Fertig — {known} von {total} gewusst',
    'item.vocab.play': 'Abspielen',
    'item.vocab.answer_ph': 'Deine Antwort …',
    'item.vocab.example_prompt': 'Ergänze das fehlende Wort:',
    'item.vocab.no_audio': 'Kein Audio hinterlegt.',
    'item.vocab.review_rating_known': 'gewusst',
    'item.vocab.review_rating_unknown': 'nicht gewusst',
    'item.vocab.review_rating_none': 'nicht bewertet',
    'item.vocab.check': 'Prüfen',
    'item.vocab.correct': 'Richtig!',
    'item.vocab.incorrect': 'Nicht richtig — nochmal versuchen oder weiter.',
    'item.vocab.next_btn': 'Weiter →',
    'item.vocab.streak': 'Serie {n}',
    'item.vocab.trainer_done': 'Geschafft: {correct} von {total} richtig · beste Serie {best}',
    'item.vocab.reveal_ph': 'Antwort eingeben …',
    'item.vocab.tap_flip': 'Antippen zum Umdrehen',
    'item.vocab.swipe_hint': 'Dann wischen: ← gewusst · → noch nicht gewusst',
    'item.vocab.hint_known': '← gewusst',
    'item.vocab.hint_unknown': 'noch nicht →',
    'item.vocab.time_up': 'Zeit um!',
  },
  en: {
    'item.vocab.legend': 'Vocabulary',
    'item.vocab.flip': 'Flip',
    'item.vocab.known': 'Known',
    'item.vocab.unknown': 'Not known',
    'item.vocab.next': 'Next',
    'item.vocab.progress': 'Card {n} of {total}',
    'item.vocab.done': 'Done — {known} of {total} known',
    'item.vocab.play': 'Play',
    'item.vocab.answer_ph': 'Your answer …',
    'item.vocab.example_prompt': 'Fill in the missing word:',
    'item.vocab.no_audio': 'No audio available.',
    'item.vocab.review_rating_known': 'known',
    'item.vocab.review_rating_unknown': 'not known',
    'item.vocab.review_rating_none': 'not rated',
    'item.vocab.check': 'Check',
    'item.vocab.correct': 'Correct!',
    'item.vocab.incorrect': 'Not quite — try again or continue.',
    'item.vocab.next_btn': 'Next →',
    'item.vocab.streak': 'Streak {n}',
    'item.vocab.trainer_done': 'Done: {correct} of {total} correct · best streak {best}',
    'item.vocab.reveal_ph': 'Type your answer …',
    'item.vocab.tap_flip': 'Tap to flip',
    'item.vocab.swipe_hint': 'Then swipe: ← known · → not yet',
    'item.vocab.hint_known': '← known',
    'item.vocab.hint_unknown': 'not yet →',
    'item.vocab.time_up': 'Time is up!',
  },
});

function assetUrlOf(ref) {
  if (!ref) return null;
  if (typeof ref === 'string') return `/assets/${encodeURIComponent(ref)}/${encodeURIComponent(ref)}`;
  if (typeof ref.url === 'string' && ref.url) return ref.url;
  if (ref.assetId) {
    const id = encodeURIComponent(String(ref.assetId));
    return `/assets/${id}/${id}`;
  }
  return null;
}

function entriesOf(config) {
  return Array.isArray(config.entries) ? config.entries.filter((e) => e && typeof e === 'object' && e.id != null) : [];
}

function entryDirection(config, index) {
  if (config.direction !== 'both') return config.direction;
  return index % 2 === 0 ? 'term_to_translation' : 'translation_to_term';
}

function promptTextOf(config, entry, index) {
  const dir = entryDirection(config, index);
  if (config.mode === 'example') return entry.example || '';
  if (dir === 'translation_to_term') return entry.translation || '';
  return entry.term || '';
}

function answerTextOf(entry) {
  return entry.translation || entry.term || '';
}

export function mount(container, rawCtx) {
  const ctx = normalizeCtx(rawCtx);
  const item = ctx.item;
  const config = item.config && typeof item.config === 'object' ? item.config : {};
  const readonly = isReadOnly(ctx);
  const mode = config.mode === 'flashcards' ? 'flashcards' : 'typed';
  let entries = entriesOf(config);
  // Optional random subset per pupil (vocabulary check-up): config.sample is
  // drawn with the per-pupil seed (assignment:participant:item), so every pupil
  // gets a different random selection. Not applied in match mode (its terms
  // list is precomputed for all entries in sanitize).
  const sample = Math.max(0, Math.min(50, Number(config.sample) || 0));
  if (sample > 0 && sample < entries.length && config.mode !== 'match') {
    entries = shuffled(entries, ctx, 'vocab-sample').slice(0, sample);
  }
  const order = config.shuffle === false ? entries.map((e, i) => i) : shuffled(entries.map((e, i) => i), ctx, 'vocab');

  const root = itemRoot(type, ctx);
  const stem = stemBlock(item);
  if (stem) root.appendChild(stem);
  const help = helpBlock(item);
  if (help) root.appendChild(help);
  if (entries.length === 0) root.appendChild(notice(t('item.vocab.legend'), 'warning'));

  const live = liveRegion();
  const resultRegion = createResultRegion();

  // ---------------------------------------------------------------------
  // Flashcards mode
  // ---------------------------------------------------------------------
  if (mode === 'flashcards') {
    const ratings = {}; // entryId -> 'known' | 'unknown'
    const queue = [...order];
    const repeated = new Set();
    let cursor = 0;
    let flipped = false;
    let timedOut = false;

    // Deck timer on top (config.timerMinutes, default 5): the pupil has that
    // long to get through as many cards as possible.
    const timerMinutes = Math.max(1, Math.min(60, Math.round(Number(config.timerMinutes) || 5)));
    const timerMs = timerMinutes * 60000;
    let deadline = null;
    let timerId = null;

    const stage = h('div.item-vocab-flashcards');
    const headerRow = h('div.item-vocab-flash-header');
    const timerChip = h('span.item-vocab-timer', { role: 'timer' });
    const progress = h('p.item-vocab-progress.small.muted');
    const timerBar = h('div.item-vocab-timer-track');
    const timerBarFill = h('i');
    timerBar.appendChild(timerBarFill);
    headerRow.append(timerChip, progress);
    const cardWrap = h('div.item-vocab-card-wrap');
    const hintKnown = h('span.item-vocab-swipe-hint.left', { 'aria-hidden': 'true' }, t('item.vocab.hint_known'));
    const hintUnknown = h('span.item-vocab-swipe-hint.right', { 'aria-hidden': 'true' }, t('item.vocab.hint_unknown'));
    const card = h('div.item-vocab-card', { role: 'button', tabindex: '0', 'aria-label': t('item.vocab.tap_flip') });
    const cardSide = h('div.item-vocab-card-side');
    const cardMedia = h('div.item-vocab-card-media');
    const tapHint = h('p.item-vocab-tap-hint.small.muted', { text: t('item.vocab.tap_flip') + ' · ' + t('item.vocab.swipe_hint') });
    const flipBtn = h('button.btn.btn-secondary', { type: 'button' }, t('item.vocab.flip'));
    const knownBtn = h('button.btn.btn-success', { type: 'button' }, '✓ ' + t('item.vocab.known'));
    const unknownBtn = h('button.btn.btn-danger', { type: 'button' }, '✗ ' + t('item.vocab.unknown'));
    const ratingRow = h('div.row.gap-2.mt-2', { hidden: true }, knownBtn, unknownBtn);
    const doneBox = h('div.item-vocab-done', { hidden: true });
    cardWrap.append(hintKnown, hintUnknown, card);
    stage.append(headerRow, timerBar, cardWrap, tapHint, h('div.row.gap-2.mt-2', flipBtn), ratingRow, doneBox);
    root.appendChild(stage);

    function currentEntry() {
      const idx = queue[cursor];
      return idx === undefined ? null : entries[idx];
    }

    function fmtClock(ms) {
      const s = Math.max(0, Math.ceil(ms / 1000));
      return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function startTimer() {
      if (readonly || timerId) return;
      deadline = Date.now() + timerMs;
      timerChip.textContent = '⏱ ' + fmtClock(timerMs);
      timerChip.classList.remove('is-low');
      timerBarFill.style.width = '100%';
      timerId = setInterval(() => {
        const left = deadline - Date.now();
        timerChip.textContent = '⏱ ' + fmtClock(left);
        timerBarFill.style.width = Math.max(0, (left / timerMs) * 100) + '%';
        timerChip.classList.toggle('is-low', left <= 60000);
        if (left <= 0) timeUp();
      }, 250);
    }

    function stopTimer() {
      if (timerId) clearInterval(timerId);
      timerId = null;
    }

    function timeUp() {
      stopTimer();
      timedOut = true;
      flipped = false;
      cursor = queue.length; // renderCard() switches to the done state
      announce(live, t('item.vocab.time_up'));
      renderCard();
    }

    function renderCard() {
      const entry = currentEntry();
      clear(card);
      cardMedia.replaceChildren();
      if (!entry) {
        stopTimer();
        const known = Object.values(ratings).filter((v) => v === 'known').length;
        stage.classList.add('is-done');
        doneBox.hidden = false;
        doneBox.textContent = (timedOut ? t('item.vocab.time_up') + ' ' : '') + t('item.vocab.done', { known: String(known), total: String(entries.length) });
        progress.textContent = '';
        timerChip.textContent = '⏱ ' + fmtClock(0);
        flipBtn.hidden = true;
        ratingRow.hidden = true;
        tapHint.hidden = true;
        cardWrap.hidden = true;
        return;
      }
      // Flashcards always start on the GERMAN side (translation); tapping the
      // card flips it to the ENGLISH term.
      const frontText = entry.translation || entry.term || '';
      const backText = entry.term || entry.translation || '';
      const text = flipped ? backText : frontText;
      cardSide.textContent = text || '—';
      cardSide.classList.toggle('is-answer', flipped);
      card.setAttribute('aria-label', flipped ? backText : frontText);
      card.append(cardMedia, cardSide);
      const imgUrl = assetUrlOf(entry.imageAssetId);
      if (imgUrl) cardMedia.appendChild(h('img.item-vocab-img', { src: imgUrl, alt: '' }));
      const audioUrl = assetUrlOf(entry.audioAssetId);
      if (audioUrl && !flipped) {
        cardMedia.appendChild(h('audio.item-vocab-audio', { controls: true, preload: 'metadata', src: audioUrl }));
      }
      progress.textContent = t('item.vocab.progress', { n: String(cursor + 1), total: String(queue.length) });
      flipBtn.hidden = readonly || flipped;
      ratingRow.hidden = readonly || !flipped;
      tapHint.hidden = readonly;
      announce(live, progress.textContent + ' ' + text);
    }

    function advance(rating) {
      const entry = currentEntry();
      if (entry && rating) {
        ratings[entry.id] = rating;
        if (rating === 'unknown' && !repeated.has(entry.id) && cursor === queue.length - 1) {
          repeated.add(entry.id);
          queue.push(queue[cursor]); // re-queue once at the end
        }
      }
      flipped = false;
      cursor += 1;
      renderCard();
    }

    // Tap/click on the card flips it (German -> English and back).
    let suppressTap = false;
    cardWrap.addEventListener('click', (ev) => {
      if (suppressTap) { suppressTap = false; return; }
      if (ev.target.closest('button, audio, a, input, select')) return;
      if (readonly || !currentEntry()) return;
      flipped = !flipped;
      renderCard();
    });
    cardWrap.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && !readonly && currentEntry()) {
        ev.preventDefault();
        flipped = !flipped;
        renderCard();
      }
    });

    // Swipe left = "I know it", swipe right = "I don't know yet" (after flip).
    let drag = null;
    cardWrap.addEventListener('pointerdown', (ev) => {
      if (readonly || !currentEntry()) return;
      if (ev.target.closest('button, audio, a, input, select')) return;
      drag = { startX: ev.clientX, dx: 0, id: ev.pointerId };
      try { cardWrap.setPointerCapture(ev.pointerId); } catch { /* iOS can throw InvalidPointerId — bubbling still works */ }
      cardWrap.style.touchAction = 'none'; // keep iOS from scrolling/cancelling mid-swipe
      card.classList.add('is-dragging');
    });
    cardWrap.addEventListener('pointermove', (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      drag.dx = ev.clientX - drag.startX;
      card.style.transform = 'translateX(' + drag.dx + 'px) rotate(' + drag.dx / 25 + 'deg)';
      hintKnown.style.opacity = String(Math.min(1, Math.max(0, -drag.dx / 70)));
      hintUnknown.style.opacity = String(Math.min(1, Math.max(0, drag.dx / 70)));
    });
    function endDrag(commit) {
      if (!drag) return;
      const dx = drag.dx;
      drag = null;
      card.classList.remove('is-dragging');
      cardWrap.style.touchAction = '';
      suppressTap = Math.abs(dx) >= 10;
      hintKnown.style.opacity = '0';
      hintUnknown.style.opacity = '0';
      if (commit && Math.abs(dx) >= 70) { // swipe works with or without flip
        const rating = dx < 0 ? 'known' : 'unknown';
        card.style.transition = 'transform .18s ease-in';
        card.style.transform = 'translateX(' + (dx < 0 ? '-' : '') + '120%) rotate(' + (dx < 0 ? -14 : 14) + 'deg)';
        setTimeout(() => {
          card.style.transition = '';
          card.style.transform = '';
          advance(rating);
        }, 180);
      } else {
        card.style.transform = '';
      }
    }
    cardWrap.addEventListener('pointerup', () => endDrag(true));
    cardWrap.addEventListener('pointercancel', () => endDrag(false));

    flipBtn.addEventListener('click', () => {
      flipped = true;
      renderCard();
    });
    knownBtn.addEventListener('click', () => advance('known'));
    unknownBtn.addEventListener('click', () => advance('unknown'));

    function setResponse(response) {
      stopTimer();
      const given = response && response.ratings && typeof response.ratings === 'object' ? response.ratings : {};
      for (const key of Object.keys(ratings)) delete ratings[key];
      for (const entry of entries) {
        if (given[entry.id] === 'known' || given[entry.id] === 'unknown') ratings[entry.id] = given[entry.id];
      }
      cursor = 0;
      flipped = false;
      timedOut = false;
      if (readonly) {
        // review: list all cards with their rating
        stopTimer();
        headerRow.hidden = true;
        timerBar.hidden = true;
        clear(stage);
        const list = h('div.item-vocab-review-list');
        for (const index of order) {
          const entry = entries[index];
          const rating = ratings[entry.id];
          list.appendChild(
            h(
              'div.item-vocab-review-row',
              h('span.item-vocab-review-term', { text: entry.term || '—' }),
              h('span.muted', { text: '→' }),
              h('span.item-vocab-review-translation', { text: entry.translation || '—' }),
              h(
                'span.badge',
                { class: rating === 'known' ? 'badge-success' : rating === 'unknown' ? 'badge-danger' : 'badge-info' },
                t(
                  rating === 'known'
                    ? 'item.vocab.review_rating_known'
                    : rating === 'unknown'
                      ? 'item.vocab.review_rating_unknown'
                      : 'item.vocab.review_rating_none',
                ),
              ),
            ),
          );
        }
        stage.appendChild(list);
      } else {
        headerRow.hidden = false;
        timerBar.hidden = false;
        renderCard();
        startTimer();
      }
    }

    setResponse(ctx.response);
    root.appendChild(live);
    root.appendChild(resultRegion);
    if (ctx.result) applyResult(root, resultRegion, ctx.result);
    const keyBlock = solutionBlock(item, ctx);
    if (keyBlock) root.appendChild(keyBlock);
    container.replaceChildren(root);

    return {
      getResponse() {
        return { ratings: { ...ratings } };
      },
      setResponse,
      setResult(result) {
        applyResult(root, resultRegion, result);
      },
      focus() {
        focusFirst(root, 'button:enabled, input:enabled') || focusRoot(root);
      },
      destroy() {
        stopTimer();
        container.replaceChildren();
      },
    };
  }

  // ---------------------------------------------------------------------
  // Match mode: images with a term dropdown each ("Bilder ↔ Vokabeln")
  // ---------------------------------------------------------------------
  if (config.mode === 'match') {
    const images = entriesOf(config); // sanitized: [{ id, imageAssetId }]
    const terms = Array.isArray(config.terms) ? config.terms.map(String) : [];
    const matches = {}; // entryId -> term text
    const slots = new Map();

    const wrap = h('div.item-vocab-match');
    if (images.length === 0 || terms.length === 0) {
      wrap.appendChild(h('p.small.muted', { text: '—' }));
    }
    const list = h('div.item-vocab-match-list');
    const imgOrder = config.shuffle === false ? images.map((e, i) => i) : shuffled(images.map((e, i) => i), ctx, 'vocab-match');
    for (const index of imgOrder) {
      const imageEntry = images[index];
      const row = h('div.item-vocab-match-row', { dataset: { entryId: String(imageEntry.id) } });
      const imgUrl = assetUrlOf(imageEntry.imageAssetId);
      const imgBox = h('div.item-vocab-match-img', imgUrl ? h('img', { src: imgUrl, alt: '' }) : h('span.muted', { text: '?' }));
      const select = h('select.select.item-vocab-match-select', {
        'aria-label': t('item.vocab.legend'),
        disabled: readonly || undefined,
      });
      select.appendChild(h('option', { value: '' }, '—'));
      for (const term of terms) select.appendChild(h('option', { value: term }, term));
      select.addEventListener('change', () => {
        matches[imageEntry.id] = select.value;
      });
      row.append(imgBox, select);
      list.appendChild(row);
      slots.set(imageEntry.id, { row, select });
    }
    wrap.appendChild(list);
    root.appendChild(wrap);

    function setResponse(response) {
      const given = response && response.matches && typeof response.matches === 'object' ? response.matches : {};
      for (const key of Object.keys(matches)) delete matches[key];
      for (const imageEntry of images) {
        const value = typeof given[imageEntry.id] === 'string' ? given[imageEntry.id] : '';
        matches[imageEntry.id] = value;
        const slot = slots.get(imageEntry.id);
        if (slot) slot.select.value = value;
      }
    }

    function setResult(result) {
      applyResult(root, resultRegion, result);
      const detail = result && result.detail && typeof result.detail === 'object' ? result.detail : {};
      const perEntry = detail.matches && typeof detail.matches === 'object' ? detail.matches : {};
      for (const imageEntry of images) {
        const slot = slots.get(imageEntry.id);
        if (!slot) continue;
        const info = perEntry[imageEntry.id];
        slot.row.classList.toggle('is-correct', !!(info && info.correct));
        slot.row.classList.toggle('is-incorrect', !!(info && info.correct === false));
      }
    }

    setResponse(ctx.response);
    root.appendChild(live);
    root.appendChild(resultRegion);
    if (ctx.result) setResult(ctx.result);
    const keyBlock = solutionBlock(item, ctx);
    if (keyBlock) root.appendChild(keyBlock);
    container.replaceChildren(root);

    return {
      getResponse() {
        return { matches: { ...matches } };
      },
      setResponse,
      setResult,
      focus() {
        if (!focusFirst(root, 'select:enabled')) focusRoot(root);
      },
      destroy() {
        container.replaceChildren();
      },
    };
  }

  // ---------------------------------------------------------------------
  // Trainer modes (quiz / spell): one entry at a time, instant server-checked
  // feedback via ctx.checkEntry(entryId, answers) -> { correct, given } | null,
  // streak counter + progress bar. Response model identical to typed modes.
  // ---------------------------------------------------------------------
  if (config.mode === 'quiz' || config.mode === 'spell') {
    const isSpell = config.mode === 'spell';
    const answers = {}; // entryId -> string
    const results = {}; // entryId -> { correct, given }
    let cursor = 0;
    let streak = 0;
    let bestStreak = 0;
    let busy = false;

    const stage = h('div.item-vocab-trainer');
    const bar = h('div.progress.item-vocab-progressbar', { role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0 });
    const barFill = h('span');
    bar.appendChild(barFill);
    const metaRow = h('div.row.between.wrap.mt-1',
      h('span.small.muted.item-vocab-progress-text'),
      h('span.badge.badge-warning.item-vocab-streak', { hidden: true }),
    );
    const card = h('div.item-vocab-trainer-card');
    const promptMedia = h('div.item-vocab-card-media');
    const promptText = h('div.item-vocab-trainer-prompt');
    const hintLine = h('p.small.muted.mb-1');
    const inputRow = h('div.row.gap-2.mt-2',
      h('input.input.item-vocab-input', {
        type: 'text',
        placeholder: t('item.vocab.reveal_ph'),
        autocomplete: 'off',
        spellcheck: 'false',
        disabled: readonly || undefined,
      }),
      h('button.btn.btn-primary.btn-sm.item-vocab-check', { type: 'button' }, t('item.vocab.check')),
      h('button.btn.btn-secondary.btn-sm.item-vocab-next', { type: 'button', hidden: true }, t('item.vocab.next_btn')),
    );
    const feedback = h('p.item-vocab-feedback.mt-2.mb-0', { role: 'status' });
    const doneBox = h('div.item-vocab-done', { hidden: true });
    card.append(promptMedia, promptText, hintLine, inputRow, feedback);
    stage.append(bar, metaRow, card, doneBox);
    root.appendChild(stage);

    const input = inputRow.querySelector('input');
    const checkBtn = inputRow.querySelector('.item-vocab-check');
    const nextBtn = inputRow.querySelector('.item-vocab-next');
    const progressText = metaRow.querySelector('.item-vocab-progress-text');
    const streakBadge = metaRow.querySelector('.item-vocab-streak');

    function currentEntry() {
      const idx = order[cursor];
      return idx === undefined ? null : entries[idx];
    }

    function promptOfEntry(entry, index) {
      // quiz: direction-aware (same as typed translate); spell: translation prompt
      if (isSpell) return entry.translation || '';
      const dir = entryDirection(config, index);
      return dir === 'translation_to_term' ? entry.translation || '' : entry.term || '';
    }

    function updateMeta() {
      const total = order.length;
      const done = cursor;
      progressText.textContent = t('item.vocab.progress', { n: String(Math.min(done + 1, total)), total: String(total) });
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      barFill.style.width = `${pct}%`;
      bar.setAttribute('aria-valuenow', String(pct));
      streakBadge.hidden = streak < 2;
      streakBadge.textContent = t('item.vocab.streak', { n: String(streak) });
    }

    function renderCard() {
      const entry = currentEntry();
      busy = false;
      if (!entry) {
        const correct = Object.values(results).filter((r) => r && r.correct).length;
        doneBox.hidden = false;
        doneBox.textContent = t('item.vocab.trainer_done', {
          correct: String(correct),
          total: String(order.length),
          best: String(bestStreak),
        });
        card.classList.add('is-done');
        card.querySelector('.item-vocab-trainer-prompt').textContent = '';
        inputRow.querySelectorAll('input,button').forEach((el) => { el.disabled = true; el.hidden = true; });
        feedback.textContent = '';
        updateMeta();
        announce(live, doneBox.textContent);
        return;
      }
      card.classList.remove('is-done', 'is-correct', 'is-incorrect');
      const index = order[cursor];
      const prompt = promptOfEntry(entry, index);
      promptText.textContent = prompt || '—';
      promptMedia.replaceChildren();
      const audioUrl = assetUrlOf(entry.audioAssetId);
      if (audioUrl && !isSpell) promptMedia.appendChild(h('audio.item-vocab-audio', { controls: true, preload: 'metadata', src: audioUrl }));
      // spell: no letter hint — the term is stripped from the student payload,
      // any hint derived from it would leak the answer
      hintLine.textContent = '';
      input.value = typeof answers[entry.id] === 'string' ? answers[entry.id] : '';
      input.disabled = readonly;
      checkBtn.hidden = readonly;
      nextBtn.hidden = true;
      feedback.textContent = '';
      feedback.className = 'item-vocab-feedback mt-2 mb-0';
      updateMeta();
      announce(live, `${progressText.textContent} ${prompt}`);
      if (!readonly) input.focus();
    }

    async function check() {
      const entry = currentEntry();
      if (!entry || busy || readonly) return;
      const value = input.value;
      answers[entry.id] = value;
      if (typeof rawCtx.checkEntry !== 'function') {
        // preview without a session: just advance
        advance();
        return;
      }
      busy = true;
      checkBtn.disabled = true;
      try {
        const allAnswers = { ...answers };
        const res = await rawCtx.checkEntry(entry.id, allAnswers);
        const correct = !!(res && res.correct);
        results[entry.id] = { correct, given: value };
        if (correct) {
          streak += 1;
          bestStreak = Math.max(bestStreak, streak);
          card.classList.add('is-correct');
          feedback.textContent = t('item.vocab.correct');
          feedback.classList.add('text-success');
          updateMeta();
          setTimeout(() => advance(), 650);
        } else {
          streak = 0;
          card.classList.add('is-incorrect');
          feedback.textContent = t('item.vocab.incorrect');
          feedback.classList.add('text-danger');
          nextBtn.hidden = false;
          updateMeta();
        }
      } catch {
        feedback.textContent = t('item.vocab.incorrect');
        feedback.classList.add('text-danger');
        nextBtn.hidden = false;
      } finally {
        busy = false;
        checkBtn.disabled = false;
      }
    }

    function advance() {
      cursor += 1;
      renderCard();
    }

    checkBtn.addEventListener('click', check);
    nextBtn.addEventListener('click', advance);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        if (nextBtn.hidden) check();
        else advance();
      }
    });
    input.addEventListener('input', () => {
      const entry = currentEntry();
      if (entry) answers[entry.id] = input.value;
    });

    function setResponse(response) {
      const given = response && response.answers && typeof response.answers === 'object' ? response.answers : {};
      for (const key of Object.keys(answers)) delete answers[key];
      for (const key of Object.keys(results)) delete results[key];
      for (const entry of entries) {
        if (typeof given[entry.id] === 'string') answers[entry.id] = given[entry.id];
      }
      cursor = 0;
      streak = 0;
      bestStreak = 0;
      if (readonly) {
        // review: list prompt + given answer + mark per entry
        clear(stage);
        const list = h('div.item-vocab-review-list');
        for (const index of order) {
          const entry = entries[index];
          const res = results[entry.id];
          list.appendChild(
            h('div.item-vocab-review-row',
              h('span.item-vocab-review-term', { text: promptOfEntry(entry, index) || '—' }),
              h('span.muted', { text: '→' }),
              h('span.item-vocab-review-translation', { text: (answers[entry.id] || '—') }),
              h('span.badge', { class: res && res.correct ? 'badge-success' : res ? 'badge-danger' : 'badge-info' }, res ? (res.correct ? '✓' : '✕') : '–'),
            ),
          );
        }
        stage.appendChild(list);
      } else {
        renderCard();
      }
    }

    function setResult(result) {
      applyResult(root, resultRegion, result);
      const detail = result && result.detail && typeof result.detail === 'object' ? result.detail : {};
      const perEntry = detail.answers && typeof detail.answers === 'object' ? detail.answers : {};
      for (const entry of entries) {
        const info = perEntry[entry.id];
        if (info && typeof info === 'object') results[entry.id] = { correct: info.correct === true, given: String(info.given || '') };
      }
      if (readonly) setResponse(ctx.response);
    }

    setResponse(ctx.response);
    root.appendChild(live);
    root.appendChild(resultRegion);
    if (ctx.result) setResult(ctx.result);
    const keyBlock = solutionBlock(item, ctx);
    if (keyBlock) root.appendChild(keyBlock);
    container.replaceChildren(root);

    return {
      getResponse() {
        return { answers: { ...answers } };
      },
      setResponse,
      setResult,
      focus() {
        focusFirst(root, 'input:enabled, button:enabled') || focusRoot(root);
      },
      destroy() {
        container.replaceChildren();
      },
    };
  }

  // ---------------------------------------------------------------------
  // Typed modes (translate / listen / example)
  // ---------------------------------------------------------------------
  const answers = {}; // entryId -> string
  const rows = new Map(); // entryId -> { row, input, mark }
  const list = h('div.item-vocab-list');
  root.appendChild(list);

  order.forEach((entryIndex) => {
    const entry = entries[entryIndex];
    const row = h('div.item-vocab-row', { dataset: { entryId: String(entry.id) } });
    const promptBox = h('div.item-vocab-prompt');
    if (config.mode === 'listen') {
      const audioUrl = assetUrlOf(entry.audioAssetId);
      if (audioUrl) {
        promptBox.appendChild(h('audio.item-vocab-audio', { controls: true, preload: 'metadata', src: audioUrl, 'aria-label': t('item.vocab.play') }));
      } else {
        promptBox.appendChild(h('p.small.muted', { text: t('item.vocab.no_audio') }));
      }
    } else {
      if (config.mode === 'example') promptBox.appendChild(h('p.small.muted.mb-1', { text: t('item.vocab.example_prompt') }));
      const imgUrl = assetUrlOf(entry.imageAssetId);
      if (imgUrl) promptBox.appendChild(h('img.item-vocab-img', { src: imgUrl, alt: '' }));
      promptBox.appendChild(h('div.item-vocab-prompt-text', { text: promptTextOf(config, entry, entryIndex) || '—' }));
      if (config.mode === 'translate' && entry.audioAssetId) {
        const audioUrl = assetUrlOf(entry.audioAssetId);
        if (audioUrl) promptBox.appendChild(h('audio.item-vocab-audio', { controls: true, preload: 'metadata', src: audioUrl }));
      }
    }
    const input = h('input.input.item-vocab-input', {
      type: 'text',
      placeholder: t('item.vocab.answer_ph'),
      'aria-label': `${t('item.vocab.legend')} ${entryIndex + 1}`,
      autocomplete: 'off',
      disabled: readonly || undefined,
    });
    input.addEventListener('input', () => {
      answers[entry.id] = input.value;
    });
    const mark = h('span.item-vocab-mark', { 'aria-hidden': 'true' });
    row.append(promptBox, h('div.row.gap-2.align-center', input, mark));
    list.appendChild(row);
    rows.set(entry.id, { row, input, mark });
  });

  function setResponse(response) {
    const given = response && response.answers && typeof response.answers === 'object' ? response.answers : {};
    for (const key of Object.keys(answers)) delete answers[key];
    for (const entry of entries) {
      const value = typeof given[entry.id] === 'string' ? given[entry.id] : '';
      answers[entry.id] = value;
      const slot = rows.get(entry.id);
      if (slot) slot.input.value = value;
    }
  }

  function setResult(result) {
    applyResult(root, resultRegion, result);
    const detail = result && result.detail && typeof result.detail === 'object' ? result.detail : {};
    const perEntry = detail.answers && typeof detail.answers === 'object' ? detail.answers : {};
    for (const entry of entries) {
      const slot = rows.get(entry.id);
      if (!slot) continue;
      const info = perEntry[entry.id];
      slot.row.classList.toggle('is-correct', !!(info && info.correct));
      slot.row.classList.toggle('is-incorrect', !!(info && info.correct === false));
      slot.mark.textContent = info ? (info.correct ? '✓' : '✕') : '';
      slot.mark.classList.toggle('text-success', !!(info && info.correct));
      slot.mark.classList.toggle('text-danger', !!(info && info.correct === false));
    }
  }

  setResponse(ctx.response);
  root.appendChild(live);
  root.appendChild(resultRegion);
  if (ctx.result) setResult(ctx.result);
  const keyBlock = solutionBlock(item, ctx);
  if (keyBlock) root.appendChild(keyBlock);
  container.replaceChildren(root);

  return {
    getResponse() {
      return { answers: { ...answers } };
    },
    setResponse,
    setResult,
    focus() {
      if (!focusFirst(root, 'input:enabled, button:enabled')) focusRoot(root);
    },
    destroy() {
      container.replaceChildren();
    },
  };
}
