// OCR → KI-writing integration tests: vision chatJson request shapes (mocked
// fetch), sanitizeOcrResult / sanitizeWritingFeedback errorTags, and the
// endpoints (pupil writing-ocr, teacher ocr-batch / transcript / feedback-for,
// monitor transcripts) against a spawned server + mock LLM.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwidgets-ocr-'));
process.env.DATA_DIR = dataDir; // prompts/core read the DB lazily; set before imports

const { chatJson } = await import('../server/llm/core.js');
const { sanitizeOcrResult, sanitizeWritingFeedback, buildOcrPrompt, buildWritingFeedbackPrompt } = await import('../server/llm/prompts.js');
const { normalizePersonName, bestNameMatch } = await import('../shared/util.js');

// ---------------------------------------------------------------------------
// Unit: prompt builders + sanitizers
// ---------------------------------------------------------------------------

test('unit: buildOcrPrompt asks for verbatim JSON transcription + handwritten name', () => {
  const { system, user } = buildOcrPrompt({ locale: 'de' });
  assert.match(system, /OCR engine/);
  assert.match(system, /VERBATIM/);
  assert.match(system, /\[\?\]/);
  assert.match(system, /"name"/);
  assert.match(system, /NAME/i);
  assert.match(user, /image/i);
});

test('unit: sanitizeOcrResult bounds text and keeps confidence + name', () => {
  const out = sanitizeOcrResult({ text: 'Hallo Welt', name: '  Anna Müller ', confidence: 5, language: 'de' });
  assert.equal(out.text, 'Hallo Welt');
  assert.equal(out.name, 'Anna Müller');
  assert.equal(out.confidence, 1);
  assert.equal(out.language, 'de');
  const empty = sanitizeOcrResult({ text: '```{}```' });
  assert.equal(empty.text, '{}');
  assert.equal(empty.name, '');
  assert.equal(empty.confidence, null);
  const long = sanitizeOcrResult({ text: 'x'.repeat(50000), name: 'n'.repeat(200) });
  assert.equal(long.text.length, 20000);
  assert.equal(long.name.length, 80);
  const dirty = sanitizeOcrResult({ text: 't', name: 'A<b>"\'B' });
  assert.equal(dirty.name, 'AbB');
});

test('unit: normalizePersonName + bestNameMatch (OCR name -> roster)', () => {
  assert.equal(normalizePersonName('  Müller-Schmidt  '), 'muller-schmidt');
  assert.equal(normalizePersonName('JOSÉ  García'), 'jose garcia');
  assert.equal(normalizePersonName(''), '');
  const roster = [
    { id: 'a', name: 'Anna Weber' },
    { id: 'b', name: 'Müller-Schmidt, Lukas' },
    { id: 'c', name: 'Jana Kurz' },
  ];
  // exact (case/diacritics-insensitive)
  assert.deepEqual(bestNameMatch('anna weber', roster), { id: 'a', name: 'Anna Weber', how: 'exact' });
  // OCR reordered "Müller-Schmidt, Lukas" -> "Muller-Schmidt Lukas": exact after normalization
  const m = bestNameMatch('Muller-Schmidt Lukas', roster);
  assert.equal(m.id, 'b');
  assert.equal(m.how, 'exact');
  // OCR dropped the last name: partial containment match
  const p = bestNameMatch('Müller-Schmidt', roster);
  assert.equal(p.id, 'b');
  assert.equal(p.how, 'partial');
  // short first name only -> partial
  assert.equal(bestNameMatch('Jana', roster).id, 'c');
  // no name / no match
  assert.equal(bestNameMatch('', roster), null);
  assert.equal(bestNameMatch('Xyz Qqq', roster), null);
  // too-short partial must not match
  assert.equal(bestNameMatch('An', roster), null);
});

test('unit: sanitizeWritingFeedback keeps errorTags (valid codes only) + nextStep', () => {
  const criteria = [{ id: 'c1', label: 'Inhalt' }, { id: 'c2', label: 'Struktur' }];
  const out = sanitizeWritingFeedback({
    summary: 'Gut!',
    nextStep: 'Übe has got / hasnt got.',
    criteria: [{ id: 'c1', label: 'Inhalt', met: 0.5, comment: 'ok', tip: 'mehr' }],
    errorTags: [
      { code: 'g', quote: 'he have', note: '3. Person EZ' },
      { code: 'XX', quote: 'nope', note: 'invalid code dropped' },
      { code: 'R', quote: 'x'.repeat(500), note: 'y'.repeat(500) },
    ],
  }, criteria);
  assert.equal(out.nextStep, 'Übe has got / hasnt got.');
  assert.equal(out.errorTags.length, 2);
  assert.equal(out.errorTags[0].code, 'G');
  assert.equal(out.errorTags[0].quote, 'he have');
  assert.equal(out.errorTags[1].code, 'R');
  assert.ok(out.errorTags[1].quote.length <= 80);
  assert.ok(out.errorTags[1].note.length <= 300);
  assert.equal(out.criteria.length, 1); // unknown criterion c2 filtered out
});

test('unit: writing feedback prompt includes the error taxonomy', () => {
  const { system } = buildWritingFeedbackPrompt({ locale: 'de', criteria: [{ id: 'c1', label: 'Inhalt' }], text: 'Ein Text.' });
  assert.match(system, /errorTags/);
  assert.match(system, /Rechtschreibung/);
  assert.match(system, /nextStep/);
});

// ---------------------------------------------------------------------------
// Unit: chatJson vision request shapes (mocked fetchImpl)
// ---------------------------------------------------------------------------

test('unit: chatJson sends image_url part for openrouter', async () => {
  process.env.OW_LLM_PROVIDER = 'openrouter';
  process.env.OW_LLM_API_KEY = 'sk-or-test-abcdef';
  process.env.OW_LLM_BASE_URL = 'http://llm.test';
  process.env.OW_LLM_MODEL = 'mock/vision';
  process.env.OW_LLM_ENABLED = '1';
  let seen;
  const fetchImpl = async (url, init) => {
    seen = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"text":"abc"}' } }] }),
    };
  };
  const out = await chatJson({
    system: 'sys',
    user: 'transcribe',
    image: { mime: 'image/png', base64: Buffer.from('pngbytes').toString('base64') },
    fetchImpl,
  });
  assert.deepEqual(out, { text: 'abc' });
  const userMsg = seen.messages.find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content));
  const img = userMsg.content.find((p) => p.type === 'image_url');
  assert.ok(img, 'image_url part present');
  assert.match(img.image_url.url, /^data:image\/png;base64,/);
  delete process.env.OW_LLM_BASE_URL;
});

test('unit: chatJson sends inlineData part for gemini', async () => {
  process.env.OW_LLM_PROVIDER = 'gemini';
  process.env.OW_LLM_API_KEY = 'gemini-key-123';
  process.env.OW_LLM_BASE_URL = 'http://gemini.test';
  process.env.OW_LLM_MODEL = 'gemini-2.0-flash';
  process.env.OW_LLM_ENABLED = '1';
  let seen;
  const fetchImpl = async (url, init) => {
    seen = JSON.parse(init.body);
    return {
      ok: true,
      json: async () => ({ candidates: [{ content: { parts: [{ text: '{"text":"ok"}' }] } }] }),
    };
  };
  await chatJson({ system: 'sys', user: 'u', image: { mime: 'image/jpeg', base64: 'QUJD' }, fetchImpl });
  const parts = seen.contents[0].parts;
  const img = parts.find((p) => p.inlineData);
  assert.ok(img, 'inlineData part present');
  assert.equal(img.inlineData.mimeType, 'image/jpeg');
  assert.equal(img.inlineData.data, 'QUJD');
  delete process.env.OW_LLM_BASE_URL;
});

test('unit: chatJson rejects non-image mime in image part (sends text only)', async () => {
  process.env.OW_LLM_PROVIDER = 'openrouter';
  process.env.OW_LLM_API_KEY = 'sk-or-test-abcdef';
  process.env.OW_LLM_BASE_URL = 'http://llm.test';
  process.env.OW_LLM_MODEL = 'mock/vision';
  process.env.OW_LLM_ENABLED = '1';
  let seen;
  const fetchImpl = async (url, init) => {
    seen = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] }) };
  };
  await chatJson({ system: 's', user: 'u', image: { mime: 'text/html', base64: 'PGI+' }, fetchImpl });
  const userMsg = seen.messages.find((m) => m.role === 'user');
  assert.equal(typeof userMsg.content, 'string', 'no image part for invalid mime');
  delete process.env.OW_LLM_BASE_URL;
});

// ---------------------------------------------------------------------------
// Integration: spawned app + mock LLM (openrouter shape)
// ---------------------------------------------------------------------------

const ADMIN = { email: 'admin@school.at', password: 'admin12345!', name: 'Admin' };
let mockPort = 0;
let appPort = 0;
let baseUrl = '';
let appProcess = null;
let mockServer = null;
let logFd = null;
const mockRequests = [];

// 1x1 transparent PNG
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function mockLlmHandler(req, res) {
  if (req.method !== 'POST' || req.url !== '/api/v1/chat/completions') {
    res.writeHead(404).end();
    return;
  }
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => {
    const payload = JSON.parse(data || '{}');
    mockRequests.push(payload);
    const system = payload.messages.find((m) => m.role === 'system')?.content || '';
    const userMsg = [...payload.messages].reverse().find((m) => m.role === 'user');
    const userRaw = userMsg ? userMsg.content : '';
    const user = typeof userRaw === 'string' ? userRaw : JSON.stringify(userRaw);
    const hasImage = Array.isArray(userRaw) && userRaw.some((p) => p.type === 'image_url');
    let answer;
    if (/OCR engine/i.test(system)) {
      answer = {
        text: 'Ich heisse Tom. Er hat ein Hund und wohnen in Wien.',
        confidence: 0.92,
        language: 'de',
        _imageSeen: hasImage,
      };
    } else if (/formative feedback/i.test(system)) {
      answer = {
        summary: 'Guter Anfang — die Idee ist klar.',
        nextStep: 'Übe has got / hasn\'t got mit eigenen Sätzen.',
        criteria: [
          { id: 'c1', label: 'Inhalt', met: 0.7, comment: 'Zwei Details sind gut.', tip: 'Ein Beispiel ergänzen.' },
          { id: 'c2', label: 'Struktur', met: 0.9, comment: 'Klare Absätze.', tip: 'Schlussatz ausbauen.' },
        ],
        errorTags: [
          { code: 'G', quote: 'Er wohnen', note: '3. Person Singular: wohnt' },
          { code: 'R', quote: 'heisse', note: 'ß nach langem Vokal: heiße' },
        ],
      };
    } else {
      answer = { ok: true };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) } }] }));
  });
}

class Client {
  constructor(base) {
    this.base = base;
    this.cookies = new Map();
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async request(pathname, { method = 'GET', body, token, raw, rawType } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (raw !== undefined) headers['Content-Type'] = rawType || 'application/octet-stream';
    const jar = this.cookieHeader();
    if (jar) headers.Cookie = jar;
    if (token) headers['x-participant-token'] = token;
    const response = await fetch(this.base + pathname, {
      method,
      headers,
      body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
    });
    const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const pair = cookie.split(';')[0];
      const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = Buffer.from(await response.arrayBuffer()).toString('utf8');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: response.status, text, json };
  }
  get(p, o) { return this.request(p, { ...o, method: 'GET' }); }
  post(p, b, o) { return this.request(p, { ...o, method: 'POST', body: b }); }
  put(p, b, o) { return this.request(p, { ...o, method: 'PUT', body: b }); }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitHealthy(url) {
  for (let i = 0; i < 150; i += 1) {
    try {
      const r = await fetch(`${url}/api/health`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not become healthy');
}

const teacher = new Client('');
let assignmentCode = '';
let assignmentId = '';
let writingItemId = 'w1';
let participantToken = '';
let participantId = '';

before(async () => {
  mockPort = await freePort();
  appPort = await freePort();
  baseUrl = `http://127.0.0.1:${appPort}`;
  teacher.base = baseUrl;
  mockServer = http.createServer(mockLlmHandler);
  await new Promise((resolve) => mockServer.listen(mockPort, '127.0.0.1', resolve));

  const logPath = path.join(dataDir, 'server.log');
  logFd = fs.openSync(logPath, 'a');
  appProcess = spawn(process.execPath, ['server/index.js'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PORT: String(appPort),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      NODE_ENV: 'test',
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
      ADMIN_NAME: ADMIN.name,
      OW_LLM_PROVIDER: 'openrouter',
      OW_LLM_API_KEY: 'mock-api-key-abcdef',
      OW_LLM_BASE_URL: `http://127.0.0.1:${mockPort}`,
      OW_LLM_MODEL: 'mock/vision-free',
      OW_LLM_ENABLED: '1',
    },
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  await waitHealthy(baseUrl);

  const login = await teacher.post('/api/auth/login', { email: ADMIN.email, password: ADMIN.password });
  assert.equal(login.status, 200, login.text);

  const definition = {
    v: 1,
    template: 'worksheet',
    locale: 'de',
    title: 'OCR mock',
    items: [
      {
        id: writingItemId,
        type: 'writing',
        points: 5,
        stem: 'Beschreibe deinen besten Freund (mind. 10 Sätze).',
        config: {
          gradeLevel: '5. Klasse',
          criteria: [
            { id: 'c1', label: 'Inhalt', weight: 50, description: 'Adressat, Details' },
            { id: 'c2', label: 'Struktur', weight: 50, description: 'Absätze, roter Faden' },
          ],
          requiredWords: ['has got'],
          minWords: 20,
        },
      },
    ],
  };
  const created = await teacher.post('/api/activities/import', { format: 'openwidgets.activity', formatVersion: 1, activity: definition });
  assert.equal(created.status, 201, created.text);
  const pub = await teacher.post(`/api/activities/${created.json.activity.id}/publish`, { title: 'OCR mock' });
  assert.equal(pub.status, 201, pub.text);
  assignmentCode = pub.json.assignment.code;
  assignmentId = pub.json.assignment.id;

  const join = await teacher.post('/api/join', { code: assignmentCode, name: 'OcrKid' });
  assert.equal(join.status, 200, join.text);
  participantToken = join.json.participantToken;
  participantId = join.json.participant.id;
});

after(async () => {
  if (appProcess && !appProcess.killed) appProcess.kill('SIGTERM');
  if (mockServer) mockServer.close();
  if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
});

test('pupil: upload photo asset, OCR it via vision LLM, get verbatim text', async () => {
  const up = await teacher.request('/api/participant/assets?filename=essay.png', {
    method: 'POST',
    raw: PNG_1PX,
    rawType: 'image/png',
    token: participantToken,
  });
  assert.equal(up.status, 201, up.text);
  const assetId = up.json.asset.id;
  assert.equal(up.json.asset.mime, 'image/png');

  const ocr = await teacher.post('/api/llm/writing-ocr', { assetId }, { token: participantToken });
  assert.equal(ocr.status, 200, ocr.text);
  assert.equal(ocr.json.text, 'Ich heisse Tom. Er hat ein Hund und wohnen in Wien.');
  assert.equal(ocr.json.confidence, 0.92);
  assert.equal(ocr.json.language, 'de');

  // the mock saw an image part
  const last = mockRequests[mockRequests.length - 1];
  const userMsg = [...last.messages].reverse().find((m) => m.role === 'user');
  assert.ok(Array.isArray(userMsg.content) && userMsg.content.some((p) => p.type === 'image_url'), 'vision request included the image');

  // unknown / non-image asset rejected
  const bad = await teacher.post('/api/llm/writing-ocr', { assetId: 'does-not-exist' }, { token: participantToken });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'not_an_image');

  // unauthenticated rejected
  const anon = await teacher.post('/api/llm/writing-ocr', { assetId });
  assert.equal(anon.status, 401);
});

test('pupil: participant audio upload still works (regression)', async () => {
  // minimal WAV header bytes are enough — the server re-encodes via ffmpeg if present;
  // if ffmpeg is missing the upload may 4xx, but it must NOT be "unsupported_type" for audio.
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40)]);
  const up = await teacher.request('/api/participant/assets?filename=a.wav', {
    method: 'POST',
    raw: wav,
    rawType: 'audio/wav',
    token: participantToken,
  });
  assert.notEqual(up.status, 400);
});

test('teacher: batch OCR of own photo assets', async () => {
  const up = await teacher.request('/api/assets?filename=klasse1.jpg', { method: 'POST', raw: PNG_1PX, rawType: 'image/png' });
  assert.equal(up.status, 201, up.text);
  const assetId = up.json.asset.id;

  const batch = await teacher.post('/api/llm/ocr-batch', { assetIds: [assetId, 'nope'], locale: 'de' });
  assert.equal(batch.status, 200, batch.text);
  assert.equal(batch.json.results.length, 2);
  assert.equal(batch.json.results[0].text, 'Ich heisse Tom. Er hat ein Hund und wohnen in Wien.');
  assert.equal(batch.json.results[0].filename, 'klasse1.jpg');
  assert.equal(batch.json.results[1].error, 'not_an_image');

  const empty = await teacher.post('/api/llm/ocr-batch', { assetIds: [] });
  assert.equal(empty.status, 400);

  const anon = new Client(baseUrl);
  const unauth = await anon.post('/api/llm/ocr-batch', { assetIds: [assetId] });
  assert.equal(unauth.status, 401);
});

test('teacher: store OCR transcript, monitor shows it, feedback-for runs the KI loop', async () => {
  // transcript for the pupil's writing item
  const tr = await teacher.post('/api/writing/transcript', {
    assignmentId,
    itemId: writingItemId,
    participantId,
    text: 'Ich heisse Tom. Er hat ein Hund und wohnen in Wien.',
  });
  assert.equal(tr.status, 200, tr.text);
  assert.equal(tr.json.transcript.text.includes('wohnen'), true);

  // upsert again → still one transcript
  const tr2 = await teacher.post('/api/writing/transcript', {
    assignmentId, itemId: writingItemId, participantId, text: 'Korrigierter Text.'
  });
  assert.equal(tr2.status, 200);
  assert.equal(tr2.json.transcript.id, tr.json.transcript.id);
  assert.equal(tr2.json.transcript.text, 'Korrigierter Text.');

  // wrong participant / item rejected
  const badP = await teacher.post('/api/writing/transcript', { assignmentId, itemId: writingItemId, participantId: 'nope', text: 'x' });
  assert.equal(badP.status, 404);
  const badI = await teacher.post('/api/writing/transcript', { assignmentId, itemId: 'nope', participantId, text: 'x' });
  assert.equal(badI.status, 400);

  // monitor includes the transcript
  const mon = await teacher.get(`/api/writing/monitor/${assignmentId}`);
  assert.equal(mon.status, 200, mon.text);
  const item = mon.json.participants.find((p) => p.participantId === participantId).items.find((i) => i.itemId === writingItemId);
  assert.ok(item.transcript && item.transcript.text === 'Korrigierter Text.');

  // teacher-triggered KI feedback on the transcript → stored for the pupil
  const fb = await teacher.post('/api/writing/feedback-for', { assignmentId, itemId: writingItemId, participantId });
  assert.equal(fb.status, 200, fb.text);
  assert.equal(fb.json.loop, 1);
  assert.equal(fb.json.feedback.nextStep, "Übe has got / hasn't got mit eigenen Sätzen.");
  assert.equal(fb.json.feedback.errorTags.length, 2);
  assert.equal(fb.json.feedback.errorTags[0].code, 'G');
  assert.equal(fb.json.feedback.criteria.length, 2);

  // pupil can list the loop
  const loops = await teacher.get(`/api/llm/writing-feedback/${writingItemId}`, { token: participantToken });
  assert.equal(loops.status, 200);
  assert.equal(loops.json.loops.length, 1);
  assert.equal(loops.json.loops[0].feedback.errorTags[1].code, 'R');

  // feedback-for without any text → 400
  const join2 = await teacher.post('/api/join', { code: assignmentCode, name: 'EmptyKid' });
  const noText = await teacher.post('/api/writing/feedback-for', { assignmentId, itemId: writingItemId, participantId: join2.json.participant.id });
  assert.equal(noText.status, 400);
  assert.equal(noText.json.error.code, 'text_too_short');
});

test('pupil: writing-feedback still works and carries errorTags/nextStep', async () => {
  const fb = await teacher.post('/api/llm/writing-feedback', { itemId: writingItemId, text: 'Mein Freund Tom has got ein Hund. Er wohnen in Wien.' }, { token: participantToken });
  assert.equal(fb.status, 200, fb.text);
  assert.equal(fb.json.feedback.errorTags.length, 2);
  assert.ok(fb.json.feedback.nextStep);
  assert.ok(fb.json.feedback.requiredWords, 'word box check present');
});
