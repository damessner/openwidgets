# Worksheet Editor — Teacher Guide

What you can do in the worksheet editor at `/teacher/edit?id=…` ("Lehrplan Studio" layout).
UI labels in the app are German; English equivalents are given in parentheses.

## 0. Editor layout (Lehrplan Studio)

- **Header**: OpenWidgets brand, worksheet title + status chip (Entwurf/Veröffentlicht), autosave indicator, nav (Übersicht / Editor / Vorschau & Drucken / Ergebnisse), actions (Verlauf, Schülersicht, Veröffentlichen, avatar).
- **Sticky sub-header**: breadcrumb chip, **page pills** (one per page, with item counts, "+" adds a page — clicking a pill scrolls to that page's first item), **Übung/Prüfung mode toggle** (Prüfung = not practice + time limit in minutes), KI-Assistent (opens the AI wizard), Einstellungen (scrolls to the settings card), Druck-PDF, Bereitstellen (= publish dialog).
- **Jump strip**: category anchors (Struktur & Text / Auto-Korrektur / Interaktiv & Visuell / Manuell & KI) with counts + total points.
- **Scope card**: title (inline edit), description, chips (max points, task count), settings strip: Ablauf (frei/sequenziell), Bestehensgrenze %, Sofort-Feedback, Split-View (worksheet-wide default page layout), LRS-Silben.
- **Item cards**: hover gutter (drag indicator), number, type pill (colored by category), points pill, **G/M/E level selector** on scored items, actions (up/down/duplicate/collapse/delete). Items are grouped into the four category sections.
- **Bottom palette**: 4 categorized columns with all 19 types; click to insert at the selected position.
- **Side panel** (wide screens): live item preview, full settings card (incl. template/locale, all switches, timer, accessibility incl. LRS), pages card (titles, per-page layout auto/single/split, item→page assignment).

## 1. Creating and opening a worksheet

- **Dashboard → "Neue Unterrichtseinheit erstellen"** (New activity) opens a dialog: title + template (blank / demo). The activity is created as a draft and opens directly in the editor.
- The editor **autosaves** every change and keeps **revisions** (history) — you can restore earlier versions from the revision list in the editor header.
- Toolbar actions: **Drucken/Vorschau** (print preview at `/teacher/print?activity=<id>`), **Veröffentlichen** (publish), **Duplizieren** (duplicate the whole activity), **Exportieren / Importieren** (JSON file of the full worksheet definition — use it to copy worksheets between instances or keep backups).

## 2. Publish ("Veröffentlichen")

The publish dialog (`openPublishDialog`) lets you set:

- **Title** of the assignment
- **Fälligkeitsdatum** (due date, optional)
- **Klassen** (classes the assignment is visible to)
- **Join-Code**: a 6-character code (e.g. `QSZWAD`) is generated; pupils join at `/a/<code>` or via the join link/QR code shown in the dialog (copy button included).
- After publishing you get the **join URL + QR** for pupils.

Two access modes exist on assignments:

- **Free join** — anyone with the code/URL can join and enters a name.
- **Class-required** — only pupils of the assigned class (logged in) can join.

## 3. Item palette — what you can add

Click **"+ Aufgabe hinzufügen"** to open the palette. Categories: *Struktur*, *Bewertung* (auto-scored), *Interaktiv*, *Manuell* (teacher-graded).

| Type | Label (DE) | Scored | Default pts | Notes |
|---|---|---|---|---|
| `text` | Textblock | no | 0 | Rich text, media, TTS (see §5) |
| `multiple_choice` | Multiple Choice | yes | 1 | Single- or multi-select |
| `short_answer` | Kurze Antwort | yes | 1 | Accepted answers list |
| `numeric` | Numerische Antwort | yes | 1 | Answer + tolerance (absolute/percent) |
| `fill_blanks` | Lückentext | yes | 1/gap | `<<1>>` numbered gaps or `<<answer>>` (see §4) |
| `match` | Zuordnen | yes | 1 | Pair matching |
| `ordering` | Reihenfolge | yes | 1 | Scoring: partial per position or exact-only |
| `pins` | Bild markieren | yes | 1 | Click pins on an image |
| `image_boxes` | Kästchen im Bild | yes | 2 | Draw/label boxes on an image |
| `long_answer` | Freitext | manual | 3 | Teacher grades in grading view |
| `hotspot` | Hotspot-Bild (TipToi) | yes | 2 | Hotspot image |
| `table` | Tabelle (ausfüllen/Matrix) | yes | 2 | Fill-in table / matrix question |
| `groups` | In Zonen gruppieren | yes | 2 | Drag & drop into zones |
| `mark_sentence` | Satz markieren / Wörter streichen | yes | 2 | Mark or strike words in a sentence |
| `audio_answer` | Audio-Antwort (Aufnahme) | manual | 3 | Pupil records audio; teacher grades |
| `vocabulary` | Vokabeln | yes | 2 | Vocabulary trainer |
| `hangman` | Galgenmännchen | yes | 2 | Hangman |
| `crossword` | Kreuzworträtsel | yes | 3 | Crossword |
| `writing` | Schreibaufgabe (KI-Feedback) | manual | 5 | AI pre-feedback, teacher final grade |

Every item has an editor card with type-specific fields (question text, options, correct answer(s), alternatives, points, media, feedback text). Default points are editable per item.

In the item list you can **reorder** (up/down arrows or the hover gutter), **duplicate**, **collapse/expand**, and **delete** items. Scored items additionally have:

- **Niveau (G/M/E)**: differentiation level per item — G grundlegend, M mittel (default), E erweitert.
- **Starthilfen (scaffolds)**: optional hints the pupil can reveal; each hint has a **point penalty** (0–10) that is deducted server-side when revealed (`response.scaffoldsUsed`). Hints are visible to pupils; answer keys are not.
- **✨ KI: Erwartungshorizont generieren** (on Freitext / Audio-Antwort / Schreibaufgabe): calls `POST /api/llm/generate-rubric` and stores the rubric + a model solution on the item (`item.ai`, teacher-only — stripped from student payloads).

## 4. Text markup inside text blocks (and gap syntax)

Text blocks (`text` items) support a small markdown dialect:

- `**bold**`, `*italic*`
- `- ` bullet lists
- Tables with pipe lines: `| a | b |` / `|---|---|`
- Images: `![alt text](https://…)`
- **Gaps (Lücken)**: `<<answer>>` — several alternatives separated by **`##`**: `<<answer##alternative##alt3>>` (a single `|` also still works as separator). One or more gaps make the text block scoreable; each gap is worth points (default 1 per gap). Empty answers do **not** count as answered.
- `<<1>>`, `<<2>>` numbered gaps for fill_blanks-style numbering.
- **Glossary (Inklusion/UDL)**: `[[Fachbegriff|Erklärung]]` renders the word with a dotted underline and a hover tooltip (e.g. `[[Thylakoid|Membransäckchen im Chloroplasten]]`).
- **LRS-Silben**: with the LRS setting on (settings strip or accessibility), text blocks render words split into syllables with `·` markers (visual aid only).

**Tip:** paste an image with **Ctrl+V** — inside a text field it is uploaded and inserted as `![alt](/assets/…)` markdown; pasted anywhere else in the editor it creates a new **image_boxes** ("Kästchen im Bild") item.

### Media & audio
- Each item can carry **media**: upload an image or audio file, pick from the already-uploaded asset library, set **alt text** (accessibility).
- On text items you can **generate TTS audio** ("🎙️ Vorlesen generieren" and "🐢 Langsam") via `/api/llm/tts`; generated audio attaches to the item and can be removed again.
- A `VORLESETEXT` marker in a text block makes it the read-along text for attached audio (collapsible audio strip, always shown on top of the worksheet, never next to the questions).
- Audio playback policy for **live worksheets** is set in the live dashboard: play on teacher device only / on pupils' devices, allow replay, limit number of plays, and set a per-page timer (see Live Worksheets below).

## 5. Pages ("Seiten")

The **Seiten** card groups items into pages:

- **Modus**: `free` (all items on one scroll page) or `sequential` (pupils get one page at a time, submit, then next page).
- **Mindestprozent** (`pageMinPercent`, default **80**): in sequential mode a page is passed when the pupil reached at least this % **or** answered everything with content. Below the threshold (and not fully answered) the page must be redone — the whole worksheet resets to blank for input.
- **Name rejoin** (`nameRejoin`, default on): a pupil who entered a name once and accidentally closes the browser can rejoin with the **same name** and resumes where they left off (temporary per-worksheet user).
- **Layout per page**: `auto` / `single` / `split` — `split` shows text left, tasks right (landscape iPad reading exercises).

## 6. Worksheet settings ("Einstellungen")

| Setting | DE label | Effect |
|---|---|---|
| `instantFeedback` | Sofortiges Feedback | Immediate right/wrong per item |
| `shuffleItems` | Aufgaben mischen | Shuffle item order per pupil |
| `showResults` | Ergebnis nach Abgabe zeigen | Green/red result bar ("Result: 5 of 6 correct (83%) — Passed!") after submit |
| `allowReview` | Erneut ansehen erlauben | Review answers after submit |
| `showAnswers` | Lösungen zeigen | Reveal solutions in review/result |
| `warnUnanswered` | Bei offenen Fragen warnen | Warn before submit if items unanswered |
| `requireName` | Namen verlangen | Pupil must enter a name to start |
| `timeLimitMinutes` | Zeitlimit (Minuten) | Optional overall timer |
| `practice` | Übungsmodus (nicht gewertet) | Not graded / not in history as exam |
| `nameRejoin` | Erneut mit gleichem Namen fortsetzen | Resume on rejoin with same name |
| `accessibility` | Barrierefreiheit | `tts` (read-aloud), `starQuestions` (star difficult items), `fontScale` (A-/A+), `lrs` (syllable markers in text) |
| `defaultPageLayout` | Split-View Modus | worksheet-wide default for pages with layout `auto` (`auto`/`single`/`split`) |

## 7. Result view for pupils (what settings produce)

On submit the pupil sees a result box, e.g. **"Result: 5 of 6 correct (83%) — Passed! On to the next page."** rendered as a **green/red bar** (83% green / 17% red), per-item ✓/✗ marks, and — if `showAnswers`/`allowReview` — the correct solutions per item (including text-gap solutions).

## 8. Live Worksheets ("Live Worksheet" button in dashboard → Actions)

From the teacher dashboard (**Actions** column of a session/assignment, or the Live button) you open `/l/<code>`:

- Shows a **QR code + join code** so pupils join with their names.
- You press **Start** to open the first page for everyone; **Next Task** advances page by page.
- **Live feed**: per task you see how many pupils answered right (green bar) / wrong (red bar), updated constantly.
- **Audio control**: play audio on your teacher device only or on all pupil devices; allow/deny replay and set max plays.
- **Timer**: set a per-page countdown.
- **Check button ("Prüfen")**: check the current page/task/worksheet individually; toggle **show/hide solution**; see overall percentage/grade.
- **Layout**: choose split view (text left / tasks right) for reading exercises.
- **End result export**: CSV export of the live session; the **unique URL stays accessible after the session ends** and results remain viewable later.

## 9. History ("Verlauf" — clock icon in dashboard Actions)

`/teacher/history` lists every assignment with completion state. Click an entry to see **which pupil did the exercise and when**, watch them live while it is running, or — when done — see the exact worksheet with everything the pupil entered per task and whether it was correct/wrong.

## 10. AI helpers

- **"Arbeitsblatt mit KI generieren"** in the editor: generates a full worksheet draft from a prompt (via `/api/llm/generate-worksheet`); you review/edit before publishing.
- **Chatbot** (floating button, bottom-right corner): helps with editing & creating worksheets, explains item types and markup, and can create worksheets via its `create_worksheet` tool.
- **TTS generation** per text item (§4).
- **Writing task (KI-Feedback)**: pupils get AI pre-feedback on essays; you give the final grade.

## 11. Quick reference — gap syntax examples

```
The capital of France is <<Paris>>.
<<tea##tee>> is popular in England.        (## separates alternatives)
Water boils at <<100>> °C.                 (numeric gap, 1 pt default)
```

Points: each gap = points of the item (default 1). Case-insensitive matching; alternatives all accepted.
