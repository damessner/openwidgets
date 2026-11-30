// Live Worksheet API — ephemeral, teacher-paced rounds (CONTRACT.md §5.9).
// A live session is created from an assignment but is fully separate from it:
// own join code (/l/<code>), own participants (name = temp user, name-rejoin),
// own responses. Nothing lands in the assignment's graded results.
//
// Teacher controls: start / next / prev / restart / end + audio broadcast
// (play/pause/replay for every student at once). Students are locked to the
// current step and receive step/audio events over SSE.
import { all, now, one, run, tx, uid, parseJson } from '../db.js';
import { requireUser } from '../lib/auth.js';
import { publish, subscribe, sseOpen, sseSend, isOnline } from '../lib/events.js';
import {
  assertSameOrigin,
  badRequest,
  clientIp,
  conflict,
  HttpError,
  json,
  noContent,
  notFound,
  rateLimited,
  readJson,
} from '../lib/http.js';
import { activityStats, itemIsScoreable, normalizeSettings, percentToGrade } from '../../shared/activity.js';
import { answerText, getType, normalizeResponse, sanitizeItem, scoreItem } from '../../shared/items/index.js';
import {
  definitionFromRow,
  enrichPinImageUrls,
  generateLiveCode,
  newParticipantToken,
  requireOwnedAssignment,
  roundScore,
  settingsFor,
  stepsForDefinition,
  tokenHash,
} from './_helpers.js';

const JOIN_LIMIT_PER_IP = 30;
const SAVE_LIMIT_PER_TOKEN = 120;
const RATE_WINDOW_MS = 60000;
const windows = new Map();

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

function findSessionByCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!normalized) return null;
  return one('SELECT * FROM live_sessions WHERE code = ?', normalized);
}

function sessionActivity(sessionRow) {
  return one('SELECT * FROM activities WHERE id = ?', sessionRow.activity_id);
}

function stepsOf(sessionRow) {
  const steps = parseJson(sessionRow.steps, []);
  return Array.isArray(steps) ? steps : [];
}

function currentStep(sessionRow) {
  const steps = stepsOf(sessionRow);
  const index = Math.min(Math.max(Number(sessionRow.current_step) || 0, 0), Math.max(steps.length - 1, 0));
  return steps.length ? { index, ...steps[index] } : null;
}

const DEFAULT_AUDIO_POLICY = { broadcast: true, pupilPlay: true, maxPlays: null };

function audioPolicyOf(sessionRow) {
  const parsed = parseJson(sessionRow.audio_policy, null);
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const maxPlays = Number.isFinite(Number(src.maxPlays)) && Number(src.maxPlays) > 0 ? Math.floor(Number(src.maxPlays)) : null;
  return {
    broadcast: typeof src.broadcast === 'boolean' ? src.broadcast : true,
    pupilPlay: typeof src.pupilPlay === 'boolean' ? src.pupilPlay : true,
    maxPlays,
  };
}

function stepExpired(sessionRow) {
  if (!sessionRow.step_expires_at) return false;
  const ms = Date.parse(sessionRow.step_expires_at);
  return Number.isFinite(ms) && Date.now() > ms;
}

/** Solution-reveal state: {show: bool, items: {itemId: bool}} — persisted so
 *  late joiners and the ended session see the same reveal state. */
function revealOf(sessionRow) {
  const parsed = parseJson(sessionRow.reveal, null);
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const items = src.items && typeof src.items === 'object' ? src.items : {};
  return { show: src.show === true, items: { ...items } };
}

function lastCheckOf(sessionRow) {
  const parsed = parseJson(sessionRow.last_check, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/**
 * Effective instant-feedback flag for a live session. Live is teacher-paced by
 * default: with no per-session override (instant_feedback NULL), pupils get NO
 * per-item results on autosave — they only see them when the teacher clicks
 * "check" (which pushes results explicitly) or after the session ends. The
 * teacher can enable instant feedback for the session via the control room.
 * While off, responses are still scored server-side (stats/CSV keep working).
 */
function instantFeedbackOf(sessionRow, activityRow) {
  if (sessionRow.instant_feedback === 1 || sessionRow.instant_feedback === true) return true;
  if (sessionRow.instant_feedback === 0 || sessionRow.instant_feedback === false) return false;
  return false;
}

function sessionJson(sessionRow, activityRow) {
  const steps = stepsOf(sessionRow);
  const definition = activityRow ? definitionFromRow(activityRow) : null;
  return {
    code: sessionRow.code,
    status: sessionRow.status,
    step: Number(sessionRow.current_step) || 0,
    stepCount: steps.length,
    stepExpiresAt: sessionRow.step_expires_at || null,
    stepExpired: stepExpired(sessionRow),
    audioPolicy: audioPolicyOf(sessionRow),
    title: activityRow ? activityRow.title : '',
    activityTitle: definition ? definition.title : '',
    template: activityRow ? activityRow.template : 'worksheet',
    locale: activityRow ? activityRow.locale : 'de',
    url: `/l/${sessionRow.code}`,
    createdAt: sessionRow.created_at,
    endedAt: sessionRow.status === 'done' ? sessionRow.updated_at : null,
    participantCount: all('SELECT COUNT(*) AS n FROM live_participants WHERE session_id = ?', sessionRow.id)[0].n,
    reveal: revealOf(sessionRow),
    instantFeedback: instantFeedbackOf(sessionRow, activityRow),
    settings: normalizeSettings(definition ? definition.settings : null),
  };
}

/**
 * Sanitized items of one step (never answer keys), with asset URLs filled in.
 * When the teacher has revealed solutions (whole session or per item), the
 * matching items additionally carry `solution: string[]` — human-readable
 * answer lines computed server-side from the raw item, so the student client
 * can display them without ever receiving the config answer keys.
 */
function stepItems(definition, step, reveal = null) {
  if (!step || !definition) return [];
  const byId = new Map(definition.items.map((item) => [item.id, item]));
  const items = step.itemIds.map((itemId) => byId.get(itemId)).filter(Boolean).map((item) => sanitizeItem(item));
  enrichPinImageUrls(items);
  const rv = reveal || { show: false, items: {} };
  if (rv.show || Object.keys(rv.items).length) {
    for (const item of items) {
      if (rv.show || rv.items[item.id] === true) {
        const raw = byId.get(item.id);
        const lines = raw ? answerText(raw).map((line) => String(line)).filter(Boolean) : [];
        if (lines.length) item.solution = lines;
      }
    }
  }
  return items;
}

function stepMeta(step) {
  if (!step) return null;
  return { id: step.id, title: step.title, index: step.index, itemCount: step.itemIds.length, layout: step.layout || 'auto' };
}

function participantJson(row) {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    score: roundScore(row.score),
    maxScore: roundScore(row.max_score),
    joinedAt: row.joined_at,
    submittedAt: row.submitted_at || null,
    online: isOnline(row.last_seen_at),
  };
}

function liveResponsesFor(participantId, withResult = true) {
  return all('SELECT * FROM live_responses WHERE participant_id = ? ORDER BY updated_at ASC', participantId).map((row) => ({
    itemId: row.item_id,
    response: parseJson(row.response, {}),
    // results are withheld while the session runs with instant feedback off
    // (after 'end' the read-only review always includes them)
    result: withResult ? { correct: !!row.correct, autoScore: roundScore(row.auto_score), maxScore: roundScore(row.max_score) } : null,
  }));
}

/**
 * Per-item aggregates for the current step: how many participants answered
 * correct (green), wrong (red) or not at all (open).
 */
function statsFor(sessionRow, activityRow) {
  const definition = definitionFromRow(activityRow);
  const step = currentStep(sessionRow);
  const participants = all('SELECT * FROM live_participants WHERE session_id = ? ORDER BY joined_at ASC', sessionRow.id);
  if (!step) return { step: null, items: [], participants: participants.map(participantJson) };
  const byId = new Map(definition.items.map((item) => [item.id, item]));
  const scoreable = step.itemIds.map((itemId) => byId.get(itemId)).filter((item) => item && itemIsScoreable(item));
  const responses = all('SELECT * FROM live_responses WHERE session_id = ?', sessionRow.id);
  const byItem = new Map();
  for (const row of responses) {
    if (!byItem.has(row.item_id)) byItem.set(row.item_id, []);
    byItem.get(row.item_id).push(row);
  }
  const items = scoreable.map((item) => {
    const rows = byItem.get(item.id) || [];
    const correct = rows.filter((row) => row.correct).length;
    const wrong = rows.filter((row) => !row.correct).length;
    return {
      itemId: item.id,
      stem: item.stem || '',
      type: item.type,
      points: roundScore(item.points),
      correct,
      wrong,
      open: Math.max(0, participants.length - rows.length),
      answered: rows.length,
      total: participants.length,
    };
  });
  return { step: stepMeta(step), items, participants: participants.map(participantJson) };
}

function teacherChannel(sessionId) {
  return `livet:${sessionId}`;
}
function studentChannel(sessionId) {
  return `livep:${sessionId}`;
}

function broadcastStep(sessionRow, activityRow) {
  const definition = definitionFromRow(activityRow);
  const step = currentStep(sessionRow);
  const reveal = revealOf(sessionRow);
  publish(studentChannel(sessionRow.id), {
    type: 'step',
    at: now(),
    session: sessionJson(sessionRow, activityRow),
    step: stepMeta(step),
    items: stepItems(definition, step, reveal),
    audioPolicy: audioPolicyOf(sessionRow),
  });
  publish(teacherChannel(sessionRow.id), {
    type: 'session',
    at: now(),
    session: sessionJson(sessionRow, activityRow),
    stats: statsFor(sessionRow, activityRow),
    previewItems: sessionRow.status === 'live' && step ? stepItems(definition, step, reveal) : [],
  });
}

function broadcastStats(sessionRow, activityRow) {
  publish(teacherChannel(sessionRow.id), { type: 'stats', at: now(), stats: statsFor(sessionRow, activityRow) });
}

function liveParticipantAuth(req, url) {
  const header = req.headers['x-live-token'];
  let token = Array.isArray(header) ? header[0] : header;
  if (!token && url && url.searchParams) token = url.searchParams.get('token') || '';
  if (typeof token !== 'string' || token.trim().length < 16) {
    throw new HttpError(401, 'invalid_live_token', 'A live participant token is required');
  }
  const participant = one('SELECT * FROM live_participants WHERE token_hash = ?', tokenHash(token.trim()));
  if (!participant) throw new HttpError(401, 'invalid_live_token', 'Invalid live participant token');
  const session = one('SELECT * FROM live_sessions WHERE id = ?', participant.session_id);
  if (!session) throw notFound('live_session_not_found');
  const activity = sessionActivity(session);
  if (!activity) throw notFound('activity_not_found');
  return { participant, session, activity };
}

function requireOwnedSession(req, code) {
  const user = requireUser(req);
  const session = findSessionByCode(code);
  if (!session) throw notFound('live_session_not_found');
  if (user.role !== 'admin' && session.owner_id !== user.id) {
    throw new HttpError(403, 'forbidden', 'You do not own this live session');
  }
  return { user, session, activity: sessionActivity(session) };
}

function studentPayload(participantRow, sessionRow, activityRow) {
  const definition = definitionFromRow(activityRow);
  const step = currentStep(sessionRow);
  const plays = all('SELECT item_id, plays FROM live_audio_plays WHERE participant_id = ?', participantRow.id);
  const myPlays = {};
  for (const row of plays) myPlays[row.item_id] = Number(row.plays) || 0;
  const done = sessionRow.status === 'done';
  const reveal = revealOf(sessionRow);
  return {
    participant: participantJson(participantRow),
    session: sessionJson(sessionRow, activityRow),
    step: stepMeta(step),
    // after the session ends the URL stays reachable: the participant sees all
    // pages read-only with their own results (review), not just the last step
    readOnly: done,
    items: done ? stepsOf(sessionRow).flatMap((s) => stepItems(definition, s, reveal)) : (sessionRow.status === 'live' && step ? stepItems(definition, step, reveal) : []),
    // Results reach the pupil live when instant feedback is on, after the
    // teacher ran a check (last_check persisted), or once the session ended.
    responses: liveResponsesFor(participantRow.id, done || instantFeedbackOf(sessionRow, activityRow) || !!lastCheckOf(sessionRow)),
    audioPolicy: audioPolicyOf(sessionRow),
    reveal,
    myPlays,
  };
}

export function register(router) {
  // -------------------------------------------------------------------------
  // Teacher: create (or return the active) live session for an assignment
  // -------------------------------------------------------------------------
  router.post('/api/assignments/:id/live', async (req, res, params) => {
    assertSameOrigin(req);
    const user = requireUser(req);
    const { assignment, activity } = requireOwnedAssignment(req, params.id);
    await readJson(req, 16 * 1024);

    const active = one(
      "SELECT * FROM live_sessions WHERE assignment_id = ? AND status != 'done' ORDER BY created_at DESC LIMIT 1",
      assignment.id,
    );
    if (active) {
      json(res, 200, { session: sessionJson(active, activity), resumed: true });
      return;
    }

    const definition = definitionFromRow(activity);
    const steps = stepsForDefinition(definition);
    if (steps.length === 0) throw badRequest('empty_activity', 'The activity has no items');

    const id = uid();
    const timestamp = now();
    const code = generateLiveCode();
    run(
      'INSERT INTO live_sessions (id, activity_id, assignment_id, owner_id, code, status, steps, current_step, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, activity.id, assignment.id, user.id, code, 'lobby', JSON.stringify(steps), 0, timestamp, timestamp,
    );
    const session = one('SELECT * FROM live_sessions WHERE id = ?', id);
    json(res, 201, { session: sessionJson(session, activity), resumed: false });
  });

  // -------------------------------------------------------------------------
  // Public: session info (join screen)
  // -------------------------------------------------------------------------
  router.get('/api/live/participant/stream', async (req, res, params, url) => {
    const { participant, session, activity } = liveParticipantAuth(req, url);
    sseOpen(res);
    sseSend(res, { type: 'snapshot', at: now(), ...studentPayload(participant, session, activity) });
    const unsubscribe = subscribe(studentChannel(session.id), res);
    const ping = setInterval(() => sseSend(res, { type: 'ping', t: Date.now() }), 25000);
    if (typeof ping.unref === 'function') ping.unref();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
  });

  router.get('/api/live/participant', async (req, res) => {
    const { participant, session, activity } = liveParticipantAuth(req);
    run('UPDATE live_participants SET last_seen_at = ? WHERE id = ?', now(), participant.id);
    json(res, 200, studentPayload(participant, session, activity));
  });

  router.post('/api/live/join', async (req, res) => {
    assertSameOrigin(req);
    const ip = clientIp(req, false);
    checkRateLimit(`livejoin:${ip || 'unknown'}`, JOIN_LIMIT_PER_IP);
    const body = await readJson(req, 16 * 1024);

    const session = findSessionByCode(body.code);
    if (!session) throw notFound('invalid_code');
    const activity = sessionActivity(session);
    if (!activity) throw notFound('activity_not_found');

    // After the session ended the URL stays reachable: a known name rejoins
    // read-only and sees its own result; unknown names are rejected.
    if (session.status === 'done') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const existing = name
        ? one('SELECT * FROM live_participants WHERE session_id = ? AND lower(name) = lower(?) ORDER BY joined_at DESC LIMIT 1', session.id, name)
        : null;
      if (!existing) throw conflict('session_done', 'This live session has ended');
      const token = newParticipantToken();
      run('UPDATE live_participants SET token_hash = ?, last_seen_at = ? WHERE id = ?', tokenHash(token), now(), existing.id);
      const fresh = one('SELECT * FROM live_participants WHERE id = ?', existing.id);
      json(res, 200, { token, resumed: true, ...studentPayload(fresh, session, activity) });
      return;
    }

    let name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw badRequest('name_required', 'Please enter your name');
    if (name.length > 80) throw badRequest('invalid_name', 'Name must be at most 80 characters');

    // Name rejoin: same name + in_progress → same participant, fresh token.
    let participant = one(
      `SELECT * FROM live_participants WHERE session_id = ? AND status = 'in_progress' AND lower(name) = lower(?)
       ORDER BY joined_at DESC LIMIT 1`,
      session.id,
      name,
    );
    let resumed = false;
    let token = null;
    if (participant) {
      token = newParticipantToken();
      run('UPDATE live_participants SET token_hash = ?, last_seen_at = ? WHERE id = ?', tokenHash(token), now(), participant.id);
      participant = one('SELECT * FROM live_participants WHERE id = ?', participant.id);
      resumed = true;
    } else {
      token = newParticipantToken();
      const id = uid();
      const timestamp = now();
      const maxScore = activityStats(definitionFromRow(activity)).maxScore;
      run(
        'INSERT INTO live_participants (id, session_id, name, token_hash, status, joined_at, last_seen_at, score, max_score) VALUES (?,?,?,?,?,?,?,?,?)',
        id, session.id, name, tokenHash(token), 'in_progress', timestamp, timestamp, 0, maxScore,
      );
      participant = one('SELECT * FROM live_participants WHERE id = ?', id);
    }
    publish(teacherChannel(session.id), {
      type: 'participant',
      at: now(),
      participant: participantJson(participant),
      stats: statsFor(session, activity),
    });
    json(res, 200, { token, resumed, ...studentPayload(participant, session, activity) });
  });

  // -------------------------------------------------------------------------
  // Student: save one response (only items of the current step are accepted)
  // -------------------------------------------------------------------------
  router.put('/api/live/participant/responses/:itemId', async (req, res, params) => {
    assertSameOrigin(req);
    const { participant, session, activity } = liveParticipantAuth(req);
    checkRateLimit(`livesave:${tokenHash(req.headers['x-live-token'] || '')}`, SAVE_LIMIT_PER_TOKEN);
    const body = await readJson(req, 256 * 1024);

    if (session.status !== 'live') throw conflict('not_live', 'The live session is not running');
    if (participant.status !== 'in_progress') throw conflict('attempt_submitted', 'You have already submitted');

    const step = currentStep(session);
    if (!step || !step.itemIds.includes(String(params.itemId))) {
      throw conflict('item_locked', 'This task is not on the current page');
    }
    if (stepExpired(session)) {
      throw new HttpError(409, 'step_time_up', 'The timer for this page has expired');
    }
    const definition = definitionFromRow(activity);
    const rawItem = definition.items.find((item) => item.id === String(params.itemId));
    if (!rawItem) throw notFound('item_not_found');
    const module = getType(rawItem.type);
    if (!module || !itemIsScoreable(rawItem)) throw badRequest('invalid_response', 'This item does not accept a response');
    const item = module.normalizeItem(rawItem);

    let canonical;
    try {
      canonical = normalizeResponse(item, body.response === undefined ? {} : body.response);
    } catch (error) {
      throw new HttpError(400, 'invalid_response', error && error.message ? error.message : 'Invalid response');
    }
    const scored = scoreItem(item, canonical);
    const updatedAt = now();
    const existing = one('SELECT * FROM live_responses WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
    if (existing) {
      run(
        'UPDATE live_responses SET response = ?, auto_score = ?, max_score = ?, correct = ?, updated_at = ? WHERE id = ?',
        JSON.stringify(canonical), scored.autoScore, scored.maxScore, scored.correct ? 1 : 0, updatedAt, existing.id,
      );
    } else {
      run(
        'INSERT INTO live_responses (id, session_id, participant_id, item_id, response, auto_score, max_score, correct, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        uid(), session.id, participant.id, item.id, JSON.stringify(canonical), scored.autoScore, scored.maxScore, scored.correct ? 1 : 0, updatedAt,
      );
    }
    // Recompute participant totals across the whole session.
    const rows = all('SELECT auto_score FROM live_responses WHERE participant_id = ?', participant.id);
    const score = roundScore(rows.reduce((sum, row) => sum + (Number(row.auto_score) || 0), 0));
    const maxScore = activityStats(definition).maxScore;
    run('UPDATE live_participants SET score = ?, max_score = ?, last_seen_at = ? WHERE id = ?', score, maxScore, updatedAt, participant.id);

    const stored = one('SELECT * FROM live_responses WHERE participant_id = ? AND item_id = ?', participant.id, item.id);
    // Score is always stored (teacher stats / CSV), but the per-item result only
    // goes back to the pupil while instant feedback is on for this session.
    const feedbackOn = instantFeedbackOf(session, activity);
    const visibleResult = feedbackOn
      ? { correct: !!stored.correct, autoScore: roundScore(stored.auto_score), maxScore: roundScore(stored.max_score) }
      : null;
    publish(studentChannel(session.id), {
      type: 'response',
      participantId: participant.id,
      itemId: item.id,
      result: visibleResult,
    });
    broadcastStats(session, activity);
    json(res, 200, {
      saved: true,
      result: visibleResult,
      score,
      maxScore,
    });
  });

  router.post('/api/live/participant/submit', async (req, res) => {
    assertSameOrigin(req);
    const { participant, session, activity } = liveParticipantAuth(req);
    const body = await readJson(req, 16 * 1024);
    if (session.status !== 'live') throw conflict('not_live', 'The live session is not running');
    if (participant.status !== 'in_progress') throw conflict('attempt_submitted', 'You have already submitted');
    if (body.confirm !== true) throw badRequest('confirmation_required', 'Submit requires { "confirm": true }');
    run("UPDATE live_participants SET status = 'submitted', submitted_at = ?, last_seen_at = ? WHERE id = ?", now(), now(), participant.id);
    const fresh = one('SELECT * FROM live_participants WHERE id = ?', participant.id);
    publish(teacherChannel(session.id), { type: 'participant', at: now(), participant: participantJson(fresh), stats: statsFor(session, activity) });
    json(res, 200, { submitted: true, participant: participantJson(fresh) });
  });

  // -------------------------------------------------------------------------
  // Public: session info for the join screen (no participant data)
  // -------------------------------------------------------------------------
  router.get('/api/live/:code', async (req, res, params) => {
    const session = findSessionByCode(params.code);
    if (!session) throw notFound('invalid_code');
    const activity = sessionActivity(session);
    if (!activity) throw notFound('activity_not_found');
    json(res, 200, { session: sessionJson(session, activity) });
  });

  // -------------------------------------------------------------------------
  // Teacher: full state + SSE stream
  // -------------------------------------------------------------------------
  router.get('/api/live/:code/teacher', async (req, res, params) => {
    const { session, activity } = requireOwnedSession(req, params.code);
    const definition = definitionFromRow(activity);
    json(res, 200, {
      session: sessionJson(session, activity),
      steps: stepsOf(session).map((step, index) => ({ id: step.id, title: step.title, index, itemCount: step.itemIds.length, layout: step.layout || 'auto' })),
      stats: statsFor(session, activity),
      players: statsFor(session, activity).participants,
      lastCheck: lastCheckOf(session),
      previewItems: session.status === 'live' && currentStep(session) ? stepItems(definition, currentStep(session), revealOf(session)) : [],
      definition: { title: definition.title, itemCount: definition.items.length, maxScore: activityStats(definition).maxScore },
    });
  });

  router.get('/api/live/:code/stream', async (req, res, params) => {
    const { session, activity } = requireOwnedSession(req, params.code);
    sseOpen(res);
    sseSend(res, {
      type: 'snapshot',
      at: now(),
      session: sessionJson(session, activity),
      steps: stepsOf(session).map((step, index) => ({ id: step.id, title: step.title, index, itemCount: step.itemIds.length, layout: step.layout || 'auto' })),
      stats: statsFor(session, activity),
      lastCheck: lastCheckOf(session),
      previewItems: session.status === 'live' && currentStep(session) ? stepItems(definitionFromRow(activity), currentStep(session), revealOf(session)) : [],
    });
    const unsubscribe = subscribe(teacherChannel(session.id), res);
    const ping = setInterval(() => sseSend(res, { type: 'ping', t: Date.now() }), 25000);
    if (typeof ping.unref === 'function') ping.unref();
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      unsubscribe();
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
  });

  // -------------------------------------------------------------------------
  // Teacher: controls (start / next / prev / restart / end)
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/control', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    const action = String(body.action || '');
    const steps = stepsOf(session);
    const timestamp = now();
    // Optional per-step timer (minutes) for start/next.
    let expiresAt = null;
    if (body.timerMinutes !== undefined && body.timerMinutes !== null && body.timerMinutes !== '') {
      const minutes = Number(body.timerMinutes);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
        throw badRequest('invalid_timer', 'timerMinutes must be a number between 0 and 600');
      }
      expiresAt = new Date(Date.now() + Math.round(minutes * 60000)).toISOString();
    }

    if (action === 'start') {
      run("UPDATE live_sessions SET status = 'live', current_step = 0, step_expires_at = ?, updated_at = ? WHERE id = ?", expiresAt, timestamp, session.id);
    } else if (action === 'next' || action === 'prev') {
      if (session.status !== 'live') throw conflict('not_live', 'Start the session first');
      const delta = action === 'next' ? 1 : -1;
      const next = Math.min(Math.max(Number(session.current_step) + delta, 0), Math.max(steps.length - 1, 0));
      // going back clears the timer; going forward uses the new deadline (null = no timer)
      const deadline = action === 'next' ? expiresAt : null;
      run('UPDATE live_sessions SET current_step = ?, step_expires_at = ?, updated_at = ? WHERE id = ?', next, deadline, timestamp, session.id);
    } else if (action === 'restart') {
      tx(() => {
        run('DELETE FROM live_responses WHERE session_id = ?', session.id);
        run('DELETE FROM live_audio_plays WHERE session_id = ?', session.id);
        run("UPDATE live_participants SET score = 0, status = 'in_progress', submitted_at = NULL WHERE session_id = ?", session.id);
        run("UPDATE live_sessions SET status = 'live', current_step = 0, step_expires_at = ?, updated_at = ? WHERE id = ?", expiresAt, timestamp, session.id);
      });
    } else if (action === 'end') {
      run("UPDATE live_sessions SET status = 'done', updated_at = ? WHERE id = ?", timestamp, session.id);
      const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
      publish(studentChannel(session.id), { type: 'done', at: now(), session: sessionJson(fresh, activity) });
      publish(teacherChannel(session.id), { type: 'session', at: now(), session: sessionJson(fresh, activity), stats: statsFor(fresh, activity) });
      json(res, 200, { session: sessionJson(fresh, activity) });
      return;
    } else {
      throw badRequest('invalid_action', 'action must be start, next, prev, restart or end');
    }

    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    broadcastStep(fresh, activity);
    json(res, 200, { session: sessionJson(fresh, activity), step: stepMeta(currentStep(fresh)) });
  });

  // -------------------------------------------------------------------------
  // Teacher: audio broadcast (play / pause / replay for all students)
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/audio', async (req, res, params) => {
    assertSameOrigin(req);
    const { session } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    const action = String(body.action || '');
    if (!['play', 'pause', 'replay'].includes(action)) {
      throw badRequest('invalid_action', 'action must be play, pause or replay');
    }
    const itemId = body.itemId ? String(body.itemId) : null;
    publish(studentChannel(session.id), { type: 'audio', action, itemId, at: Date.now() });
    json(res, 200, { broadcast: true, action, itemId });
  });

  // -------------------------------------------------------------------------
  // Teacher: per-step timer (set / clear for the current page)
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/timer', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    if (session.status !== 'live') throw conflict('not_live', 'Start the session first');
    let expiresAt = null;
    if (body.minutes !== null && body.minutes !== undefined && body.minutes !== '') {
      const minutes = Number(body.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 600) {
        throw badRequest('invalid_timer', 'minutes must be a number between 0 and 600');
      }
      expiresAt = new Date(Date.now() + Math.round(minutes * 60000)).toISOString();
    }
    run('UPDATE live_sessions SET step_expires_at = ?, updated_at = ? WHERE id = ?', expiresAt, now(), session.id);
    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    publish(studentChannel(fresh.id), { type: 'timer', at: now(), expiresAt: fresh.step_expires_at });
    publish(teacherChannel(fresh.id), { type: 'session', at: now(), session: sessionJson(fresh, activity), stats: statsFor(fresh, activity) });
    json(res, 200, { session: sessionJson(fresh, activity) });
  });

  // -------------------------------------------------------------------------
  // Teacher: audio policy (teacher-only vs broadcast, pupil self-play, replay
  // limit) — applies to the whole live session.
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/audio-policy', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    const current = audioPolicyOf(session);
    const next = {
      broadcast: typeof body.broadcast === 'boolean' ? body.broadcast : current.broadcast,
      pupilPlay: typeof body.pupilPlay === 'boolean' ? body.pupilPlay : current.pupilPlay,
      maxPlays: body.maxPlays === null || body.maxPlays === undefined
        ? current.maxPlays
        : Number.isFinite(Number(body.maxPlays)) && Number(body.maxPlays) > 0
          ? Math.floor(Number(body.maxPlays))
          : null,
    };
    run('UPDATE live_sessions SET audio_policy = ?, updated_at = ? WHERE id = ?', JSON.stringify(next), now(), session.id);
    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    publish(studentChannel(fresh.id), { type: 'audioPolicy', at: now(), policy: next });
    publish(teacherChannel(fresh.id), { type: 'session', at: now(), session: sessionJson(fresh, activity), stats: statsFor(fresh, activity) });
    json(res, 200, { session: sessionJson(fresh, activity) });
  });

  // -------------------------------------------------------------------------
  // Student: count one audio play (replay limit enforcement)
  // -------------------------------------------------------------------------
  router.post('/api/live/participant/audio-play', async (req, res) => {
    assertSameOrigin(req);
    const { participant, session, activity } = liveParticipantAuth(req);
    checkRateLimit(`liveplay:${tokenHash(String(req.headers['x-live-token'] || ''))}`, 60);
    const body = await readJson(req, 16 * 1024);
    if (session.status !== 'live') throw conflict('not_live', 'The live session is not running');
    const policy = audioPolicyOf(session);
    if (!policy.pupilPlay) throw conflict('audio_disabled', 'The teacher disabled audio playback for students');
    const step = currentStep(session);
    const definition = definitionFromRow(activity);
    let itemId = String(body.itemId || '');
    if (!itemId && step) {
      // default: first audio-bearing item of the current step
      const audioItem = step.itemIds.map((id) => definition.items.find((entry) => entry.id === id)).find((entry) => entry && ((entry.media && entry.media.type === 'audio') || JSON.stringify(entry.media || {}).includes('audio')));
      if (audioItem) itemId = audioItem.id;
    }
    if (!step || !step.itemIds.includes(itemId)) throw conflict('item_locked', 'This task is not on the current page');
    if (stepExpired(session)) throw new HttpError(409, 'step_time_up', 'The timer for this page has expired');
    const item = definition.items.find((entry) => entry.id === itemId);
    const hasAudio = item && JSON.stringify(item.media || {}).includes('audio') ||
      (item && item.media && item.media.type === 'audio');
    if (!hasAudio) throw badRequest('no_audio', 'This item has no audio');

    const existing = one('SELECT * FROM live_audio_plays WHERE participant_id = ? AND item_id = ?', participant.id, itemId);
    let plays = 1;
    if (existing) {
      plays = (Number(existing.plays) || 0) + 1;
      run('UPDATE live_audio_plays SET plays = ? WHERE id = ?', plays, existing.id);
    } else {
      run('INSERT INTO live_audio_plays (id, session_id, participant_id, item_id, plays) VALUES (?,?,?,?,?)', uid(), session.id, participant.id, itemId, 1);
    }
    const allowed = policy.maxPlays === null || plays <= policy.maxPlays;
    json(res, 200, { plays, maxPlays: policy.maxPlays, allowed });
  });

  // -------------------------------------------------------------------------
  // Teacher: list all live sessions of an assignment (active + ended — the
  // unique /l/<code> URL stays valid after the session ended)
  // -------------------------------------------------------------------------
  router.get('/api/assignments/:id/live-sessions', async (req, res, params) => {
    requireUser(req);
    const { assignment, activity } = requireOwnedAssignment(req, params.id);
    const rows = all(
      "SELECT * FROM live_sessions WHERE assignment_id = ? ORDER BY created_at DESC",
      assignment.id,
    );
    json(res, 200, {
      sessions: rows.map((row) => ({
        ...sessionJson(row, activity),
        assignmentId: assignment.id,
      })),
    });
  });

  // -------------------------------------------------------------------------
  // Teacher: manual check — grade the current step or the whole worksheet,
  // compute per-participant percent + grade, persist as last_check.
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/check', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    const scope = body.scope === 'all' ? 'all' : 'step';
    const definition = definitionFromRow(activity);
    const steps = stepsOf(session);
    const itemIds = scope === 'all'
      ? steps.flatMap((s) => s.itemIds)
      : (currentStep(session) ? currentStep(session).itemIds : []);
    const byId = new Map(definition.items.map((item) => [item.id, item]));
    const scoreable = itemIds.map((id) => byId.get(id)).filter((item) => item && itemIsScoreable(item));

    const participants = all('SELECT * FROM live_participants WHERE session_id = ? ORDER BY joined_at ASC', session.id);
    const responses = all('SELECT * FROM live_responses WHERE session_id = ?', session.id);
    const respByKey = new Map(responses.map((row) => [`${row.participant_id}\u0000${row.item_id}`, row]));

    const perParticipant = participants.map((p) => {
      let correct = 0;
      let answered = 0;
      for (const item of scoreable) {
        const row = respByKey.get(`${p.id}\u0000${item.id}`);
        if (row) {
          answered += 1;
          if (row.correct) correct += 1;
        }
      }
      const total = scoreable.length;
      const percent = total > 0 ? roundScore((correct / total) * 100) : 0;
      return {
        participantId: p.id,
        name: p.name,
        status: p.status,
        correct,
        wrong: Math.max(0, total - correct),
        answered,
        total,
        percent,
        grade: total > 0 ? percentToGrade(percent) : null,
      };
    });
    const items = scoreable.map((item) => {
      const rows = responses.filter((row) => row.item_id === item.id);
      const correct = rows.filter((row) => row.correct).length;
      const wrong = rows.filter((row) => !row.correct).length;
      return {
        itemId: item.id,
        stem: item.stem || '',
        type: item.type,
        correct,
        wrong,
        open: Math.max(0, participants.length - rows.length),
        answered: rows.length,
        total: participants.length,
      };
    });
    const classPercent = perParticipant.length
      ? roundScore(perParticipant.reduce((sum, p) => sum + p.percent, 0) / perParticipant.length)
      : 0;
    const check = {
      at: now(),
      scope,
      stepId: currentStep(session) ? currentStep(session).id : null,
      classPercent,
      classGrade: perParticipant.length ? percentToGrade(classPercent) : null,
      participants: perParticipant,
      items,
    };
    run('UPDATE live_sessions SET last_check = ?, updated_at = ? WHERE id = ?', JSON.stringify(check), now(), session.id);
    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    // Check = correct for everyone: push each participant's own per-item
    // results to their device (clients apply only their own participantId),
    // including student-safe detail so pupils see *what* was right/wrong.
    // This happens regardless of the session's instant-feedback setting.
    for (const p of participants) {
      for (const item of scoreable) {
        const row = respByKey.get(`${p.id}\u0000${item.id}`);
        if (!row) continue;
        const module = getType(item.type);
        let detail = null;
        if (module && typeof module.safeDetail === 'function') {
          try {
            const scored = scoreItem(module.normalizeItem(item), parseJson(row.response, {}));
            const safe = module.safeDetail(scored.detail);
            if (safe) detail = safe;
          } catch { /* detail is best-effort */ }
        }
        publish(studentChannel(session.id), {
          type: 'response',
          participantId: p.id,
          itemId: item.id,
          result: {
            correct: !!row.correct,
            autoScore: roundScore(row.auto_score),
            maxScore: roundScore(row.max_score),
            ...(detail ? { detail } : {}),
          },
          score: roundScore(p.score),
          maxScore: roundScore(p.max_score),
        });
      }
    }
    publish(teacherChannel(fresh.id), { type: 'check', at: now(), check });
    json(res, 200, { check, session: sessionJson(fresh, activity) });
  });

  // -------------------------------------------------------------------------
  // Teacher: reveal / hide solutions for students (whole session or one item)
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/reveal', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 16 * 1024);
    const reveal = revealOf(session);
    const show = body.show === true;
    const itemId = body.itemId ? String(body.itemId) : null;
    if (itemId) reveal.items[itemId] = show;
    else reveal.show = show;
    run('UPDATE live_sessions SET reveal = ?, updated_at = ? WHERE id = ?', JSON.stringify(reveal), now(), session.id);
    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    // Solutions are computed server-side from the raw items and only sent for
    // revealed items — the student client never receives config answer keys.
    const revealNow = revealOf(fresh);
    const definition = definitionFromRow(activity);
    const solutions = {};
    for (const raw of definition.items) {
      if (revealNow.show || revealNow.items[raw.id] === true) {
        const lines = answerText(raw).map((line) => String(line)).filter(Boolean);
        if (lines.length) solutions[raw.id] = lines;
      }
    }
    publish(studentChannel(fresh.id), { type: 'reveal', at: now(), show, itemId, reveal: revealNow, solutions });
    publish(teacherChannel(fresh.id), { type: 'session', at: now(), session: sessionJson(fresh, activity), stats: statsFor(fresh, activity) });
    json(res, 200, { session: sessionJson(fresh, activity), reveal: revealNow });
  });

  // -------------------------------------------------------------------------
  // Teacher: per-session instant-feedback override (pupils seeing per-item
  // correct/wrong immediately). null = inherit the worksheet setting.
  // -------------------------------------------------------------------------
  router.post('/api/live/:code/feedback', async (req, res, params) => {
    assertSameOrigin(req);
    const { session, activity } = requireOwnedSession(req, params.code);
    const body = await readJson(req, 4 * 1024);
    let value = null;
    if (body.instantFeedback !== null && body.instantFeedback !== undefined) {
      if (typeof body.instantFeedback !== 'boolean') {
        throw badRequest('invalid_feedback', 'instantFeedback must be a boolean or null');
      }
      value = body.instantFeedback ? 1 : 0;
    }
    run('UPDATE live_sessions SET instant_feedback = ?, updated_at = ? WHERE id = ?', value, now(), session.id);
    const fresh = one('SELECT * FROM live_sessions WHERE id = ?', session.id);
    const effective = instantFeedbackOf(fresh, activity);
    publish(studentChannel(fresh.id), { type: 'feedback', at: now(), instantFeedback: effective });
    publish(teacherChannel(fresh.id), { type: 'session', at: now(), session: sessionJson(fresh, activity), stats: statsFor(fresh, activity) });
    json(res, 200, { session: sessionJson(fresh, activity), instantFeedback: effective });
  });

  // -------------------------------------------------------------------------
  // Teacher: CSV export of a live session's results (works after 'end' too)
  // -------------------------------------------------------------------------
  function csvCell(value) {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  router.get('/api/live/:code/export.csv', async (req, res, params) => {
    const { session, activity } = requireOwnedSession(req, params.code);
    const definition = definitionFromRow(activity);
    const steps = stepsOf(session);
    const byId = new Map(definition.items.map((item) => [item.id, item]));
    // one column per scoreable item, in step order
    const itemCols = steps.flatMap((step) => step.itemIds)
      .map((itemId) => byId.get(itemId))
      .filter((item) => item && itemIsScoreable(item));
    const participants = all('SELECT * FROM live_participants WHERE session_id = ? ORDER BY joined_at ASC', session.id);
    const responses = all('SELECT * FROM live_responses WHERE session_id = ?', session.id);
    const respByKey = new Map(responses.map((row) => [`${row.participant_id}\u0000${row.item_id}`, row]));

    const lines = [];
    lines.push([`activity${csvCell('')}`, csvCell(definition.title || activity.title || '')].join(','));
    lines.push(`session_code,${csvCell(session.code)}`);
    lines.push(`url,${csvCell(`/l/${session.code}`)}`);
    lines.push(`status,${csvCell(session.status)}`);
    lines.push(`created_at,${csvCell(session.created_at)}`);
    lines.push(`ended_at,${csvCell(session.status === 'done' ? session.updated_at : '')}`);
    lines.push('');
    const header = ['participant', 'status', 'score', 'max_score', 'percent', 'submitted_at',
      ...itemCols.map((item) => `${item.stem || item.type} (${item.id})`)];
    lines.push(header.map(csvCell).join(','));
    for (const participant of participants) {
      const pct = participant.max_score > 0 ? Math.round((Number(participant.score) / Number(participant.max_score)) * 1000) / 10 : '';
      const cells = [
        participant.name,
        participant.status,
        roundScore(participant.score),
        roundScore(participant.max_score),
        pct,
        participant.submitted_at || '',
        ...itemCols.map((item) => {
          const row = respByKey.get(`${participant.id}\u0000${item.id}`);
          if (!row) return '';
          return row.correct ? '1' : '0';
        }),
      ];
      lines.push(cells.map(csvCell).join(','));
    }
    const csv = '\uFEFF' + lines.join('\r\n') + '\r\n';
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="live-${session.code}-results.csv"`,
    });
    res.end(csv);
  });

  // -------------------------------------------------------------------------
  // Teacher: delete session
  // -------------------------------------------------------------------------
  router.delete('/api/live/:code', async (req, res, params) => {
    assertSameOrigin(req);
    const { session } = requireOwnedSession(req, params.code);
    run('DELETE FROM live_sessions WHERE id = ?', session.id);
    noContent(res);
  });
}
