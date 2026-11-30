// Student / participant API — CONTRACT.md §5.4.
// Server-authoritative grading: every save re-scores from the canonical response
// with the shared scorers. Student payloads are built from sanitizeActivity().
import { config } from '../config.js';
import { all, now, one, run, tx, uid } from '../db.js';
import { isPageUnlocked, pageResultsFor, requireParticipantAuth, tokenHash } from './_helpers.js';
import {
  assertSameOrigin,
  badRequest,
  clientIp,
  conflict,
  HttpError,
  json,
  notFound,
  rateLimited,
  readJson,
} from '../lib/http.js';
import { touchPresence } from '../lib/events.js';
import { activityStats, itemIsScoreable, pageOfItem } from '../../shared/activity.js';
import { getType, normalizeResponse, scoreItem } from '../../shared/items/index.js';
import {
  definitionFromRow,
  finalizeSubmission,
  findAssignmentByCode,
  newParticipantToken,
  participantFlags,
  publishParticipantEvent,
  publishResponseEvent,
  recomputeTotals,
  resultPayload,
  roundScore,
  sanitizedActivityFor,
  settingsFor,
  timeLimitInfo,
} from './_helpers.js';

/** Full student payload shared by join / resume / redo (pages included). */
function fullPayload(participantRow, assignmentRow, activityRow) {
  const sanitized = sanitizedActivityFor(assignmentRow, activityRow);
  const settings = settingsFor(assignmentRow, definitionFromRow(activityRow));
  return {
    participant: {
      id: participantRow.id,
      name: participantRow.name,
      status: participantRow.status,
      score: roundScore(participantRow.score),
      maxScore: roundScore(participantRow.max_score),
      startedAt: participantRow.started_at,
      submittedAt: participantRow.submitted_at || null,
    },
    assignment: {
      code: assignmentRow.code,
      title: assignmentRow.title,
      template: activityRow.template,
      locale: activityRow.locale,
      settings,
      status: assignmentRow.status,
    },
    activity: {
      title: sanitized.title,
      description: sanitized.description,
      settings: sanitized.settings,
      items: sanitized.items,
      pages: sanitized.pages || null,
    },
    responses: responsesFor(participantRow.id),
    flags: participantFlags(participantRow),
    pageResults: pageResultsFor(participantRow.id),
    class: classLinkForParticipant(participantRow),
  };
}
import {
  classLinkForParticipant,
  classParticipantByToken,
  classParticipantOfStudent,
  enforceClassUnlock,
  enforceClassUnlockForParticipant,
  sequenceClassesForAssignment,
} from './classes.js';
import { getStudent } from '../lib/students.js';

const MAX_PARTICIPANTS_PER_ASSIGNMENT = 500;
const JOIN_LIMIT_PER_IP = 30;
const SAVE_LIMIT_PER_TOKEN = 120;
const SUBMIT_LIMIT_PER_TOKEN = 5;
const RATE_WINDOW_MS = 60000;
const windows = new Map(); // key -> { count, resetAt }

function checkRateLimit(key, limit) {
  const nowMs = Date.now();
  const entry = windows.get(key);
  if (windows.size > 5000) {
    for (const [candidate, value] of windows) {
      if (value.resetAt < nowMs) windows.delete(candidate);
    }
  }
  if (!entry || entry.resetAt < nowMs) {
    windows.set(key, { count: 1, resetAt: nowMs + RATE_WINDOW_MS });
    return;
  }
  if (entry.count >= limit) throw rateLimited();
  entry.count += 1;
}

function participantTokenKey(req) {
  const header = req.headers['x-participant-token'];
  const token = Array.isArray(header) ? header[0] : header;
  return tokenHash(token || '');
}

function participantResponseJson(row) {
  return {
    itemId: row.item_id,
    response: JSON.parse(row.response || '{}'),
    result: {
      correct: !!row.correct,
      autoScore: roundScore(row.auto_score),
      maxScore: roundScore(row.max_score),
      needsManual: !!row.needs_manual,
    },
  };
}

function responsesFor(participantId) {
  return all('SELECT * FROM responses WHERE participant_id = ? ORDER BY updated_at ASC', participantId).map(
    participantResponseJson,
  );
}

function touchLastSeen(participantRow, assignmentRow, activityRow) {
  const timestamp = now();
  run('UPDATE participants SET last_seen_at = ? WHERE id = ?', timestamp, participantRow.id);
  participantRow.last_seen_at = timestamp;
  if (touchPresence(participantRow.id, assignmentRow.id)) {
    publishParticipantEvent(assignmentRow, activityRow, participantRow, 'presence');
  }
}

function joinAssignmentInfo(assignmentRow, activityRow) {
  const definition = definitionFromRow(activityRow);
  const settings = settingsFor(assignmentRow, definition);
  const seqClasses = sequenceClassesForAssignment(assignmentRow.id);
  return {
    assignment: {
      code: assignmentRow.code,
      title: assignmentRow.title,
      template: activityRow.template,
      locale: activityRow.locale,
      status: assignmentRow.status,
      requireName: settings.requireName !== false,
      // When the assignment is gated by a sequence class, direct joins are
      // rejected — tell the client where to go instead.
      classCode: seqClasses.length > 0 ? seqClasses[0].code : null,
    },
    activity: { title: definition.title, description: definition.description },
  };
}

async function readSmallJson(req, bytes = 64 * 1024) {
  return readJson(req, bytes);
}

export function register(router) {
  // -------------------------------------------------------------------------
  // Join info (public, teacher-facing share link landing)
  // -------------------------------------------------------------------------
  router.get('/api/join/:code', async (req, res, params) => {
    const assignment = findAssignmentByCode(params.code);
    if (!assignment) throw notFound('invalid_code');
    const activity = one('SELECT * FROM activities WHERE id = ?', assignment.activity_id);
    if (!activity) throw notFound('invalid_code');
    json(res, 200, joinAssignmentInfo(assignment, activity));
  });

  // -------------------------------------------------------------------------
  // Join (creates a participant + returns the sanitized activity)
  // -------------------------------------------------------------------------
  router.post('/api/join', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req, config.trustProxy);
    checkRateLimit(`join:${ip || 'unknown'}`, JOIN_LIMIT_PER_IP);
    const body = await readSmallJson(req, 32 * 1024);

    const assignment = findAssignmentByCode(body.code);
    if (!assignment) throw notFound('invalid_code');
    if (assignment.status !== 'open') throw conflict('assignment_closed', 'This assignment is closed');

    const activity = one('SELECT * FROM activities WHERE id = ?', assignment.activity_id);
    if (!activity) throw notFound('invalid_code');

    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);

    const countRow = one('SELECT COUNT(*) AS c FROM participants WHERE assignment_id = ?', assignment.id);
    if (countRow && countRow.c >= MAX_PARTICIPANTS_PER_ASSIGNMENT) {
      throw new HttpError(409, 'participant_limit_reached', 'This assignment has reached the participant limit');
    }

    // Logged-in student account: name comes from the account; if the
    // assignment belongs to one of the student's classes, link the attempt to
    // the roster entry (and enforce the class unlock rules for it).
    const student = getStudent(req);
    const studentId = student ? student.id : null;

    let name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name && student) name = student.name;
    if (!name) {
      if (settings.requireName !== false) throw badRequest('name_required', 'Please enter your name');
      name = definition.locale === 'en' ? 'Guest' : 'Gast';
    }
    if (name.length > 80) throw badRequest('invalid_name', 'Name must be at most 80 characters');

    // Sequence-class gate: assignments bundled in a published sequence class
    // may only be joined through the class, and only when unlocked there.
    let classParticipant = enforceClassUnlock(assignment, body.classToken);
    if (!classParticipant && student) {
      const seqClasses = sequenceClassesForAssignment(assignment.id);
      for (const cls of seqClasses) {
        const cp = classParticipantOfStudent(cls.id, student.id);
        if (cp) {
          classParticipant = enforceClassUnlockForParticipant(assignment, cp);
          break;
        }
      }
      if (!classParticipant && seqClasses.length > 0) {
        throw new HttpError(403, 'class_required', 'This assignment is part of a class — join it through the class link', {
          classCode: seqClasses[0].code,
        });
      }
    }
    if (!classParticipant) {
      // Free-order classes don't gate the join, but attempts made through the
      // class lobby (class token) or by a rostered student account should still
      // be linked to the roster entry — otherwise class statistics would miss
      // them.
      const freeClasses = all(
        `SELECT c.* FROM classes c JOIN class_items ci ON ci.class_id = c.id
         WHERE ci.assignment_id = ? AND c.status = 'published' AND c.order_mode = 'free'`,
        assignment.id,
      );
      if (freeClasses.length > 0) {
        const tokenCp = body.classToken ? classParticipantByToken(body.classToken) : null;
        if (tokenCp && freeClasses.some((cls) => cls.id === tokenCp.class_id)) {
          classParticipant = tokenCp;
        } else if (student) {
          for (const cls of freeClasses) {
            const cp = classParticipantOfStudent(cls.id, student.id);
            if (cp) {
              classParticipant = cp;
              break;
            }
          }
        }
      }
    }

    // Name-based rejoin: an anonymous in-progress attempt with the same name
    // resumes instead of starting a second one (fresh token, same participant —
    // tokens are stored hashed, so a new raw token is minted for the row).
    if (name && settings.nameRejoin !== false && !student) {
      const existing = one(
        `SELECT * FROM participants WHERE assignment_id = ? AND status = 'in_progress' AND student_id IS NULL AND lower(name) = lower(?)
         ORDER BY started_at DESC LIMIT 1`,
        assignment.id,
        name,
      );
      if (existing) {
        const resumeToken = newParticipantToken();
        run('UPDATE participants SET token_hash = ?, last_seen_at = ? WHERE id = ?', tokenHash(resumeToken), now(), existing.id);
        const fresh = one('SELECT * FROM participants WHERE id = ?', existing.id);
        touchPresence(fresh.id, assignment.id);
        publishParticipantEvent(assignment, activity, fresh, 'joined');
        json(res, 200, { participantToken: resumeToken, resumed: true, ...fullPayload(fresh, assignment, activity) });
        return;
      }
    }

    const rawToken = newParticipantToken();
    const id = uid();
    const timestamp = now();
    const stats = activityStats(definition);
    // Data minimisation: participant IP / user agent are intentionally NOT
    // stored (minors, DSGVO). The columns stay NULL for a future opt-in.
    run(
      'INSERT INTO participants (id, assignment_id, class_participant_id, student_id, name, token_hash, status, started_at, submitted_at, last_seen_at, score, max_score, flags, ip, user_agent) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      assignment.id,
      classParticipant ? classParticipant.id : null,
      studentId,
      name,
      tokenHash(rawToken),
      'in_progress',
      timestamp,
      null,
      timestamp,
      0,
      roundScore(stats.maxScore),
      '[]',
      null,
      null,
    );
    const participant = one('SELECT * FROM participants WHERE id = ?', id);
    touchPresence(id, assignment.id);
    publishParticipantEvent(assignment, activity, participant, 'joined');

    const payload = fullPayload(participant, assignment, activity);
    json(res, 200, {
      participantToken: rawToken,
      resumed: false,
      ...payload,
      participant: { ...payload.participant, username: student ? student.username : null },
    });
  });

  // -------------------------------------------------------------------------
  // Current participant state (resume / reload)
  // -------------------------------------------------------------------------
  router.get('/api/participant', async (req, res) => {
    const { participant, assignment, activity } = requireParticipantAuth(req);
    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);

    let current = participant;
    const limit = timeLimitInfo(settings, participant);
    if (limit.expired && current.status === 'in_progress') {
      const finalized = finalizeSubmission(current);
      current = finalized.participant;
      publishParticipantEvent(assignment, activity, current, 'submitted');
    } else {
      touchLastSeen(current, assignment, activity);
      current = one('SELECT * FROM participants WHERE id = ?', current.id);
    }

    json(res, 200, fullPayload(current, assignment, activity));
  });

  // -------------------------------------------------------------------------
  // Save one response (server-authoritative scoring, time limit, SSE)
  // -------------------------------------------------------------------------
  router.put('/api/participant/responses/:itemId', async (req, res, params) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    checkRateLimit(`save:${participantTokenKey(req)}`, SAVE_LIMIT_PER_TOKEN);
    const body = await readJson(req, 256 * 1024);

    if (participant.status !== 'in_progress') {
      throw conflict('attempt_submitted', 'This attempt has already been submitted');
    }
    if (assignment.status !== 'open') {
      throw conflict('assignment_closed', 'This assignment is closed');
    }

    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);

    const limit = timeLimitInfo(settings, participant);
    if (limit.expired) {
      const finalized = finalizeSubmission(participant);
      publishParticipantEvent(assignment, activity, finalized.participant, 'submitted');
      throw new HttpError(409, 'time_expired', 'The time limit has expired and the attempt was submitted');
    }

    const rawItem = definition.items.find((item) => item.id === String(params.itemId));
    if (!rawItem) throw notFound('item_not_found');
    // Paged sequential worksheets: only items of the unlocked page accept responses.
    const pages = definition.pages;
    if (Array.isArray(pages) && pages.length > 0 && settings.pagesMode === 'sequential') {
      const page = pageOfItem(pages, rawItem.id);
      if (page && !isPageUnlocked(pages, pageResultsFor(participant.id), page.id)) {
        throw new HttpError(409, 'page_locked', 'This page is locked — finish the previous pages first');
      }
    }
    const module = getType(rawItem.type);
    // text blocks become scoreable when they contain <<gap>> markers
    if (!module || !itemIsScoreable(rawItem)) {
      throw badRequest('invalid_response', 'This item does not accept a response');
    }
    const item = module.normalizeItem(rawItem);

    let canonical;
    try {
      canonical = normalizeResponse(item, body.response === undefined ? {} : body.response);
    } catch (error) {
      throw new HttpError(400, 'invalid_response', error && error.message ? error.message : 'Invalid response');
    }

    const scored = scoreItem(item, canonical);
    const existing = one(
      'SELECT * FROM responses WHERE participant_id = ? AND item_id = ?',
      participant.id,
      item.id,
    );
    const updatedAt = now();
    if (existing) {
      run(
        'UPDATE responses SET response = ?, auto_score = ?, max_score = ?, correct = ?, needs_manual = ?, updated_at = ? WHERE id = ?',
        JSON.stringify(canonical),
        scored.autoScore,
        scored.maxScore,
        scored.correct ? 1 : 0,
        scored.needsManual ? 1 : 0,
        updatedAt,
        existing.id,
      );
    } else {
      run(
        'INSERT INTO responses (id, participant_id, item_id, response, auto_score, max_score, correct, needs_manual, feedback, manual_score, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        uid(),
        participant.id,
        item.id,
        JSON.stringify(canonical),
        scored.autoScore,
        scored.maxScore,
        scored.correct ? 1 : 0,
        scored.needsManual ? 1 : 0,
        '',
        null,
        updatedAt,
      );
    }

    const totals = recomputeTotals(participant.id);
    const stored = one('SELECT * FROM responses WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
    publishResponseEvent(assignment, participant, item.id, stored, totals);
    touchLastSeen(participant, assignment, activity);

    const result = {
      correct: !!stored.correct,
      autoScore: roundScore(stored.auto_score),
      maxScore: roundScore(stored.max_score),
      needsManual: !!stored.needs_manual,
    };
    // Some types expose a student-safe detail (e.g. hangman revealed letters,
    // crossword per-cell flags) for instant feedback — never answer keys.
    if (module && typeof module.safeDetail === 'function') {
      const safe = module.safeDetail(scored.detail);
      if (safe) result.detail = safe;
    }
    json(res, 200, {
      saved: true,
      result,
      score: totals.score,
      maxScore: totals.maxScore,
    });
  });

  // -------------------------------------------------------------------------
  // Heartbeat (presence, throttled SSE)
  // -------------------------------------------------------------------------
  router.post('/api/participant/heartbeat', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    touchLastSeen(participant, assignment, activity);
    json(res, 200, { ok: true });
  });

  // -------------------------------------------------------------------------
  // Starred questions ("flags")
  // -------------------------------------------------------------------------
  router.post('/api/participant/flags', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    const body = await readSmallJson(req, 32 * 1024);
    if (!Array.isArray(body.flags)) throw badRequest('invalid_flags', 'flags must be an array of item ids');

    const definition = definitionFromRow(activity);
    const known = new Set(definition.items.map((item) => item.id));
    const flags = [];
    for (const value of body.flags) {
      if (typeof value === 'string' && known.has(value) && !flags.includes(value)) flags.push(value);
      if (flags.length >= 300) break;
    }
    run('UPDATE participants SET flags = ?, last_seen_at = ? WHERE id = ?', JSON.stringify(flags), now(), participant.id);
    participant.flags = JSON.stringify(flags);
    participant.last_seen_at = now();
    publishParticipantEvent(assignment, activity, participant, 'flags');
    json(res, 200, { flags });
  });

  // -------------------------------------------------------------------------
  // Submit
  // -------------------------------------------------------------------------
  router.post('/api/participant/submit', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    checkRateLimit(`submit:${participantTokenKey(req)}`, SUBMIT_LIMIT_PER_TOKEN);
    const body = await readSmallJson(req, 16 * 1024);

    if (participant.status !== 'in_progress') {
      throw conflict('attempt_submitted', 'This attempt has already been submitted');
    }
    if (body.confirm !== true) {
      throw badRequest('confirmation_required', 'Submit requires { "confirm": true }');
    }

    const finalized = finalizeSubmission(participant);
    publishParticipantEvent(assignment, activity, finalized.participant, 'submitted');
    json(res, 200, resultPayload(finalized.participant, assignment, activity));
  });

  // -------------------------------------------------------------------------
  // Reopen (practice mode only: lets a student retry an ungraded attempt)
  // -------------------------------------------------------------------------
  router.post('/api/participant/reopen', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);
    if (!settings.practice) throw conflict('not_practice', 'Only practice assignments can be reopened');
    if (participant.status === 'in_progress') throw conflict('already_open', 'The attempt is still open');
    run(
      "UPDATE participants SET status = 'in_progress', submitted_at = NULL, last_seen_at = ? WHERE id = ?",
      now(),
      participant.id,
    );
    const fresh = one('SELECT * FROM participants WHERE id = ?', participant.id);
    publishParticipantEvent(assignment, activity, fresh, 'reopened');
    json(res, 200, {
      participant: {
        id: fresh.id,
        name: fresh.name,
        status: fresh.status,
        score: roundScore(fresh.score),
        maxScore: roundScore(fresh.max_score),
      },
    });
  });

  // -------------------------------------------------------------------------
  // Page submit (paged worksheets, sequential mode): scores one page and
  // decides pass/redo. Passed = all page items answered OR >= pageMinPercent.
  // -------------------------------------------------------------------------
  router.post('/api/participant/pages/:pageId/submit', async (req, res, params) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    checkRateLimit(`pagesubmit:${participantTokenKey(req)}`, 20);
    await readSmallJson(req, 16 * 1024);

    if (participant.status !== 'in_progress') throw conflict('attempt_submitted', 'This attempt has already been submitted');
    if (assignment.status !== 'open') throw conflict('assignment_closed', 'This assignment is closed');

    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);
    const pages = definition.pages;
    if (!Array.isArray(pages) || pages.length === 0) throw badRequest('no_pages', 'This worksheet has no pages');

    const pageIndex = pages.findIndex((page) => page.id === String(params.pageId));
    if (pageIndex === -1) throw notFound('page_not_found');
    const page = pages[pageIndex];
    if (settings.pagesMode === 'sequential' && !isPageUnlocked(pages, pageResultsFor(participant.id), page.id)) {
      throw new HttpError(409, 'page_locked', 'Finish the previous pages first');
    }

    const byId = new Map(definition.items.map((item) => [item.id, item]));
    const scoreable = page.itemIds.map((itemId) => byId.get(itemId)).filter((item) => item && itemIsScoreable(item));
    const rows = all('SELECT * FROM responses WHERE participant_id = ?', participant.id);
    const byItem = new Map(rows.map((row) => [row.item_id, row]));

    // "answered" must mean a real answer: auto-saved empty responses (e.g.
    // untouched text gaps {gaps:{g1:""}}) must NOT count, otherwise the
    // "all answered → passed" rule passes pages nobody actually filled in.
    const responseHasContent = (raw) => {
      const walk = (value) => {
        if (typeof value === 'string') return value.trim() !== '';
        if (Array.isArray(value)) return value.some(walk);
        if (value && typeof value === 'object') return Object.values(value).some(walk);
        return value !== null && value !== undefined && value !== false && value !== 0;
      };
      try {
        return walk(JSON.parse(raw));
      } catch {
        return String(raw || '').trim() !== '';
      }
    };

    let correct = 0;
    let answered = 0;
    const total = scoreable.length;
    for (const item of scoreable) {
      const row = byItem.get(item.id);
      if (row && responseHasContent(row.response)) {
        answered += 1;
        if (row.correct) correct += 1;
      }
    }
    const wrong = Math.max(0, total - correct);
    const percent = total > 0 ? roundScore((correct / total) * 100) : 0;
    const minPercent = Number.isFinite(Number(settings.pageMinPercent)) ? Number(settings.pageMinPercent) : 80;
    const passed = total > 0 && (answered === total || percent >= minPercent);

    const submittedAt = now();
    const existing = one('SELECT id FROM page_results WHERE participant_id = ? AND page_id = ?', participant.id, page.id);
    if (existing) {
      run(
        'UPDATE page_results SET correct = ?, wrong = ?, answered = ?, total = ?, percent = ?, passed = ?, submitted_at = ? WHERE id = ?',
        correct, wrong, answered, total, percent, passed ? 1 : 0, submittedAt, existing.id,
      );
    } else {
      run(
        'INSERT INTO page_results (id, assignment_id, participant_id, page_id, correct, wrong, answered, total, percent, passed, submitted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        uid(), assignment.id, participant.id, page.id, correct, wrong, answered, total, percent, passed ? 1 : 0, submittedAt,
      );
    }

    const results = pageResultsFor(participant.id);
    const allPassed = pages.every((entry) => results.some((row) => row.pageId === entry.id && row.passed));
    const nextPageId = pageIndex + 1 < pages.length ? pages[pageIndex + 1].id : null;
    const itemResults = scoreable.map((item) => {
      const row = byItem.get(item.id);
      return {
        itemId: item.id,
        answered: !!(row && responseHasContent(row.response)),
        correct: !!(row && row.correct),
        autoScore: row ? roundScore(row.auto_score) : 0,
        maxScore: row ? roundScore(row.max_score) : roundScore(item.points),
      };
    });
    json(res, 200, {
      pageId: page.id,
      correct,
      wrong,
      answered,
      total,
      percent,
      minPercent,
      passed,
      nextPageId,
      allPagesDone: allPassed,
      pageResults: results,
      items: itemResults,
    });
  });

  // -------------------------------------------------------------------------
  // Redo (paged worksheets, sequential mode): wipes ALL responses and page
  // results of this attempt — the whole worksheet starts blank again.
  // -------------------------------------------------------------------------
  router.post('/api/participant/redo', async (req, res) => {
    assertSameOrigin(req);
    const { participant, assignment, activity } = requireParticipantAuth(req);
    await readSmallJson(req, 16 * 1024);

    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);
    if (!Array.isArray(definition.pages) || definition.pages.length === 0) {
      throw badRequest('no_pages', 'This worksheet has no pages');
    }
    if (settings.pagesMode !== 'sequential') throw conflict('not_sequential', 'Only sequential paged worksheets can be redone');
    if (participant.status !== 'in_progress') throw conflict('attempt_submitted', 'This attempt has already been submitted');
    if (assignment.status !== 'open') throw conflict('assignment_closed', 'This assignment is closed');

    const maxScore = activityStats(definition).maxScore;
    tx(() => {
      run('DELETE FROM responses WHERE participant_id = ?', participant.id);
      run('DELETE FROM page_results WHERE participant_id = ?', participant.id);
      run('UPDATE participants SET score = 0, max_score = ?, last_seen_at = ? WHERE id = ?', maxScore, now(), participant.id);
    });
    const fresh = one('SELECT * FROM participants WHERE id = ?', participant.id);
    json(res, 200, { redone: true, ...fullPayload(fresh, assignment, activity) });
  });

  // -------------------------------------------------------------------------
  // Result (only after submit; auto-submits a timed-out attempt)
  // -------------------------------------------------------------------------
  router.get('/api/participant/result', async (req, res) => {
    const { participant, assignment, activity } = requireParticipantAuth(req);
    const definition = definitionFromRow(activity);
    const settings = settingsFor(assignment, definition);

    let current = participant;
    if (current.status === 'in_progress') {
      const limit = timeLimitInfo(settings, current);
      if (!limit.expired) throw new HttpError(403, 'not_submitted', 'The attempt has not been submitted yet');
      const finalized = finalizeSubmission(current);
      current = finalized.participant;
      publishParticipantEvent(assignment, activity, current, 'submitted');
    }
    json(res, 200, resultPayload(current, assignment, activity));
  });
}
