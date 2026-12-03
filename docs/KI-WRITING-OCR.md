# KI Writing + OCR (handwritten essays → AI feedback)

Pupils can photograph a handwritten text and have it transcribed (OCR) into a
`writing` item, then use the normal KI feedback loop. Teachers can batch-OCR
a whole class (Korrekturblatt flow) in the writing monitor and trigger the KI
feedback per pupil.

## How it works

- **OCR is done by the configured vision LLM** (no separate OCR service):
  - Gemini: `inlineData` part; OpenRouter/Mistral: `image_url` content part
    (`server/llm/core.js`, `chatJson({ ..., image: { mime, base64 } })`).
  - Vision-capable models: any Gemini 2.x flash, OpenRouter
    `google/gemini-2.0-flash-exp:free`, Mistral `pixtral-*` (add to the
    mistral model list if needed). Text-only models will 4xx on image input.
- The OCR prompt (`buildOcrPrompt`) demands a **verbatim** transcription:
  spelling/grammar mistakes are kept, unreadable words become `[?]`, paragraph
  structure is preserved. The pupil can edit the text before sending it to
  the feedback loop — OCR is an input aid, never authoritative.

## Endpoints

| Endpoint | Who | Purpose |
|---|---|---|
| `POST /api/participant/assets` | participant | upload photo (PNG/JPEG/WebP, ≤15 MB) or audio (as before) |
| `POST /api/llm/writing-ocr` {assetId} | participant | OCR one photo → `{ text, confidence, language }` (rate limit 10/h) |
| `POST /api/llm/writing-feedback` {itemId, text} | participant | existing KI feedback loop (now also returns `errorTags` + `nextStep`) |
| `POST /api/llm/ocr-batch` {assetIds[], locale} | teacher | batch OCR up to 24 own photos (rate limit 5/h) |
| `POST /api/writing/transcript` {assignmentId, itemId, participantId, text, assetId?} | teacher | store/update the OCR transcript (table `writing_transcripts`, schema v14) |
| `POST /api/writing/feedback-for` {assignmentId, itemId, participantId, text?} | teacher | run the KI feedback loop on the transcript (or stored draft); stored pseudonymized in `writing_feedback` |
| `GET /api/writing/monitor/:assignmentId` | teacher | now includes `transcript` per participant+item |

## Feedback rubric: error tags (Korrekturblatt categories)

`buildWritingFeedbackPrompt` asks the model for `errorTags` with fixed codes
(`server/llm/prompts.js` `ERROR_CODES`):

- **R** Rechtschreibung/spelling · **G** Grammatik · **W** Wortschatz or L1
  (German interference) · **SB** Satzbau/Form · **Z** Zeichensetzung/Groß- &
  Kleinschreibung · **A** Aufgabe/Inhalt

plus a personalized `nextStep`. `sanitizeWritingFeedback` whitelists and
bounds them (≤12 tags, quote ≤80 chars, note ≤300 chars). The pupil UI
(`public/render/writing.js`) renders the tags with labels and the next step
in the feedback panel.

## UI

- Student writing item: **📷 Foto hochladen (OCR)** button (only when the
  player provides `uploadAsset`/`requestOcr` callbacks — `public/student.js`)
  → upload → OCR → text appended to the textarea (editable) → autosave.
- Teacher writing monitor (`/teacher/writing-monitor?id=…`): batch photo
  upload card → OCR results → per photo choose pupil + task → "Als Transkript
  speichern" and/or "Transkript speichern + KI-Feedback". Transcripts show on
  the pupil cards with a "KI-Feedback aus Transkript erzeugen" button.

## Privacy

- Assets are served publicly at `/assets/:id/:filename` (same as audio
  answers today) — do not upload photos with visible names/other pupils.
- The OCR request contains only the image, never the pupil's name; the
  feedback loop stays pseudonymized (name never sent to the LLM).

## Tests

`test/writing-ocr.test.js`: prompt/sanitizer units, vision request shapes for
gemini/openrouter (mocked fetch), and endpoint integration against a spawned
server + mock LLM (pupil OCR, teacher batch, transcript upsert, monitor,
feedback-for, word-box regression). `test/participant-assets.test.js` covers
photo upload acceptance + SVG rejection.
