// Live-worksheet fixes: (1) solution reveal actually delivers solution lines to
// students, (2) per-session instant-feedback override gates per-item results,
// (3) audio broadcast accepts an itemId. Integration tests against a spawned
// server, mirroring live-pages.test.js.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwidgets-livefix-'));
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
let assignmentId = '';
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

  // worksheet with one MC item (key '2') and one short answer (key 'Paris')
  const definition = {
    v: 1,
    template: 'worksheet',
    locale: 'en',
    title: 'Live fixes mock',
    settings: {},
    pages: [{ id: 'p1', title: 'All', itemIds: ['intro', 'q1', 'q2'] }],
    items: [
      { id: 'intro', type: 'text', points: 0, media: { type: 'audio', assetId: 'asset-tom' }, config: { text: 'Read this.' } },
      { id: 'q1', type: 'multiple_choice', points: 1, stem: '1+1?', config: { multi: false, shuffle: false, choices: [{ id: 'c1', text: '2', correct: true }, { id: 'c2', text: '3' }] } },
      { id: 'q2', type: 'short_answer', points: 1, stem: 'Capital of France?', config: { accepted: ['Paris'] } },
    ],
  };
  const created = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: definition });
  assert.equal(created.status, 201, created.text);
  const pub = await teacher.post(`/api/activities/${created.json.activity.id}/publish`, { title: 'Live fixes mock' });
  assert.equal(pub.status, 201, pub.text);
  assignmentId = pub.json.assignment.id;
});

after(async () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
    await Promise.race([new Promise((resolve) => serverProcess.once('exit', resolve)), delay(3000)]);
  }
  if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
});

async function startLiveSession() {
  const create = await teacher.post(`/api/assignments/${assignmentId}/live`, {});
  assert.ok(create.status === 200 || create.status === 201, create.text);
  const code = create.json.session.code;
  const start = await teacher.post(`/api/live/${code}/control`, { action: 'start' });
  assert.equal(start.status, 200, start.text);
  return code;
}

test('live fixes: reveal delivers solution lines only for revealed items', async () => {
  liveCode = await startLiveSession();
  const join = await teacher.post('/api/live/join', { code: liveCode, name: 'RevealKid' });
  assert.equal(join.status, 200, join.text);
  const liveToken = join.json.token;

  // not revealed yet → no solution key, and keys stay masked
  let me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.status, 200, me.text);
  const q1a = me.json.items.find((i) => i.id === 'q1');
  assert.equal(q1a.solution, undefined);
  assert.equal(q1a.config.choices[0].correct, undefined);

  // reveal one item → solution line for q1 only
  let rv = await teacher.post(`/api/live/${liveCode}/reveal`, { show: true, itemId: 'q1' });
  assert.equal(rv.status, 200, rv.text);
  assert.equal(rv.json.reveal.items.q1, true);
  me = await teacher.get('/api/live/participant', { liveToken });
  const q1 = me.json.items.find((i) => i.id === 'q1');
  const q2 = me.json.items.find((i) => i.id === 'q2');
  assert.deepEqual(q1.solution, ['2']);
  assert.equal(q2.solution, undefined);

  // reveal all → q2 gets its solution too
  rv = await teacher.post(`/api/live/${liveCode}/reveal`, { show: true });
  assert.equal(rv.status, 200);
  me = await teacher.get('/api/live/participant', { liveToken });
  assert.deepEqual(me.json.items.find((i) => i.id === 'q1').solution, ['2']);
  assert.deepEqual(me.json.items.find((i) => i.id === 'q2').solution, ['Paris']);

  // hide all again → solutions disappear from the payload (per-item stays)
  rv = await teacher.post(`/api/live/${liveCode}/reveal`, { show: false });
  assert.equal(rv.status, 200);
  me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.json.items.find((i) => i.id === 'q2').solution, undefined);
  assert.deepEqual(me.json.items.find((i) => i.id === 'q1').solution, ['2']); // per-item reveal kept

  await teacher.post(`/api/live/${liveCode}/control`, { action: 'end' });
});

test('live fixes: instant feedback is on by default, off hides per-item result but keeps scoring', async () => {
  liveCode = await startLiveSession();
  const join = await teacher.post('/api/live/join', { code: liveCode, name: 'FeedbackKid' });
  const liveToken = join.json.token;

  // default: session reports instantFeedback true (inherited from worksheet settings)
  let me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.json.session.instantFeedback, true);

  // save a correct answer → result visible
  let save = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.json.result.correct, true);
  me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.json.responses.find((r) => r.itemId === 'q1').result.correct, true);

  // teacher turns instant feedback OFF for this session
  const off = await teacher.post(`/api/live/${liveCode}/feedback`, { instantFeedback: false });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.instantFeedback, false);
  assert.equal(off.json.session.instantFeedback, false);

  // new save: stored + scored (teacher stats), but no result in response or payload
  save = await teacher.put('/api/live/participant/responses/q2', { response: { text: 'Paris' } }, { liveToken });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.json.saved, true);
  assert.equal(save.json.result, null);
  assert.equal(save.json.score, 2); // q1 (1) + q2 (1) — scoring still happens
  me = await teacher.get('/api/live/participant', { liveToken });
  const r1 = me.json.responses.find((r) => r.itemId === 'q1');
  const r2 = me.json.responses.find((r) => r.itemId === 'q2');
  assert.equal(r1.result, null, 'results withheld while feedback off');
  assert.equal(r2.result, null);
  assert.equal(me.json.session.instantFeedback, false);

  // teacher stats still see correct answers
  const tstate = await teacher.get(`/api/live/${liveCode}/teacher`);
  assert.equal(tstate.json.stats.items.find((i) => i.itemId === 'q1').correct, 1);
  assert.equal(tstate.json.stats.items.find((i) => i.itemId === 'q2').correct, 1);

  // null → inherit worksheet setting again (default true)
  const reset = await teacher.post(`/api/live/${liveCode}/feedback`, { instantFeedback: null });
  assert.equal(reset.status, 200, reset.text);
  assert.equal(reset.json.instantFeedback, true);
  save = await teacher.put('/api/live/participant/responses/q2', { response: { text: 'London' } }, { liveToken });
  assert.equal(save.json.result.correct, false); // result visible again

  // invalid payload rejected
  const bad = await teacher.post(`/api/live/${liveCode}/feedback`, { instantFeedback: 'yes' });
  assert.equal(bad.status, 400);

  await teacher.post(`/api/live/${liveCode}/control`, { action: 'end' });
});

test('live fixes: worksheet setting instantFeedback=false is inherited by new sessions', async () => {
  const definition = {
    v: 1,
    template: 'worksheet',
    locale: 'en',
    title: 'No-instant-feedback mock',
    settings: { instantFeedback: false },
    items: [
      { id: 'q1', type: 'multiple_choice', points: 1, stem: '1+1?', config: { multi: false, shuffle: false, choices: [{ id: 'c1', text: '2', correct: true }, { id: 'c2', text: '3' }] } },
    ],
  };
  const created = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: definition });
  assert.equal(created.status, 201, created.text);
  const pub = await teacher.post(`/api/activities/${created.json.activity.id}/publish`, { title: 'No-instant-feedback mock' });
  assert.equal(pub.status, 201, pub.text);

  const create = await teacher.post(`/api/assignments/${pub.json.assignment.id}/live`, {});
  const code = create.json.session.code;
  assert.equal(create.json.session.instantFeedback, false, 'session inherits worksheet setting');
  await teacher.post(`/api/live/${code}/control`, { action: 'start' });
  const join = await teacher.post('/api/live/join', { code, name: 'QuietKid' });
  const liveToken = join.json.token;
  const save = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken });
  assert.equal(save.status, 200, save.text);
  assert.equal(save.json.result, null, 'no per-item result when inherited setting is off');
  assert.equal(save.json.score, 1);

  // explicit session override wins over the worksheet setting
  const on = await teacher.post(`/api/live/${code}/feedback`, { instantFeedback: true });
  assert.equal(on.json.instantFeedback, true);
  const save2 = await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c2'] } }, { liveToken });
  assert.equal(save2.json.result.correct, false);

  await teacher.post(`/api/live/${code}/control`, { action: 'end' });
});

test('live fixes: check pushes each pupil their own results even with feedback off', async () => {
  liveCode = await startLiveSession();
  const join = await teacher.post('/api/live/join', { code: liveCode, name: 'CheckKid' });
  const liveToken = join.json.token;
  await teacher.put('/api/live/participant/responses/q1', { response: { selected: ['c1'] } }, { liveToken });
  await teacher.put('/api/live/participant/responses/q2', { response: { text: 'London' } }, { liveToken });

  // feedback off → per-item results withheld from the pupil payload
  await teacher.post(`/api/live/${liveCode}/feedback`, { instantFeedback: false });
  let me = await teacher.get('/api/live/participant', { liveToken });
  assert.equal(me.json.responses.length, 2);
  assert.ok(me.json.responses.every((r) => r.result === null));

  // teacher check (current page) → class stats + pupil payload now carries results
  const chk = await teacher.post(`/api/live/${liveCode}/check`, { scope: 'step' });
  assert.equal(chk.status, 200, chk.text);
  assert.equal(chk.json.check.participants.length, 1);
  assert.equal(chk.json.check.participants[0].correct, 1); // q1 right, q2 wrong
  assert.equal(chk.json.check.participants[0].wrong, 1);
  me = await teacher.get('/api/live/participant', { liveToken });
  const r1 = me.json.responses.find((r) => r.itemId === 'q1');
  const r2 = me.json.responses.find((r) => r.itemId === 'q2');
  assert.equal(r1.result.correct, true);
  assert.equal(r1.result.autoScore, 1);
  assert.equal(r2.result.correct, false);

  await teacher.post(`/api/live/${liveCode}/control`, { action: 'end' });
});

test('live fixes: audio broadcast accepts a target itemId', async () => {
  liveCode = await startLiveSession();
  const all = await teacher.post(`/api/live/${liveCode}/audio`, { action: 'play' });
  assert.equal(all.status, 200);
  assert.equal(all.json.broadcast, true);
  const targeted = await teacher.post(`/api/live/${liveCode}/audio`, { action: 'replay', itemId: 'intro' });
  assert.equal(targeted.status, 200, targeted.text);
  assert.equal(targeted.json.itemId, 'intro');
  const bad = await teacher.post(`/api/live/${liveCode}/audio`, { action: 'explode' });
  assert.equal(bad.status, 400);
  await teacher.post(`/api/live/${liveCode}/control`, { action: 'end' });
});
