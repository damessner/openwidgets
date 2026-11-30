# Editor Redesign — Implementation Plan ("Lehrplan Studio")

Goal: rework the teacher worksheet editor (`/teacher/edit?id=…`,
`public/teacher/views/editor.js` + `public/teacher/teacher.css`) to match the
three Stitch mockups the teacher supplied (all in the chat history / Stitch):

1. **Lehrplan Studio shell** — global header (brand, activity title + draft
   chip, autosave/revision status, nav Übersicht/Editor/Vorschau & Drucken/
   Ergebnisse, actions: history, Schülersicht, Veröffentlichen, avatar),
   sticky sub-header (breadcrumb chip, **page pills** with per-page task
   counts + add-page, right action bar: KI generieren / Einstellungen /
   Druck-PDF / Bereitstellen), worksheet scope card (title+edit, max-points &
   task-count chips, settings strip: Ablauf sequenziell, Bestehensgrenze %,
   Sofort-Feedback, Split-View toggle), item cards with hover reorder gutter,
   categorized bottom palette, floating AI chat FAB.
2. **Alle 19 Aufgabentypen** — items grouped into category sections
   (A Struktur & Text, B Auto-Korrektur, C Interaktiv & Visuell,
   D Manuell & KI) with a category jump strip; per-type editor cards
   (MC option rows with "Richtige Lösung" marking, fill_blanks gap-chip
   visualizer `<<Antwort##Alternative>>` + case-insensitive checkbox + hint
   accordion, groups zones with chips, pins/image_boxes/hotspot image canvas,
   table matrix, short_answer accepted-answer chips, numeric tolerance,
   match pairs, ordering rows, mark_sentence tokens, vocabulary, hangman,
   crossword, long_answer rubric, audio_answer, writing KI rubric).
3. **Pro** — Übung vs. Prüfung mode toggle (maps to `settings.practice` +
   `timeLimitMinutes`), per-item **G/M/E level** selector, scaffolding hints
   with configurable point deduction, Inklusion & UDL (LRS syllable
   highlighting, glossary tooltips), "✨ KI: Erwartungshorizont/Rubriken
   generieren" buttons on manual items (via existing `/api/llm/*`), KI
   Musterlösung shown teacher-side only.

## Current state (verified in code)

- SPA shell `public/teacher/index.html` + `app.js` router; route
  `{ name: 'edit', pattern: /^\/teacher\/edit\/?$/, view: editorView }`.
  Shell renders `.container teacher-main` with a global `.app-header` — the
  editor currently mounts into `#view` as `div.editor-layout` with
  `.editor-main` + `aside.editor-side`.
- Styling is **custom CSS with variables** (`public/app.css` `:root` vars,
  `public/teacher/teacher.css` `.editor-*` classes). **No Tailwind anywhere
  in `public/`** — the Stitch HTML uses the Tailwind Play CDN + inline config.
- `views/editor.js` (58 KB): `renderAll()` → `renderItemList()` (per-item
  cards via `renderConfigForm` from `lib/fields.js`), `renderPalette()`,
  `renderPages()`, `renderSettings()`, `renderPreview()`; debounced autosave
  with revision-conflict handling; toolbar with print/publish/duplicate/
  export/import; TTS buttons; Ctrl+V image → `![alt](/assets/…)` in text or
  new `image_boxes` item; AI generate (ai-wizard) exists.
- Item types & authoring schemas: `public/teacher/lib/items.js` (19 types,
  categories structure/assessment/interactive/manual) + `shared/items/*.js`.
- Settings model: `instantFeedback, shuffleItems, showResults, allowReview,
  showAnswers, warnUnanswered, requireName, timeLimitMinutes, practice,
  nameRejoin, pagesMode ('free'|'sequential'), pageMinPercent (80),
  accessibility{tts,starQuestions,fontScale}`, pages[] with `layout
  auto|single|split`.
- Chatbot FAB already exists globally (`public/teacher/chat.js`,
  `/api/llm/chat` + create_worksheet tool).
- i18n: `public/teacher/messages.js` (de/en) via `t()`.
- Tests: `node --test` (226 green), Playwright e2e via
  `%TEMP%\ow\run-e2e-bg.cmd` (43 green), prod UI scripts `%TEMP%\ow\ui-prod*.mjs`.

## Phases

### Phase 1 — Shell & layout (visual redesign, no data-model changes)
1. Give the edit route a full-bleed layout: add `body.editor-studio` class on
   mount (app.js hides global `.app-header`/footer or editor renders its own
   header inside `#view`).
2. New scoped stylesheet `public/teacher/editor-studio.css` with the Stitch
   palette as CSS vars scoped under `.editor-studio` (primary indigo
   `#3525cd`/`#4f46e5`, canvas `#F8FAFC`, borders `#E2E8F0`, success emerald,
   AI violet `#7C3AED`, fonts Inter / Plus Jakarta Sans / JetBrains Mono via
   Google Fonts link already used elsewhere — check offline fallback).
3. Rebuild editor header: brand + activity title (inline edit) + draft chip
   + autosave/revision indicator (reuse existing autosave state) + nav +
   actions (history → `/teacher/history`, Schülersicht → preview, hash
   publish button → existing `openPublishDialog`).
4. Sticky sub-header: breadcrumb chip (class/subject if available), **page
   pills** (from existing `pages[]`, item counts per page, active state,
   "+" add page), right action bar (KI generieren → ai-wizard, Einstellungen
   → scroll to settings card / open as panel, Druck-PDF → `/teacher/print`,
   Bereitstellen → publish dialog), category jump strip with live totals
   (Σ points, Σ items).
5. Worksheet scope card: title/subtitle, chips (max points = Σ item points,
   task count), settings strip bound to existing settings (pagesMode,
   pageMinPercent, instantFeedback, default page layout split).

### Phase 2 — Item cards & palette
6. Uniform item-card component in editor.js: hover reorder gutter
   (`drag_indicator`, optional drag&drop later — up/down buttons already
   exist), header (index, type pill with icon, points pill), actions
   (up/down/duplicate/delete — already exist), body = existing
   `renderConfigForm` restyled to the card visuals per type (option rows,
   gap chips, zones, image canvas…). Restyle in `editor-studio.css` +
   small `h()` class changes; **no behavior change** to fields.js schemas.
7. Category sections A–D around the item list (group by
   `itemMeta(type).category`) with anchors for the jump strip.
8. Bottom palette: 4-column categorized grid listing all 19 types
   (replaces flat palette grid), each button → `addItem(type)` at current
   page.
9. Pages as pills: selecting a pill filters/highlights items of that page
   and "+" creates a page; keep existing `pages[]` data model; per-page
   layout select stays in pages card (or move into pill context menu).

### Phase 3 — Pro features (need schema + student-side changes)
10. Per-item `level: 'G'|'M'|'E'` (default M) — editor selector on scored
    items; stored on item; later used for differentiated assignment.
11. `hints: [{text, penalty}]` on scored items: editor accordion (add hint,
    penalty pts), student-side hint button that deducts penalty on reveal,
    scoring change in `shared/` + tests.
12. Inklusion/UDL: text-item `glosses: {word: definition}` (hover tooltip in
    render) + LRS syllable toggle (visual only in text renderer).
13. KI buttons on `long_answer`/`audio_answer`/`writing`: call
    `/api/llm/*` to generate rubric/expectation horizon (store as
    `item.rubric` / `item.modelSolution`, teacher-visible only, shown in
    grading view).
14. Übung/Prüfung toggle in sub-header: Übung = `settings.practice=true`;
    Prüfung = `practice=false` + `timeLimitMinutes` input.
15. Chat FAB: keep existing global chatbot; ensure visible on editor,
    restyle to violet FAB per design.

### Phase 4 — Verification & deploy
16. `node --test` (add tests for new schema fields + hint scoring),
    `node --check` all touched files, Playwright e2e (editor renders, add
    item, pages pills, palette, publish flow), prod deploy via
    `openwidgets-update.service`, verify with `%TEMP%\ow\ui-prod*.mjs`
    screenshots on https://openwidgets.smiletelfs.dpdns.org.
17. Update `docs/worksheet_edit.md` to describe the new editor UI.

## Decisions (locked by the teacher)

1. **CSS approach:** scoped custom CSS — new `public/teacher/editor-studio.css`,
   palette applied by overriding the app.css vars under `.editor-studio` /
   `body.editor-studio`. No Tailwind/CDN at runtime.
2. **Scope:** only the `/teacher/edit` route (`body.editor-studio` set in
   app.js for that route; global header/footer hidden there).
3. **Pro features:** all in one pass (implemented, see below).
4. **Branding:** OpenWidgets name + "OW" mark kept in the editor header.

## Implementation notes (as built)

- `public/teacher/editor-studio.css` — palette (indigo primary `#3525cd` /
  `#4f46e5`, canvas `#F8FAFC`, AI violet `#7C3AED`), studio header, sticky
  sub-header with page pills + Übung/Prüfung toggle + jump strip, scope card
  with settings strip (Ablauf, Bestehensgrenze %, Sofort-Feedback, Split-View,
  LRS), item cards with hover gutter + type/points pills + G/M/E segmented,
  4-column categorized palette.
- `views/editor.js`: `renderAll` builds studio header + sub-header + scope
  card + category-sectioned item list (anchors `cat-structure|assessment|
  interactive|manual`) + bottom palette; side panel keeps
  preview/settings/pages. Publish/preview/print actions moved into the
  header/sub-header (`publishFlow()`).
- Data model (shared): `item.level` ('G'|'M'|'E'), `item.scaffolds`
  ([{id,text,penalty}], student-visible; penalty applied centrally in
  `scoreItem` via `response.scaffoldsUsed`), `item.ai` ({rubric, modelSolution},
  teacher-only, stripped by sanitize), `settings.defaultPageLayout`,
  `settings.accessibility.lrs`. NOTE: `long_answer.config.hints` are answer
  keywords and stay stripped — hence the scaffolds name.
- Student/live: `mountItem` (`public/render/index.js`) adds the scaffold hint
  bar; `renderRichText` (`public/lib/dom.js`) supports `[[wort|erklärung]]`
  glossary tooltips and `options.syllables` (LRS `·` markers); text renderer
  passes `settings.accessibility.lrs`; live session payload now includes
  `settings`.
- Server: `POST /api/llm/generate-rubric` (rubric + model solution for
  long_answer/audio_answer/writing) with `buildRubricPrompt`/`sanitizeRubric`.
- Editor per-item: G/M/E segmented control, Starthilfen editor (text +
  penalty), "✨ KI: Erwartungshorizont generieren" button; scope-card strip
  binds pagesMode/pageMinPercent/instantFeedback/defaultPageLayout/lrs;
  sub-header has Übung/Prüfung toggle (practice + timeLimitMinutes) and page
  pills.
