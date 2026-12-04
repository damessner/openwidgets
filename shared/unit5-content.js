// MORE! 1 Unit 5 — "This is our band" — three self-paced multi-page worksheets
// with a story red line: PROJECT 11, the class band (the SB's own thread:
// James the singer, Ellie on keyboards, Dan & Steve on guitars, Bacon on drums).
//
// Structure per worksheet (pages are unlocked sequentially):
//   pg1  flashcards of the chapter's vocabulary batch (swipe deck, 5-min timer)
//   pg2  ONLY a translation task (translate / spell) for the whole batch
//   pg3+ story text + a diverse mix: emoji matching, match pairs, drag&drop
//        fill-ins, typed fill-ins (case-sensitive), MC, hangman
//   last page: vocabulary check-up — a RANDOM per-pupil subset (config.sample)
//        of words that must be translated correctly (seeded by
//        assignment:participant:item, so every pupil gets a different draw)
import { createDefinition, normalizeActivity, validateActivity } from './activity.js';
import { createItem } from './items/index.js';

export const UNIT5_TITLE = 'Unit 5 — This is our band (Project 11)';

// ---------------------------------------------------------------------------
// Vocabulary batches (EN term -> DE translation)
// ---------------------------------------------------------------------------

export const BATCH_A = [
  { term: 'drummer', translation: 'Schlagzeuger:in' },
  { term: 'singer', translation: 'Sänger:in' },
  { term: 'guitarist', translation: 'Gitarrist:in' },
  { term: 'keyboard player', translation: 'Keyboarder:in' },
  { term: 'saxophone player', translation: 'Saxophonist:in' },
  { term: 'drums', translation: 'Schlagzeug' },
  { term: 'guitar', translation: 'Gitarre' },
  { term: 'keyboard', translation: 'Keyboard' },
  { term: 'saxophone', translation: 'Saxophon' },
  { term: 'band', translation: 'Band' },
  { term: 'voice', translation: 'Stimme' },
  { term: 'gig', translation: 'Auftritt' },
  { term: 'noise', translation: 'Lärm' },
  { term: 'loud', translation: 'laut' },
  { term: 'musician', translation: 'Musiker:in' },
];

export const BATCH_B = [
  { term: 'climb', translation: 'klettern' },
  { term: 'juggle', translation: 'jonglieren' },
  { term: 'dance', translation: 'tanzen' },
  { term: 'swim', translation: 'schwimmen' },
  { term: 'cook', translation: 'kochen' },
  { term: 'ride a horse', translation: 'reiten' },
  { term: 'play the guitar', translation: 'Gitarre spielen' },
  { term: 'play the drums', translation: 'Schlagzeug spielen' },
  { term: 'sing', translation: 'singen' },
  { term: 'stand on your head', translation: 'Kopfstand machen' },
  { term: 'walk on your hands', translation: 'auf den Händen laufen' },
  { term: 'wiggle your ears', translation: 'mit den Ohren wackeln' },
  { term: 'can', translation: 'können' },
  { term: "can't", translation: 'nicht können' },
  { term: 'Yes, I can.', translation: 'Ja, das kann ich.' },
  { term: "No, I can't.", translation: 'Nein, das kann ich nicht.' },
  { term: 'Can you …?', translation: 'Kannst du …?' },
];

export const BATCH_C = [
  { term: 'garage', translation: 'Garage' },
  { term: 'bathroom', translation: 'Badezimmer' },
  { term: 'kitchen', translation: 'Küche' },
  { term: 'garden', translation: 'Garten' },
  { term: 'upstairs', translation: 'oben (im oberen Stock)' },
  { term: 'downstairs', translation: 'unten (im unteren Stock)' },
  { term: 'parents', translation: 'Eltern' },
  { term: 'brother', translation: 'Bruder' },
  { term: 'sister', translation: 'Schwester' },
  { term: 'mother', translation: 'Mutter' },
  { term: 'father', translation: 'Vater' },
  { term: 'boyfriend', translation: 'Freund (boyfriend)' },
  { term: 'dog', translation: 'Hund' },
  { term: 'pet', translation: 'Haustier' },
  { term: 'best friend', translation: 'beste:r Freund:in' },
  { term: 'pencil case', translation: 'Federpennal' },
  { term: 'test', translation: 'Test / Schularbeit' },
];

export const ALL_WORDS = [...BATCH_A, ...BATCH_B, ...BATCH_C];

// ---------------------------------------------------------------------------
// Item builders (same shapes as more1-content.js)
// ---------------------------------------------------------------------------

function def(title, description, items, pages) {
  const definition = createDefinition({ template: 'worksheet', locale: 'de', title });
  definition.description = description || '';
  definition.items = items;
  definition.pages = pages;
  // self-paced: sequential pages, instant feedback, no solution reveal until submit
  definition.settings = {
    ...definition.settings,
    pagesMode: 'sequential',
    instantFeedback: true,
    showResults: true,
    allowReview: true,
    showAnswers: false,
    timeLimitMinutes: null,
    requireName: true,
    practice: false,
  };
  return normalizeActivity(definition);
}

function textBlock(id, stem, text) {
  const item = createItem('text', { id, points: 0 });
  item.stem = stem;
  item.config = { text, caseSensitive: false, trim: true, collapseSpaces: true, ignorePunctuation: true };
  return item;
}

function vocab(id, entries, { mode = 'translate', direction = 'both', sample = 0, caseSensitive = false, points = 3, stem } = {}) {
  const item = createItem('vocabulary', { id, points });
  item.stem = stem || (mode === 'flashcards'
    ? 'Lerne die Wörter — erst Deutsch, dann antippen für Englisch, dann wischen (← gewusst / → noch nicht).'
    : mode === 'spell'
      ? 'Rechtschreibung — tippe das englische Wort zur deutschen Bedeutung (Groß-/Kleinschreibung zählt!).'
      : 'Übersetze — ein Wort nach dem anderen.');
  item.config = {
    mode,
    direction,
    shuffle: true,
    caseSensitive,
    sample,
    timerMinutes: mode === 'flashcards' ? 5 : undefined,
    entries: entries.map((entry, index) => ({
      id: `e${index + 1}`,
      term: String(entry.term),
      translation: String(entry.translation),
      alternatives: [],
      example: '',
      imageAssetId: '',
      audioAssetId: '',
    })),
  };
  return item;
}

function matchPairs(id, stem, pairs, points = 4) {
  const item = createItem('match', { id, points });
  item.stem = stem;
  item.config = {
    pairs: pairs.map((pair, index) => ({
      id: `p${index + 1}`,
      left: { kind: 'text', text: String(pair[0]) },
      right: { kind: 'text', text: String(pair[1]) },
    })),
    shuffle: true,
  };
  return item;
}

// Emoji ↔ word matching (uses the generic match item with text pairs)
function emojiMatch(id, stem, pairs, points = 4) {
  return matchPairs(id, stem, pairs, points);
}

function fb(id, stem, text, blanks, { mode = 'input', wordBank = [], caseSensitive = false, points = 6 } = {}) {
  const item = createItem('fill_blanks', { id, points });
  item.stem = stem;
  const normalizedBlanks = {};
  for (const [key, accepted] of Object.entries(blanks)) {
    normalizedBlanks[key] = { accepted: Array.isArray(accepted) ? accepted : [accepted] };
  }
  item.config = { text, blanks: normalizedBlanks, caseSensitive, mode, wordBank };
  return item;
}

function hangman(id, word, hint, points = 2) {
  const item = createItem('hangman', { id, points });
  item.stem = `Errate das englische Wort: ${hint}`;
  item.config = { word, alternatives: [], hint, maxAttempts: 8, caseSensitive: false };
  return item;
}

function mc(id, stem, choices, points = 1) {
  const item = createItem('multiple_choice', { id, points });
  item.stem = stem;
  item.config = {
    multi: false,
    shuffle: false,
    partialCredit: false,
    choices: choices.map((choice, index) => ({ id: `c${index + 1}`, text: String(choice.text), correct: choice.correct === true })),
  };
  return item;
}

function page(id, title, itemIds) {
  return { id, title, itemIds };
}

// ---------------------------------------------------------------------------
// The three worksheets (story: Project 11)
// ---------------------------------------------------------------------------

export function buildUnit5Worksheets() {
  const worksheets = [];

  // ---- WS 1: the band forms (batch A) --------------------------------------
  {
    const items = [
      vocab('u5w1-flash', BATCH_A, { mode: 'flashcards', points: 3 }),
      vocab('u5w1-translate', BATCH_A, { mode: 'translate', direction: 'both', points: 8, stem: 'Übersetze ALLE 15 Wörter (Deutsch ↔ Englisch).' }),
      textBlock(
        'u5w1-story',
        'Kapitel 1 — Project 11 startet',
        'Hi, I\'m James! Our class has got a BAND. Its name is Project 11. I\'m the SINGER and my VOICE is great. '
        + 'This is Ellie, our KEYBOARD PLAYER. Her boyfriend Dan plays the GUITAR — he\'s our GUITARIST. '
        + 'His brother Steve plays the guitar too. And our DRUMMER is Bacon. The DRUMS are really LOUD! '
        + 'We are five MUSICIANS and the band makes a lot of NOISE. Our first GIG is on Saturday!',
      ),
      emojiMatch('u5w1-emoji', 'Emoji-Matching: Ordne jedes Emoji dem englischen Wort zu:', [
        ['🎸', 'guitar'],
        ['🥁', 'drums'],
        ['🎹', 'keyboard'],
        ['🎷', 'saxophone'],
        ['🎤', 'singer'],
        ['🔊', 'loud'],
        ['🎉', 'gig'],
        ['🎶', 'band'],
      ], 8),
      matchPairs('u5w1-match', 'Ordne zu: Wer spielt was?', [
        ['drummer', 'drums'],
        ['singer', 'voice'],
        ['guitarist', 'guitar'],
        ['keyboard player', 'keyboard'],
        ['saxophone player', 'saxophone'],
      ]),
      fb(
        'u5w1-drag',
        'Ziehe die Wörter aus der Wortbox in die Lücken (Drag & Drop):',
        'Our {{1}} is Project 11. James is the {{2}}. Ellie plays the {{3}}. Dan and Steve are {{4}}s. Bacon plays the {{5}} — they are very {{6}}!',
        { 1: ['band'], 2: ['singer'], 3: ['keyboard'], 4: ['guitarist'], 5: ['drums'], 6: ['loud'] },
        { mode: 'drag', wordBank: ['band', 'singer', 'keyboard', 'guitarist', 'drums', 'loud', 'gig', 'noise', 'voice', 'musician'], points: 6 },
      ),
      fb(
        'u5w1-fill',
        'Tippe die fehlenden Wörter (Groß-/Kleinschreibung zählt!):',
        'The {{1}} is very loud. James has got a great {{2}}. Our first {{3}} is on Saturday. The band makes a lot of {{4}}.',
        { 1: ['drummer', 'drums'], 2: ['voice'], 3: ['gig'], 4: ['noise'] },
        { mode: 'input', caseSensitive: true, points: 4 },
      ),
      hangman('u5w1-hm1', 'BAND', 'a group of musicians (DE: Band)'),
      hangman('u5w1-hm2', 'GUITARIST', 'a musician who plays the guitar'),
      vocab('u5w1-check', BATCH_A, {
        mode: 'translate',
        direction: 'both',
        sample: 10,
        caseSensitive: true,
        points: 10,
        stem: 'Vokabel-Check Kapitel 1 — 10 zufällige Wörter pro Schüler:in. Übersetze ALLE richtig (Groß-/Kleinschreibung zählt!).',
      }),
    ];
    worksheets.push(def(
      'Unit 5 · Kap. 1 — Project 11 startet',
      'Kapitel 1 der Geschichte: Unsere Klassenband Project 11 stellt sich vor. Erst Flashcards, dann Übersetzen, dann Emoji-Matching & mehr — und richtig schreiben!',
      items,
      [
        page('pg1', '1 · Flashcards (Wörter lernen, 5 Min.)', ['u5w1-flash']),
        page('pg2', '2 · Die Band stellt sich vor + Emoji-Matching', ['u5w1-story', 'u5w1-emoji']),
        page('pg3', '3 · Wer spielt was? (Zuordnen)', ['u5w1-match']),
        page('pg4', '4 · Lückentext (Drag & Drop)', ['u5w1-drag']),
        page('pg5', '5 · Übersetzen (alle 15 Wörter)', ['u5w1-translate']),
        page('pg6', '6 · Lücken tippen (Rechtschreibung!) + Hangman', ['u5w1-fill', 'u5w1-hm1', 'u5w1-hm2']),
        page('pg7', '7 · Vokabel-Check (zufällige 10)', ['u5w1-check']),
      ],
    ));
  }

  // ---- WS 2: can / can't (batch B) ------------------------------------------
  {
    const items = [
      vocab('u5w2-flash', BATCH_B, { mode: 'flashcards', points: 3 }),
      vocab('u5w2-spell', BATCH_B, { mode: 'spell', caseSensitive: true, points: 8, stem: 'Nur Rechtschreibung: tippe das englische Wort zur deutschen Bedeutung (Groß-/Kleinschreibung zählt!).' }),
      textBlock(
        'u5w2-story',
        'Kapitel 2 — Was können wir?',
        'Before the gig, every musician shows what they CAN do. James can SING, but he can\'t PLAY THE DRUMS. '
        + 'Ellie can PLAY THE KEYBOARD. Dan can JUGGLE — three balls! — and he can CLIMB a tree. '
        + 'Steve can RIDE A HORSE. Bacon can WIGGLE HIS EARS! Can you WALK ON YOUR HANDS? No, I can\'t! '
        + 'Ask your partner: "Can you …?" — "Yes, I can." / "No, I can\'t."',
      ),
      emojiMatch('u5w2-emoji', 'Emoji-Matching: Ordne jedes Emoji dem englischen Wort zu:', [
        ['🤹', 'juggle'],
        ['🧗', 'climb'],
        ['💃', 'dance'],
        ['🏊', 'swim'],
        ['🍳', 'cook'],
        ['🐎', 'ride a horse'],
        ['🙃', 'stand on your head'],
        ['✅', 'can'],
        ['❌', "can't"],
      ], 9),
      matchPairs('u5w2-match', 'Ordne zu: Fähigkeit ↔ Satz', [
        ['juggle', 'He can juggle three balls.'],
        ['climb a tree', 'She can climb a tree.'],
        ['ride a horse', "He can't ride a horse."],
        ['walk on your hands', "Can you walk on your hands? — No, I can't."],
        ['wiggle your ears', 'The dog can wiggle its ears.'],
      ]),
      fb(
        'u5w2-drag',
        'Ziehe die Wörter in den Dialog (Drag & Drop):',
        '— {{1}} you play the guitar? — {{2}}, I can. — {{3}} you juggle? — {{4}}, I can\'t!',
        { 1: ['Can'], 2: ['Yes'], 3: ['Can'], 4: ['No'] },
        { mode: 'drag', wordBank: ['Can', 'Yes', 'No', "can't", 'sing', 'dance'], points: 4 },
      ),
      mc('u5w2-mc1', 'Welcher Satz ist richtig?', [
        { text: 'She can sings.', correct: false },
        { text: 'She can sing.', correct: true },
        { text: 'She can to sing.', correct: false },
      ]),
      mc('u5w2-mc2', 'Welcher Satz ist richtig?', [
        { text: "He can't plays the drums.", correct: false },
        { text: "He can't play the drums.", correct: true },
        { text: "He not can play the drums.", correct: false },
      ]),
      mc('u5w2-mc3', 'Was antwortest du auf "Can you swim?" — wenn du schwimmen kannst?', [
        { text: 'No, I can\'t.', correct: false },
        { text: 'Yes, I can.', correct: true },
        { text: 'I can swimming.', correct: false },
      ]),
      hangman('u5w2-hm1', 'JUGGLE', 'jonglieren (EN)'),
      hangman('u5w2-hm2', 'DANCE', 'tanzen (EN)'),
      vocab('u5w2-check', BATCH_B, {
        mode: 'translate',
        direction: 'both',
        sample: 10,
        caseSensitive: true,
        points: 10,
        stem: 'Vokabel-Check Kapitel 2 — 10 zufällige Wörter pro Schüler:in. Übersetze ALLE richtig (Groß-/Kleinschreibung zählt!).',
      }),
    ];
    worksheets.push(def(
      'Unit 5 · Kap. 2 — Was können wir? (can/can\'t)',
      'Kapitel 2 der Geschichte: Vor dem Auftritt zeigt jedes Bandmitglied, was es kann und was nicht. Erst Flashcards, dann Rechtschreibung, dann Emoji-Matching & mehr.',
      items,
      [
        page('pg1', '1 · Flashcards (Wörter lernen, 5 Min.)', ['u5w2-flash']),
        page('pg2', '2 · Die Geschichte + Emoji-Matching', ['u5w2-story', 'u5w2-emoji']),
        page('pg3', '3 · Fähigkeit ↔ Satz (Zuordnen)', ['u5w2-match']),
        page('pg4', '4 · Dialog-Lücken (Drag & Drop)', ['u5w2-drag']),
        page('pg5', '5 · Nur Rechtschreibung (alle 17 Wörter)', ['u5w2-spell']),
        page('pg6', '6 · can/can\'t — welcher Satz stimmt?', ['u5w2-mc1', 'u5w2-mc2', 'u5w2-mc3']),
        page('pg7', '7 · Hangman', ['u5w2-hm1', 'u5w2-hm2']),
        page('pg8', '8 · Vokabel-Check (zufällige 10)', ['u5w2-check']),
      ],
    ));
  }

  // ---- WS 3: the big gig (batch C) ------------------------------------------
  {
    const items = [
      vocab('u5w3-flash', BATCH_C, { mode: 'flashcards', points: 3 }),
      vocab('u5w3-translate', BATCH_C, { mode: 'translate', direction: 'both', points: 8, stem: 'Übersetze ALLE 17 Wörter (Deutsch ↔ Englisch).' }),
      textBlock(
        'u5w3-story',
        'Kapitel 3 — Der große Auftritt',
        'On Saturday the GIG is in the GARAGE — our parents help us. Mum cooks in the KITCHEN, Dad works in the GARDEN. '
        + 'My BROTHER and SISTER are upstairs, my little DOG is a PET and our BEST FRIEND is here too. '
        + 'Don\'t forget your PENCIL CASE! After the test we play music — the whole family is at the gig!',
      ),
      emojiMatch('u5w3-emoji', 'Emoji-Matching: Ordne jedes Emoji dem englischen Wort zu:', [
        ['🚗', 'garage'],
        ['🛁', 'bathroom'],
        ['🍽️', 'kitchen'],
        ['🌳', 'garden'],
        ['⬆️', 'upstairs'],
        ['⬇️', 'downstairs'],
        ['👨‍👩‍👧', 'parents'],
        ['🐶', 'dog'],
        ['✏️', 'pencil case'],
        ['📝', 'test'],
      ], 10),
      matchPairs('u5w3-match', 'Ordne zu: Ort ↔ Beschreibung', [
        ['garage', 'the band rehearses here'],
        ['kitchen', 'Mum cooks here'],
        ['garden', 'Dad works here'],
        ['upstairs', 'the brother and sister are here'],
        ['bathroom', 'you wash your hands here'],
      ]),
      fb(
        'u5w3-drag',
        'Ziehe die Wörter in die Geschichte (Drag & Drop):',
        'The gig is in the {{1}}. Mum is in the {{2}}, Dad is in the {{3}}. My {{4}} is {{5}}. I\'ve got my {{6}} in my bag.',
        { 1: ['garage'], 2: ['kitchen'], 3: ['garden'], 4: ['brother', 'sister'], 5: ['upstairs'], 6: ['pencil case'] },
        { mode: 'drag', wordBank: ['garage', 'kitchen', 'garden', 'brother', 'sister', 'upstairs', 'downstairs', 'pencil case', 'dog', 'test'], points: 6 },
      ),
      fb(
        'u5w3-fill',
        'Tippe die fehlenden Wörter (Groß-/Kleinschreibung zählt!):',
        'My {{1}} and {{2}} help us. The {{3}} is our best friend. After the {{4}}, we play our gig!',
        { 1: ['parents'], 2: ['dog', 'pet'], 3: ['band'], 4: ['test'] },
        { mode: 'input', caseSensitive: true, points: 4 },
      ),
      mc('u5w3-mc1', 'Wo probt die Band?', [
        { text: 'in the kitchen', correct: false },
        { text: 'in the garage', correct: true },
        { text: 'in the bathroom', correct: false },
      ]),
      hangman('u5w3-hm1', 'GARAGE', 'die Garage (EN)'),
      hangman('u5w3-hm2', 'BATHROOM', 'das Badezimmer (EN)'),
      vocab('u5w3-check', ALL_WORDS, {
        mode: 'translate',
        direction: 'both',
        sample: 15,
        caseSensitive: true,
        points: 15,
        stem: 'Abschluss-Check Unit 5 — 15 zufällige Wörter aus ALLEN Kapiteln pro Schüler:in. Übersetze ALLE richtig (Groß-/Kleinschreibung zählt!).',
      }),
    ];
    worksheets.push(def(
      'Unit 5 · Kap. 3 — Der große Auftritt (gig)',
      'Kapitel 3 der Geschichte: Der Auftritt in der Garage — Familie und Zuhause. Erst Flashcards, dann Übersetzen, dann Emoji-Matching & mehr, zum Schluss der Unit-Check über alle Kapitel.',
      items,
      [
        page('pg1', '1 · Flashcards (Wörter lernen, 5 Min.)', ['u5w3-flash']),
        page('pg2', '2 · Die Geschichte + Emoji-Matching', ['u5w3-story', 'u5w3-emoji']),
        page('pg3', '3 · Ort ↔ Beschreibung (Zuordnen)', ['u5w3-match']),
        page('pg4', '4 · Lückentext (Drag & Drop)', ['u5w3-drag']),
        page('pg5', '5 · Übersetzen (alle 17 Wörter)', ['u5w3-translate']),
        page('pg6', '6 · Lücken tippen (Rechtschreibung!)', ['u5w3-fill']),
        page('pg7', '7 · Quiz + Hangman', ['u5w3-mc1', 'u5w3-hm1', 'u5w3-hm2']),
        page('pg8', '8 · Unit-Check (zufällige 15 aus allen Kapiteln)', ['u5w3-check']),
      ],
    ));
  }

  for (const worksheet of worksheets) {
    const check = validateActivity(worksheet);
    if (!check.ok) {
      throw new Error(`Unit 5 worksheet "${worksheet.title}" is invalid: ${check.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`);
    }
  }
  return { title: UNIT5_TITLE, worksheets };
}
