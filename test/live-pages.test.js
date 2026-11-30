// Pages (sequential worksheets), name-rejoin and live sessions (ephemeral
// teacher-paced rounds) — integration tests against a spawned server, plus
// pure unit tests for the pages schema helpers.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// Unit: shared pages schema (pure module, no server)
// ---------------------------------------------------------------------------

const activity = await import('../shared/activity.js');

test('pages: normalize + validate cover-all-items rule', () => {
  const items = [
    { id: 'i1', type: 'text', points: 0, config: { text: 'Intro' } },
    { id: 'i2', type: 'multiple_choice', points: 1, config: { choices: [{ id: 'c1', text: 'a', correct: true }, { id: 'c2', text: 'b' }] } },
    { id: 'i3', type: 'short_answer', points: 1, config: { accepted: ['x'] } },
  ];
  const def = activity.normalizeActivity({
    items,
    pages: [
      { id: 'p1', title: 'One', itemIds: ['i1', 'i2'] },
      { id: 'p2', title: 'Two', itemIds: ['i3'] },
    ],
    settings: { pagesMode: 'sequential', pageMinPercent: 60, nameRejoin: false },
  });
  assert.equal(def.pages.length, 2);
  assert.equal(def.settings.pagesMode, 'sequential');
  assert.equal(def.settings.pageMinPercent, 60);
  assert.equal(def.settings.nameRejoin, false);
  assert.ok(activity.validateActivity(def).ok);

  const bad = activity.validateActivity({ items, pages: [{ id: 'p1', itemIds: ['i1', 'nope'] }, { id: 'p2', itemIds: ['i1'] }] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => String(e.message).includes('unknown item id')));
  assert.ok(bad.errors.some((e) => String(e.message).includes('more than one page')));

  const uncovered = activity.validateActivity({ items, pages: [{ id: 'p1', itemIds: ['i1'] }] });
  assert.equal(uncovered.ok, false);
  assert.ok(uncovered.errors.some((e) => String(e.message).includes('not assigned to any page')));

  // legacy: no pages → null, still valid
  const legacy = activity.normalizeActivity({ items });
  assert.equal(legacy.pages, null);
  assert.ok(activity.validateActivity({ items }).ok);

  // sanitize keeps pages (no answers inside) and masks gaps
  const sanitized = activity.sanitizeActivity(def);
  assert.equal(sanitized.pages.length, 2);
  assert.equal(sanitized.items.find((i) => i.id === 'i2').config.choices[0].correct, undefined);

  // layout: auto → split when page has text block + scoreable item
  assert.equal(activity.resolvePageLayout({ layout: 'auto', itemIds: ['i1', 'i2'] }, def.items), 'split');
  assert.equal(activity.resolvePageLayout({ layout: 'auto', itemIds: ['i2', 'i3'] }, def.items), 'single');
  assert.equal(activity.resolvePageLayout({ layout: 'split', itemIds: ['i2'] }, def.items), 'split');
  assert.equal(activity.resolvePageLayout({ layout: 'single', itemIds: ['i1', 'i2'] }, def.items), 'single');
  const badLayout = activity.validateActivity({ items, pages: [{ id: 'p1', itemIds: ['i1', 'i2', 'i3'], layout: 'weird' }] });
  assert.equal(badLayout.ok, false);
});

test('pages: helpers currentPageIndex / isPageUnlocked / stepsForDefinition', async () => {
  process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'ow-helpers-'));
  const helpers = await import('../server/api/_helpers.js');
  const pages = [{ id: 'p1', title: 'A', itemIds: ['i1'] }, { id: 'p2', title: 'B', itemIds: ['i2'] }];
  assert.equal(helpers.currentPageIndex(pages, []), 0);
  assert.equal(helpers.currentPageIndex(pages, [{ pageId: 'p1', passed: true }]), 1);
  assert.equal(helpers.currentPageIndex(pages, [{ pageId: 'p1', passed: true }, { pageId: 'p2', passed: true }]), 1);
  assert.ok(helpers.isPageUnlocked(pages, [], 'p1'));
  assert.ok(!helpers.isPageUnlocked(pages, [], 'p2'));
  assert.ok(helpers.isPageUnlocked(pages, [{ pageId: 'p1', passed: true }], 'p2'));

  const stepsPaged = helpers.stepsForDefinition({ items: [{ id: 'i1', stem: 's' }], pages });
  assert.equal(stepsPaged.length, 2);
  assert.deepEqual(stepsPaged[0].itemIds, ['i1']);
  const stepsFlat = helpers.stepsForDefinition({ items: [{ id: 'i1', stem: 'Question one' }, { id: 'i2', stem: '' }] });
  assert.equal(stepsFlat.length, 2);
  assert.equal(stepsFlat[0].title, 'Question one');
});

// ---------------------------------------------------------------------------
// Integration: spawned server — pages flow, name rejoin, live session
// ---------------------------------------------------------------------------

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwidgets-live-'));
const logPath = path.join(dataDir, 'server.log');
const ADMIN = { email: 'admin@school.at', password: 'admin12345!', name: 'Admin' };

let serverProcess = null;
let baseUrl = '';
let logFd = null;

class Client {
  constructor(url) {
    this.baseUrl = url;
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
  }
  async request(pathname, options = {}) {
    const headers = { ...(options.headers || {}) };
    const jar = this.cookieHeader();
    if (jar) headers.cookie = jar;
    if (options.token) headers['x-participant-token'] = options.token;
    if (options.liveToken) headers['x-live-token'] = options.liveToken;
    let body;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const response = await fetch(this.baseUrl + pathname, { method: options.method || 'GET', headers, body, redirect: 'manual' });
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const pair = cookie.split(';')[0];
      const index = pair.indexOf('=');
      if (index > 0) this.cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: response.status, text, json, raw: response };
  }
  get(p, o) { return this.request(p, { ...o, method: 'GET' }); }
  post(p, b, o) { return this.request(p, { ...o, method: 'POST', body: b }); }
  put(p, b, o) { return this.request(p, { ...o, method: 'PUT', body: b }); }
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const teacher = new Client(baseUrl);
let assignmentCode = '';
let activityId = '';
let pageIds = [];
let itemIds = {};
let liveCode = '';

before(async () => {
  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  teacher.baseUrl = baseUrl;
  logFd = fs.openSync(logPath, 'a');
  serverProcess = spawn(process.execPath, ['server/index.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      NODE_ENV: 'test',
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
      ADMIN_NAME: ADMIN.name,
    },
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  let healthy = false;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) { healthy = true; break; }
    } catch { /* not up yet */ }
    await delay(100);
  }
  if (!healthy) throw new Error(`server did not start.\n${fs.readFileSync(logPath, 'utf8')}`);

  const login = await teacher.post('/api/auth/login', { email: ADMIN.email, password: ADMIN.password });
  assert.equal(login.status, 200, login.text);
});

after(async () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
    await Promise.race([new Promise((resolve) => serverProcess.once('exit', resolve)), delay(3000)]);
  }
  if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
});

async function createPagedActivity() {
  const definition = {
    v: 1,
    template: 'worksheet',
    locale: 'en',
    title: 'Paged mock',
    description: 'two pages',
    settings: { pagesMode: 'sequential', pageMinPercent: 50, nameRejoin: true },
    pages: [
      { id: 'pg1', title: 'Page one', itemIds: ['intro1', 'q1', 'q2'] },
      { id: 'pg2', title: 'Page two', itemIds: ['intro2', 'q3'] },
    ],
    items: [
      { id: 'intro1', type: 'text', points: 0, stem: '', media: { type: 'audio', assetId: 'asset-tom' }, config: { text: 'Read this.' } },
      { id: 'q1', type: 'multiple_choice', points: 1, stem: '1+1?', config: { multi: false, shuffle: false, partialCredit: true, choices: [{ id: 'c1', text: '2', correct: true }, { id: 'c2', text: '3' }] } },
      { id: 'q2', type: 'short_answer', points: 1, stem: 'Capital of France?', config: { accepted: ['Paris'] } },
      { id: 'intro2', type: 'text', points: 0, stem: '', config: { text: 'More text.' } },
      { id: 'q3', type: 'multiple_choice', points: 1, stem: '2+2?', config: { multi: false, shuffle: false, partialCredit: true, choices: [{ id: 'c1', text: '4', correct: true }, { id: 'c2', text: '5' }] } },
    ],
  };
  const created = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: definition });
  assert.equal(created.status, 201, created.text);
  activityId = created.json.activity.id;
  const pub = await teacher.post(`/api/activities/${activityId}/publish`, { title: 'Paged mock' });
  assert.equal(pub.status, 201, pub.text);
  assignmentCode = pub.json.assignment.code;
  lastAssignmentId = pub.json.assignment.id;
  pageIds = ['pg1', 'pg2'];
  itemIds = { q1: 'q1', q2: 'q2', q3: 'q3' };
}

let lastAssignmentId = '';

test('setup: paged activity + publish', async () => {
  await createPagedActivity();
  const detail = await teacher.get(`/api/assignments/${lastAssignmentId}`);
  assert.equal(detail.status, 200);
});

test('name rejoin: same name resumes the same in-progress participant', async () => {
  const first = await teacher.post('/api/join', { code: assignmentCode, name: 'Elias' });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.resumed, false);
  const token1 = first.json.participantToken;
  const pid1 = first.json.participant.id;
  assert.ok(Array.isArray(first.json.activity.pages));
  assert.equal(first.json.activity.pages.length, 2);

  // answer q1 correctly
  const save = await teacher.put('/api/participant/responses/q1', { response: { selected: ['c1'] } }, { token: token1 });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.json.result.correct, true);

  // rejoin with the same name → same participant, responses intact
  const again = await teacher.post('/api/join', { code: assignmentCode, name: 'Elias' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.resumed, true);
  assert.equal(again.json.participant.id, pid1);
  assert.equal(again.json.responses.length, 1);
  assert.deepEqual(again.json.responses[0].response, { selected: ['c1'] });

  // different name → new participant
  const anna = await teacher.post('/api/join', { code: assignmentCode, name: 'Anna' });
  assert.equal(anna.status, 200);
  assert.equal(anna.json.resumed, false);
  assert.notEqual(anna.json.participant.id, pid1);
});

test('pages: locked page rejects responses and submit; page submit passes and unlocks', async () => {
  const join = await teacher.post('/api/join', { code: assignmentCode, name: 'Bob' });
  const token = join.json.participantToken;

  // page 2 locked: response save rejected
  const lockedSave = await teacher.put('/api/participant/responses/q3', { response: { selected: ['c1'] } }, { token });
  assert.equal(lockedSave.status, 409);
  assert.equal(lockedSave.json.error.code, 'page_locked');

  // page 2 submit rejected
  const lockedSubmit = await teacher.post('/api/participant/pages/pg2/submit', {}, { token });
  assert.equal(lockedSubmit.status, 409);
  assert.equal(lockedSubmit.json.error.code, 'page_locked');

  // page 1: answer q1 correct, q2 wrong, submit → answered==total → passed
  await teacher.put('/api/participant/responses/q1', { response: { selected: ['c1'] } }, { token });
  await teacher.put('/api/participant/responses/q2', { response: { text: 'London' } }, { token });
  const submit1 = await teacher.post('/api/participant/pages/pg1/submit', {}, { token });
  assert.equal(submit1.status, 200, submit1.text);
  assert.equal(submit1.json.passed, true); // all answered (done rule)
  assert.equal(submit1.json.correct, 1);
  assert.equal(submit1.json.wrong, 1);
  assert.equal(submit1.json.nextPageId, 'pg2');

  // now page 2 unlocked
  const save3 = await teacher.put('/api/participant/responses/q3', { response: { selected: ['c1'] } }, { token });
  assert.equal(save3.status, 200, save3.text);
});

test('pages: percent goal can fail a page; redo wipes the whole worksheet', async () => {
  const join = await teacher.post('/api/join', { code: assignmentCode, name: 'Clara' });
  const token = join.json.participantToken;

  // page 1: answer only q1 wrong, leave q2 unanswered → answered 1/2, percent 0 < 50 → not passed
  await teacher.put('/api/participant/responses/q1', { response: { selected: ['c2'] } }, { token });
  const submit1 = await teacher.post('/api/participant/pages/pg1/submit', {}, { token });
  assert.equal(submit1.status, 200);
  assert.equal(submit1.json.passed, false);
  assert.equal(submit1.json.percent, 0);

  // redo → responses + page results wiped
  const redo = await teacher.post('/api/participant/redo', {}, { token });
  assert.equal(redo.status, 200, redo.text);
  assert.equal(redo.json.redone, true);
  assert.equal(redo.json.responses.length, 0);
  assert.equal(redo.json.pageResults.length, 0);
  assert.equal(redo.json.activity.pages.length, 2);

  // page 2 locked again after redo
  const locked = await teacher.put('/api/participant/responses/q3', { response: { selected: ['c1'] } }, { token });
  assert.equal(locked.status, 409);
});

test('live session: create, join by name, rejoin, teacher controls, stats, lock', async () => {
  const create = await teacher.post(`/api/assignments/${lastAssignmentId}/live`, {});
  assert.equal(create.status, 201, create.text);
  liveCode = create.json.session.code;
  assert.equal(create.json.session.status, 'lobby');
  assert.equal(create.json.session.stepCount, 2); // pages → steps

  // public info
  const info = await teacher.get(`/api/live/${liveCode}`);
  assert.equal(info.status, 200);
  assert.equal(info.json.session.status, 'lobby');

  // join by name
  const j1 = await teacher.post('/api/live/join', { code: liveCode, name: 'Elias' });
  assert.equal(j1.status, 200, j1.text);
  assert.equal(j1.json.resumed, false);
  assert.equal(j1.json.session.status, 'lobby');
  assert.equal(j1.json.items.length, 0); // lobby → no items yet

  // rejoin same name → same participant, fresh token (old one invalidated)
  const j2 = await teacher.post('/api/live/join', { code: liveCode, name: 'Elias' });
  assert.equal(j2.json.resumed, true);
  assert.equal(j2.json.participant.id, j1.json.participant.id);
  const liveToken = j2.json.token;

  // start → step 0 (page 1)
  const start = await teacher.post(`/api/live/${liveCode}/control`, { action: 'start' });
  assert.equal(start.status, 200, start.text);
  assert.equal(start.json.session.status, 'live');
  assert.equal(start.json.step.id, 'pg1');

  // participant sees step-0 items only
  const me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.status, 200, me.text);
  assert.deepEqual(me.json.items.map((i) => i.id).sort(), ['intro1', 'q1', 'q2']);
  assert.equal(me.json.step.id, 'pg1');
  // answers masked in live payload too
  assert.equal(me.json.items.find((i) => i.id === 'q1').config.choices[0].correct, undefined);

  // item of step 2 locked
  const lockedSave = await teacher.put('/api/live/participant/responses/q3', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(lockedSave.status, 409);
  assert.equal(lockedSave.json.error.code, 'item_locked');

  // live default: instant feedback OFF → autosave is scored but result withheld
  const saveHidden = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(saveHidden.status, 200, saveHidden.text);
  assert.equal(saveHidden.json.result, null);
  assert.equal(saveHidden.json.score, 1);

  // teacher enables instant feedback for this session → result visible again
  const fb = await teacher.post(`/api/live/${liveCode}/feedback`, { instantFeedback: true });
  assert.equal(fb.status, 200, fb.text);
  assert.equal(fb.json.instantFeedback, true);
  const save = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.json.result.correct, true);

  const tstate = await teacher.get(`/api/live/${liveCode}/teacher`);
  assert.equal(tstate.status, 200);
  const statQ1 = tstate.json.stats.items.find((i) => i.itemId === 'q1');
  assert.equal(statQ1.correct, 1);
  assert.equal(statQ1.wrong, 0);
  assert.equal(statQ1.open, 0);
  assert.equal(tstate.json.stats.participants.length, 1);
  assert.equal(tstate.json.stats.participants[0].name, 'Elias');

  // audio broadcast accepted
  const audio = await teacher.post(`/api/live/${liveCode}/audio`, { action: 'play' });
  assert.equal(audio.status, 200);
  assert.equal(audio.json.broadcast, true);

  // next → step 1, q3 now accepted
  const next = await teacher.post(`/api/live/${liveCode}/control`, { action: 'next' });
  assert.equal(next.status, 200);
  assert.equal(next.json.step.id, 'pg2');
  const save3 = await teacher.put('/api/live/participant/responses/q3', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(save3.status, 200, save3.text);

  // end → joins rejected afterwards
  const end = await teacher.post(`/api/live/${liveCode}/control`, { action: 'end' });
  assert.equal(end.status, 200);
  assert.equal(end.json.session.status, 'done');
  const lateJoin = await teacher.post('/api/live/join', { code: liveCode, name: 'Late' });
  assert.equal(lateJoin.status, 409);
});

test('live: teacher SSE stream receives stats events', async () => {
  const create = await teacher.post(`/api/assignments/${lastAssignmentId}/live`, {});
  assert.ok(create.status === 200 || create.status === 201, create.text); // first session ended → new one
  const code = create.json.session.code;
  await teacher.post(`/api/live/${code}/control`, { action: 'start' });
  const join = await teacher.post('/api/live/join', { code, name: 'SSE-Kid' });
  const token = join.json.token;

  const stream = await fetch(`${baseUrl}/api/live/${code}/stream`, { headers: { cookie: teacher.cookieHeader() } });
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const readEvent = async (timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = buf.indexOf('\n\n');
      if (idx >= 0) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (raw.startsWith('data: ')) return JSON.parse(raw.slice(6));
        continue;
      }
      if (Date.now() >= deadline) return null;
      const chunk = await Promise.race([reader.read(), delay(Math.max(1, deadline - Date.now())).then(() => null)]);
      if (chunk === null || chunk.done) return null;
      buf += decoder.decode(chunk.value, { stream: true });
    }
  };

  const snapshot = await readEvent();
  assert.ok(snapshot && snapshot.type === 'snapshot');
  assert.equal(snapshot.session.code, code);

  await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c2'] } }, { liveToken: token });
  let stats = null;
  for (let i = 0; i < 5 && !stats; i += 1) {
    const ev = await readEvent();
    if (ev && ev.type === 'stats') stats = ev;
  }
  assert.ok(stats, 'expected a stats event after saving a response');
  const q1 = stats.stats.items.find((i) => i.itemId === 'q1');
  assert.equal(q1.wrong, 1);
  assert.equal(q1.correct, 0);

  await reader.cancel();
  await stream.body.cancel().catch(() => {});
});

test('live: per-step timer + audio policy + replay limit', async () => {
  const create = await teacher.post(`/api/assignments/${lastAssignmentId}/live`, {});
  const code = create.json.session.code;

  // start with a timer of 30 min → deadline set
  const start = await teacher.post(`/api/live/${code}/control`, { action: 'start', timerMinutes: 30 });
  assert.equal(start.status, 200);
  assert.ok(start.json.session.stepExpiresAt, 'stepExpiresAt set');

  // timer endpoint: set + clear
  const setT = await teacher.post(`/api/live/${code}/timer`, { minutes: 5 });
  assert.equal(setT.status, 200);
  assert.ok(setT.json.session.stepExpiresAt);
  const clearT = await teacher.post(`/api/live/${code}/timer`, { minutes: null });
  assert.equal(clearT.json.session.stepExpiresAt, null);

  // force the deadline into the past → responses rejected with step_time_up
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'openwidgets.db'));
  db.prepare("UPDATE live_sessions SET step_expires_at = '2000-01-01T00:00:00.000Z' WHERE code = ?").run(code);
  db.close();
  const join = await teacher.post('/api/live/join', { code, name: 'Timer Kid' });
  const token = join.json.token;
  const expiredSave = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken: token });
  assert.equal(expiredSave.status, 409);
  assert.equal(expiredSave.json.error.code, 'step_time_up');
  // restore a future deadline
  const db2 = new DatabaseSync(path.join(dataDir, 'openwidgets.db'));
  db2.prepare("UPDATE live_sessions SET step_expires_at = ? WHERE code = ?").run(new Date(Date.now() + 600000).toISOString(), code);
  db2.close();

  // audio policy: disable pupil self-play → audio-play rejected
  const pol1 = await teacher.post(`/api/live/${code}/audio-policy`, { broadcast: false, pupilPlay: false, maxPlays: 2 });
  assert.equal(pol1.status, 200);
  assert.equal(pol1.json.session.audioPolicy.broadcast, false);
  assert.equal(pol1.json.session.audioPolicy.pupilPlay, false);
  assert.equal(pol1.json.session.audioPolicy.maxPlays, 2);
  // q1 has no audio in this fixture → no_audio; use an item check instead:
  const playBlocked = await teacher.post('/api/live/participant/audio-play', { itemId: 'q1' }, { liveToken: token });
  assert.equal(playBlocked.status, 409);
  assert.equal(playBlocked.json.error.code, 'audio_disabled');

  // enable self-play with maxPlays=2 → intro1 (has audio) counts plays, 3rd rejected
  const pol2 = await teacher.post(`/api/live/${code}/audio-policy`, { pupilPlay: true, maxPlays: 2 });
  assert.equal(pol2.json.session.audioPolicy.pupilPlay, true);
  const p1 = await teacher.post('/api/live/participant/audio-play', { itemId: 'intro1' }, { liveToken: token });
  assert.equal(p1.status, 200);
  assert.equal(p1.json.allowed, true);
  assert.equal(p1.json.plays, 1);
  const p2 = await teacher.post('/api/live/participant/audio-play', { itemId: 'intro1' }, { liveToken: token });
  assert.equal(p2.json.allowed, true);
  const p3 = await teacher.post('/api/live/participant/audio-play', { itemId: 'intro1' }, { liveToken: token });
  assert.equal(p3.json.plays, 3);
  assert.equal(p3.json.allowed, false);
  // item without audio → 400
  const playNoAudio = await teacher.post('/api/live/participant/audio-play', { itemId: 'q1' }, { liveToken: token });
  assert.equal(playNoAudio.status, 400);

  // next with timerMinutes → deadline set again; step meta carries layout
  const next = await teacher.post(`/api/live/${code}/control`, { action: 'next', timerMinutes: 10 });
  assert.equal(next.status, 200);
  assert.ok(next.json.session.stepExpiresAt);
  assert.equal(next.json.step.id, 'pg2');
  assert.equal(next.json.step.layout, 'split'); // pg2 = text block + scoreable → auto resolves to split

  const end = await teacher.post(`/api/live/${code}/control`, { action: 'end' });
  assert.equal(end.status, 200);
});

test('live: session persists after end — read-only rejoin, CSV export, session list', async () => {
  const create = await teacher.post(`/api/assignments/${lastAssignmentId}/live`, {});
  assert.ok(create.status === 200 || create.status === 201, create.text);
  const code = create.json.session.code;

  await teacher.post(`/api/live/${code}/control`, { action: 'start' });
  const join = await teacher.post('/api/live/join', { code, name: 'Elias' });
  const token = join.json.token;
  const save = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken: token });
  assert.equal(save.status, 200, save.text);

  const end = await teacher.post(`/api/live/${code}/control`, { action: 'end' });
  assert.equal(end.json.session.status, 'done');
  assert.ok(end.json.session.endedAt, 'endedAt present after end');

  // unique URL stays reachable: public info still 200 with status done
  const info = await teacher.get(`/api/live/${code}`);
  assert.equal(info.status, 200);
  assert.equal(info.json.session.status, 'done');
  assert.equal(info.json.session.url, `/l/${code}`);

  // unknown name after end → 409 session_done
  const late = await teacher.post('/api/live/join', { code, name: 'Unknown' });
  assert.equal(late.status, 409);
  assert.equal(late.json.error.code, 'session_done');

  // known name → read-only rejoin with own responses + all page items
  const rejoin = await teacher.post('/api/live/join', { code, name: 'Elias' });
  assert.equal(rejoin.status, 200, rejoin.text);
  assert.equal(rejoin.json.resumed, true);
  assert.equal(rejoin.json.readOnly, true);
  assert.equal(rejoin.json.session.status, 'done');
  assert.deepEqual(rejoin.json.items.map((i) => i.id).sort(), ['intro1', 'intro2', 'q1', 'q2', 'q3']);
  assert.equal(rejoin.json.responses.length, 1);
  assert.equal(rejoin.json.responses[0].result.correct, true);

  // writes after end → 409 not_live
  const lateSave = await teacher.put('/api/live/participant/responses/q2', { response: { selected: ['c1'] } }, { liveToken: rejoin.json.token });
  assert.equal(lateSave.status, 409);
  assert.equal(lateSave.json.error.code, 'not_live');

  // CSV export works after end and contains the participant + item columns
  const res = await fetch(`${baseUrl}/api/live/${code}/export.csv`, { headers: { cookie: teacher.cookieHeader() } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/csv/);
  assert.match(res.headers.get('content-disposition') || '', /live-.*-results\.csv/);
  const csv = await res.text();
  assert.match(csv, /session_code,/);
  assert.match(csv, new RegExp(`Elias`));
  assert.match(csv, /participant,status,score,max_score,percent,submitted_at/);
  assert.ok(csv.includes('q1'), 'item column q1 present');

  // assignment lists the ended session (URL stays visible in the dashboard)
  const list = await teacher.get(`/api/assignments/${lastAssignmentId}/live-sessions`);
  assert.equal(list.status, 200, list.text);
  const entry = list.json.sessions.find((s) => s.code === code);
  assert.ok(entry, 'session listed');
  assert.equal(entry.status, 'done');
  assert.equal(entry.url, `/l/${code}`);
  assert.equal(entry.participantCount, 1);
});

test('live: manual check (step/all) with percent+grade, reveal state; page submit returns item results', async () => {
  const create = await teacher.post(`/api/assignments/${lastAssignmentId}/live`, {});
  assert.ok(create.status === 200 || create.status === 201, create.text);
  const code = create.json.session.code;
  await teacher.post(`/api/live/${code}/control`, { action: 'start' });
  const join = await teacher.post('/api/live/join', { code, name: 'CheckKid' });
  const token = join.json.token;
  await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken: token });

  // check current step (pg1: q1 + q2 scoreable)
  const checkStep = await teacher.post(`/api/live/${code}/check`, { scope: 'step' });
  assert.equal(checkStep.status, 200, checkStep.text);
  assert.equal(checkStep.json.check.scope, 'step');
  const p = checkStep.json.check.participants.find((entry) => entry.name === 'CheckKid');
  assert.equal(p.correct, 1);
  assert.equal(p.total, 2);
  assert.equal(p.percent, 50);
  assert.equal(p.grade, 4); // Austrian scale: >=50 → 4
  assert.equal(checkStep.json.check.classPercent, 50);
  assert.equal(checkStep.json.check.items.length, 2);

  // check whole worksheet (q1+q2+q3)
  const checkAll = await teacher.post(`/api/live/${code}/check`, { scope: 'all' });
  assert.equal(checkAll.json.check.scope, 'all');
  assert.equal(checkAll.json.check.participants[0].total, 3);
  assert.ok(checkAll.json.check.participants[0].percent < 50);
  assert.equal(checkAll.json.check.participants[0].grade, 5);

  // last_check persisted on teacher payload
  const tstate = await teacher.get(`/api/live/${code}/teacher`);
  assert.equal(tstate.json.lastCheck.scope, 'all');
  assert.equal(tstate.json.lastCheck.participants[0].name, 'CheckKid');

  // reveal solutions → session + participant payload carry it
  const reveal = await teacher.post(`/api/live/${code}/reveal`, { show: true });
  assert.equal(reveal.status, 200);
  assert.equal(reveal.json.reveal.show, true);
  const me = await teacher.get('/api/live/participant', { liveToken: token });
  assert.equal(me.json.reveal.show, true);
  const revealItem = await teacher.post(`/api/live/${code}/reveal`, { show: true, itemId: 'q1' });
  assert.equal(revealItem.json.reveal.items.q1, true);
  assert.equal(revealItem.json.reveal.show, true); // global stays
  const revealOff = await teacher.post(`/api/live/${code}/reveal`, { show: false });
  assert.equal(revealOff.json.reveal.show, false);
  assert.equal(revealOff.json.reveal.items.q1, true); // per-item kept

  await teacher.post(`/api/live/${code}/control`, { action: 'end' });

  // page submit (assignment flow) returns per-item results
  const pj = await teacher.post('/api/join', { code: assignmentCode, name: 'PageKid' });
  const ptoken = pj.json.participantToken;
  await teacher.put('/api/participant/responses/q1', { response: { selected: ['c1'] } }, { token: ptoken });
  const submit = await teacher.post('/api/participant/pages/pg1/submit', {}, { token: ptoken });
  assert.equal(submit.status, 200, submit.text);
  assert.ok(Array.isArray(submit.json.items));
  const q1res = submit.json.items.find((entry) => entry.itemId === 'q1');
  assert.equal(q1res.correct, true);
  assert.equal(q1res.answered, true);
  const q2res = submit.json.items.find((entry) => entry.itemId === 'q2');
  assert.equal(q2res.correct, false);
  assert.equal(q2res.answered, false);
});

test('text gaps with points=0 accept responses (MOCK-SA bug: "does not accept a response")', async () => {
  const def = {
    v: 1, template: 'worksheet', locale: 'en', title: 'GapFix',
    items: [
      { id: 'g1', type: 'text', points: 0, stem: 'Complete the sentence.', config: { text: "Finn's <<email##e-mail>> address is finn12@free.com." } },
    ],
  };
  const imp = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: def });
  assert.equal(imp.status, 201, imp.text);
  const pub = await teacher.post(`/api/activities/${imp.json.activity.id}/publish`, { title: 'GapFix' });
  assert.equal(pub.status, 201, pub.text);
  const join = await teacher.post('/api/join', { code: pub.json.assignment.code, name: 'GapKid' });
  assert.equal(join.status, 200, join.text);
  const token = join.json.participantToken;
  // the gap item is scoreable even with points=0 and accepts a response
  const save = await teacher.put('/api/participant/responses/g1', { response: { gaps: { g1: 'e-mail' } } }, { token });
  assert.equal(save.status, 200, save.text); // was 400 invalid_response before the fix
  assert.equal(save.json.result.correct, true); // ## alternative accepted
  const saveWrong = await teacher.put('/api/participant/responses/g1', { response: { gaps: { g1: 'nope' } } }, { token });
  assert.equal(saveWrong.json.result.correct, false);
  // join payload exposes the item with masked answers
  const me = await teacher.get('/api/participant', { token });
  const items = (me.json.activity && me.json.activity.items) || me.json.items || [];
  const item = items.find((i) => i.id === 'g1');
  assert.ok(item, 'gap item present');
  assert.ok(!JSON.stringify(item.config).includes('email##e-mail'), 'answers masked for student');
});

test('pages: empty auto-saved gap responses do NOT count as answered and cannot pass a page', async () => {
  const def = {
    v: 1, template: 'worksheet', locale: 'en', title: 'EmptyGapPass',
    settings: { pagesMode: 'sequential', pageMinPercent: 80 },
    pages: [{ id: 'p1', title: 'P1', itemIds: ['mc', 'gap'] }],
    items: [
      { id: 'mc', type: 'multiple_choice', points: 1, stem: '1+1?', config: { multi: false, shuffle: false, choices: [{ id: 'c1', text: '2', correct: true }, { id: 'c2', text: '3' }] } },
      { id: 'gap', type: 'text', points: 1, stem: 'Fill in.', config: { text: 'It is <<blue>>.' } },
    ],
  };
  const imp = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: def });
  assert.equal(imp.status, 201, imp.text);
  const pub = await teacher.post(`/api/activities/${imp.json.activity.id}/publish`, { title: 'EmptyGapPass' });
  const join = await teacher.post('/api/join', { code: pub.json.assignment.code, name: 'EmptyGap' });
  const token = join.json.participantToken;
  // MC answered correctly; gap "answered" with an EMPTY string (auto-save artifact)
  await teacher.put('/api/participant/responses/mc', { response: { selected: ['c1'] } }, { token });
  await teacher.put('/api/participant/responses/gap', { response: { gaps: { g1: '' } } }, { token });
  const submit = await teacher.post('/api/participant/pages/p1/submit', {}, { token });
  assert.equal(submit.status, 200, submit.text);
  assert.equal(submit.json.total, 2);
  assert.equal(submit.json.answered, 1, 'empty gap response must not count as answered');
  assert.equal(submit.json.correct, 1);
  assert.equal(submit.json.percent, 50);
  assert.equal(submit.json.passed, false, 'must not pass via all-answered with an empty answer');
  const gapRes = submit.json.items.find((i) => i.itemId === 'gap');
  assert.equal(gapRes.answered, false);
  // now really fill the gap → passes
  await teacher.put('/api/participant/responses/gap', { response: { gaps: { g1: 'blue' } } }, { token });
  const submit2 = await teacher.post('/api/participant/pages/p1/submit', {}, { token });
  assert.equal(submit2.json.answered, 2);
  assert.equal(submit2.json.correct, 2);
  assert.equal(submit2.json.passed, true);
});
