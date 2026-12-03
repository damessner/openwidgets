// Writing tasks: AI feedback loops for students (pseudonymized, rate
// limited, stored per loop) and the teacher monitor for a live assignment.
import fs from 'node:fs';
import { all, now, one, run, uid } from '../db.js';
import { assertSameOrigin, badRequest, notFound, HttpError, json, readJson } from '../lib/http.js';
import { requireUser } from '../lib/auth.js';
import { definitionFromRow, requireOwnedAssignment, requireParticipantAuth } from './_helpers.js';
import { assetFile } from './assets.js';
import { chatJson, isLlmEnabled, llmRateLimit } from '../llm/core.js';
import { buildOcrPrompt, buildWritingFeedbackPrompt, sanitizeOcrResult, sanitizeWritingFeedback } from '../llm/prompts.js';
import { normalizeItem } from '../../shared/items/index.js';
import { findUsedWords } from '../../shared/items/writing.js';
import { log } from '../config.js';

const FEEDBACK_LIMIT_PER_HOUR = 10;

function writingItemOf(activityRow, itemId) {
  const definition = definitionFromRow(activityRow);
  const item = (definition.items || []).find((entry) => entry && entry.id === String(itemId));
  if (!item || item.type !== 'writing') return null;
  return normalizeItem(item);
}

const OCR_MAX_BYTES = 15 * 1024 * 1024;

/** Run one KI feedback loop for a writing item (pupil- or teacher-triggered).
 *  Always pseudonymized: only the text and config go to the LLM. */
async function runWritingFeedback({ participantId, item, activity, text }) {
  const definition = definitionFromRow(activity);
  const config = item.config;
  const existing = all(
    'SELECT * FROM writing_feedback WHERE participant_id = ? AND item_id = ? ORDER BY loop ASC',
    participantId, item.id,
  );
  const loop = existing.length + 1;
  const previous = existing.length ? JSON.parse(existing[existing.length - 1].feedback) : null;

  const { system, user: prompt } = buildWritingFeedbackPrompt({
    locale: definition.locale === 'en' ? 'en' : 'de',
    gradeLevel: config.gradeLevel,
    criteria: config.criteria,
    sourceText: config.sourceText,
    gradingGuide: config.gradingGuide,
    text,
    loop,
    previous,
    requiredWords: config.requiredWords,
  });
  const raw = await chatJson({ system, user: prompt, temperature: 0.5 });
  const feedback = sanitizeWritingFeedback(raw, config.criteria);
  feedback.loop = loop;
  // Deterministic word-box check (students see the same rule as the UI):
  // which required words are used / still missing in this draft.
  const wordCheck = Array.isArray(config.requiredWords) && config.requiredWords.length
    ? findUsedWords(text, config.requiredWords)
    : null;
  if (wordCheck) feedback.requiredWords = { used: wordCheck.used, missing: wordCheck.missing };

  run(
    'INSERT INTO writing_feedback (id, participant_id, item_id, loop, text, feedback, created_at) VALUES (?,?,?,?,?,?,?)',
    uid(), participantId, item.id, loop, text.slice(0, 100000), JSON.stringify(feedback), now(),
  );
  return { feedback, loop };
}

/** OCR one uploaded image asset via the vision LLM (verbatim transcription). */
async function ocrAssetImage(assetRow, locale) {
  const file = assetFile(assetRow.id);
  if (!file) throw notFound('asset_not_found');
  let bytes;
  try {
    bytes = await fs.promises.readFile(file);
  } catch {
    throw notFound('asset_not_found');
  }
  if (!bytes || bytes.length === 0) throw badRequest('empty_file', 'The uploaded file is empty');
  if (bytes.length > OCR_MAX_BYTES) throw badRequest('file_too_large', 'Image is too large (max 15 MB)');
  const { system, user } = buildOcrPrompt({ locale });
  const raw = await chatJson({
    system,
    user,
    temperature: 0.1,
    image: { mime: String(assetRow.mime || 'image/jpeg'), base64: bytes.toString('base64') },
  });
  return sanitizeOcrResult(raw);
}

export function register(router) {
  // -------------------------------------------------------------------------
  // Student: request an interim AI feedback loop for a writing item.
  // Pseudonymized: the pupil's name is never sent to the LLM.
  // -------------------------------------------------------------------------
  router.post('/api/llm/writing-feedback', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    if (!isLlmEnabled()) throw new HttpError(409, 'llm_disabled', 'LLM features are not configured (admin settings)');
    llmRateLimit(`llm-writing:${participant.id}`, FEEDBACK_LIMIT_PER_HOUR);
    const body = await readJson(req, 256 * 1024);

    const item = writingItemOf(activity, body.itemId);
    if (!item) throw badRequest('not_a_writing_item', 'itemId is not a writing task of this activity');
    const text = String(body.text || '');
    if (text.trim().length < 10) {
      throw badRequest('text_too_short', 'Write at least a few words before asking for feedback');
    }
    if (text.length > 100000) throw badRequest('text_too_long', 'Text is too long');
    if (participant.status !== 'in_progress') {
      throw new HttpError(409, 'attempt_submitted', 'This attempt has already been submitted');
    }

    const { feedback, loop } = await runWritingFeedback({ participantId: participant.id, item, activity, text });
    log(`LLM: writing feedback loop ${loop} for participant ${participant.id}, item ${item.id} (pseudonymized)`);
    json(res, 200, { feedback, loop });
  });

  // -------------------------------------------------------------------------
  // Student: OCR a photo of a handwritten text (vision LLM) → verbatim text.
  // The pupil gets the text back and can edit it before asking for feedback.
  // -------------------------------------------------------------------------
  router.post('/api/llm/writing-ocr', async (req, res) => {
    assertSameOrigin(req);
    const { participant, activity } = requireParticipantAuth(req);
    if (!isLlmEnabled()) throw new HttpError(409, 'llm_disabled', 'LLM features are not configured (admin settings)');
    llmRateLimit(`llm-ocr:${participant.id}`, 10);
    const body = await readJson(req, 16 * 1024);
    const assetId = String(body.assetId || '');
    const asset = assetId ? one('SELECT * FROM assets WHERE id = ?', assetId) : null;
    if (!asset || !String(asset.mime || '').startsWith('image/')) {
      throw badRequest('not_an_image', 'assetId must reference an uploaded photo (PNG/JPEG/WebP)');
    }
    const locale = definitionFromRow(activity).locale === 'en' ? 'en' : 'de';
    const result = await ocrAssetImage(asset, locale);
    log(`LLM: OCR asset ${asset.id} for participant ${participant.id} (${result.text.length} chars, conf=${result.confidence})`);
    json(res, 200, { assetId: asset.id, ...result });
  });

  // -------------------------------------------------------------------------
  // Student: list own feedback loops for an item (e.g. in the result view)
  // -------------------------------------------------------------------------
  router.get('/api/llm/writing-feedback/:itemId', async (req, res, params) => {
    const { participant } = requireParticipantAuth(req);
    const rows = all(
      'SELECT loop, feedback, created_at FROM writing_feedback WHERE participant_id = ? AND item_id = ? ORDER BY loop ASC',
      participant.id, String(params.itemId || ''),
    ).map((row) => ({ loop: row.loop, feedback: JSON.parse(row.feedback), createdAt: row.created_at }));
    json(res, 200, { loops: rows });
  });

  // -------------------------------------------------------------------------
  // Teacher: batch OCR of uploaded photos (Korrekturblatt flow: photograph
  // the class's handwritten essays, upload as teacher assets, transcribe all).
  // -------------------------------------------------------------------------
  router.post('/api/llm/ocr-batch', async (req, res) => {
    assertSameOrigin(req);
    const user = requireUser(req);
    if (!isLlmEnabled()) throw new HttpError(409, 'llm_disabled', 'LLM features are not configured (admin settings)');
    llmRateLimit(`llm-ocr-batch:${user.id}`, 5);
    const body = await readJson(req, 64 * 1024);
    const ids = (Array.isArray(body.assetIds) ? body.assetIds : []).map(String).filter(Boolean).slice(0, 24);
    if (!ids.length) throw badRequest('no_assets', 'assetIds must be a non-empty array (max 24)');
    const locale = body.locale === 'en' ? 'en' : 'de';
    const results = [];
    for (const id of ids) {
      const asset = one('SELECT * FROM assets WHERE id = ?', id);
      if (!asset || !String(asset.mime || '').startsWith('image/')) {
        results.push({ assetId: id, error: 'not_an_image' });
        continue;
      }
      if (user.role !== 'admin' && asset.owner_id !== user.id) {
        results.push({ assetId: id, error: 'forbidden' });
        continue;
      }
      try {
        const r = await ocrAssetImage(asset, locale);
        results.push({ assetId: id, filename: asset.filename, ...r });
      } catch (error) {
        results.push({ assetId: id, filename: asset.filename, error: (error && error.code) || 'ocr_failed' });
      }
    }
    json(res, 200, { results });
  });

  // -------------------------------------------------------------------------
  // Teacher: store an OCR transcript for a pupil's writing item (from a photo).
  // -------------------------------------------------------------------------
  router.post('/api/writing/transcript', async (req, res) => {
    assertSameOrigin(req);
    requireUser(req);
    const body = await readJson(req, 256 * 1024);
    const { assignment, activity } = requireOwnedAssignment(req, String(body.assignmentId || ''));
    const item = writingItemOf(activity, body.itemId);
    if (!item) throw badRequest('not_a_writing_item', 'itemId is not a writing task of this activity');
    const participant = one('SELECT * FROM participants WHERE id = ? AND assignment_id = ?', String(body.participantId || ''), assignment.id);
    if (!participant) throw notFound('participant_not_found');
    const text = String(body.text || '').trim();
    if (text.length < 3) throw badRequest('text_too_short', 'Transcript text is too short');
    if (text.length > 20000) throw badRequest('text_too_long', 'Transcript text is too long (max 20000 chars)');
    let assetId = body.assetId ? String(body.assetId) : null;
    if (assetId) {
      const asset = one('SELECT id FROM assets WHERE id = ?', assetId);
      if (!asset) throw badRequest('asset_not_found', 'Unknown assetId');
    } else {
      assetId = null;
    }
    const ts = now();
    const existing = one('SELECT * FROM writing_transcripts WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
    if (existing) {
      run('UPDATE writing_transcripts SET text = ?, asset_id = ?, updated_at = ? WHERE id = ?', text, assetId, ts, existing.id);
    } else {
      run(
        'INSERT INTO writing_transcripts (id, assignment_id, participant_id, item_id, asset_id, text, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        uid(), assignment.id, participant.id, item.id, assetId, text, ts, ts,
      );
    }
    const row = one('SELECT * FROM writing_transcripts WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
    json(res, 200, {
      transcript: { id: row.id, itemId: row.item_id, participantId: row.participant_id, assetId: row.asset_id, text: row.text, updatedAt: row.updated_at },
    });
  });

  // -------------------------------------------------------------------------
  // Teacher: run the KI feedback loop on a pupil's (OCR'd) text — e.g. right
  // after batch OCR, so pupils see feedback in their result view.
  // -------------------------------------------------------------------------
  router.post('/api/writing/feedback-for', async (req, res) => {
    assertSameOrigin(req);
    const user = requireUser(req);
    if (!isLlmEnabled()) throw new HttpError(409, 'llm_disabled', 'LLM features are not configured (admin settings)');
    llmRateLimit(`llm-writing-for:${user.id}`, 20);
    const body = await readJson(req, 256 * 1024);
    const { assignment, activity } = requireOwnedAssignment(req, String(body.assignmentId || ''));
    const item = writingItemOf(activity, body.itemId);
    if (!item) throw badRequest('not_a_writing_item', 'itemId is not a writing task of this activity');
    const participant = one('SELECT * FROM participants WHERE id = ? AND assignment_id = ?', String(body.participantId || ''), assignment.id);
    if (!participant) throw notFound('participant_not_found');
    let text = String(body.text || '').trim();
    if (!text) {
      const tr = one('SELECT text FROM writing_transcripts WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
      if (tr) text = tr.text;
    }
    if (!text) {
      const resp = one('SELECT response FROM responses WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
      if (resp) {
        try { text = String(JSON.parse(resp.response || '{}').text || ''); } catch { /* ignore */ }
      }
    }
    if (text.length < 10) {
      throw badRequest('text_too_short', 'No text available for this pupil yet — pass text or store an OCR transcript first');
    }
    const { feedback, loop } = await runWritingFeedback({ participantId: participant.id, item, activity, text });
    log(`LLM: writing feedback loop ${loop} for participant ${participant.id}, item ${item.id} (teacher-triggered, pseudonymized)`);
    json(res, 200, { feedback, loop });
  });

  // -------------------------------------------------------------------------
  // Teacher: monitor a live writing assignment — drafts, loops, progress.
  // -------------------------------------------------------------------------
  router.get('/api/writing/monitor/:assignmentId', async (req, res, params) => {
    requireUser(req);
    const { assignment, activity } = requireOwnedAssignment(req, params.assignmentId);
    const definition = definitionFromRow(activity);
    const writingItems = (definition.items || []).filter((item) => item && item.type === 'writing');

    const participants = all(
      `SELECT p.id, p.name, p.status, p.score, p.max_score, p.submitted_at, p.last_seen_at
       FROM participants p WHERE p.assignment_id = ? ORDER BY p.name COLLATE NOCASE`,
      assignment.id,
    );
    const result = [];
    for (const participant of participants) {
      const responses = all('SELECT item_id, response, updated_at FROM responses WHERE participant_id = ?', participant.id);
      const byItem = new Map(responses.map((row) => [row.item_id, row]));
      const loops = all(
        'SELECT item_id, loop, text, feedback, created_at FROM writing_feedback WHERE participant_id = ? ORDER BY item_id, loop ASC',
        participant.id,
      );
      const transcripts = all('SELECT * FROM writing_transcripts WHERE participant_id = ?', participant.id);
      const trByItem = new Map(transcripts.map((row) => [row.item_id, row]));
      const items = writingItems.map((item) => {
        const responseRow = byItem.get(item.id);
        const itemLoops = loops.filter((row) => row.item_id === item.id).map((row) => ({
          loop: row.loop,
          createdAt: row.created_at,
          feedback: JSON.parse(row.feedback),
        }));
        const currentText = responseRow ? String(JSON.parse(responseRow.response || '{}').text || '') : '';
        const latest = itemLoops.length ? itemLoops[itemLoops.length - 1].feedback : null;
        return {
          itemId: item.id,
          stem: item.stem,
          criteria: item.config.criteria,
          draft: currentText.slice(0, 400),
          draftWords: currentText.trim() ? currentText.trim().split(/\s+/).length : 0,
          lastSavedAt: responseRow ? responseRow.updated_at : null,
          loopCount: itemLoops.length,
          latestFeedback: latest,
          loops: itemLoops,
          transcript: (() => {
            const tr = trByItem.get(item.id);
            return tr ? { text: tr.text, assetId: tr.asset_id, updatedAt: tr.updated_at } : null;
          })(),
        };
      });
      result.push({
        participantId: participant.id,
        name: participant.name,
        status: participant.status,
        score: participant.score,
        maxScore: participant.max_score,
        submittedAt: participant.submitted_at,
        lastSeenAt: participant.last_seen_at,
        items,
      });
    }
    json(res, 200, {
      assignment: { id: assignment.id, code: assignment.code, title: assignment.title },
      activityTitle: definition.title,
      writingItems: writingItems.map((item) => ({ id: item.id, stem: item.stem })),
      participants: result,
    });
  });
}
