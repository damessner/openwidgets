#!/usr/bin/env node
// Seed the three Unit 5 worksheets ("This is our band" / Project 11) into the
// existing class "1G — Englisch (MORE 1)" as a new course at the END of the
// sequence. Idempotent: if the course already exists, its assignments are
// reused and nothing new is created.
//
// Usage:
//   OW_BASE_URL=https://openwidgets.smiletelfs.dpdns.org \
//   OW_ADMIN_EMAIL=... OW_ADMIN_PASSWORD=... \
//   node tools/seed-unit5.mjs [--dry-run]
//
// Env: OW_BASE_URL (default http://127.0.0.1:3000), OW_ADMIN_EMAIL,
//      OW_ADMIN_PASSWORD (required unless --dry-run), OW_CLASS_NAME override,
//      OW_COURSE_TITLE override.
import { buildUnit5Worksheets } from '../shared/unit5-content.js';

const BASE = (process.env.OW_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const EMAIL = process.env.OW_ADMIN_EMAIL || '';
const PASSWORD = process.env.OW_ADMIN_PASSWORD || '';
const CLASS_NAME = process.env.OW_CLASS_NAME || '1G — Englisch (MORE 1)';
const COURSE_TITLE = process.env.OW_COURSE_TITLE || 'Unit 5 — This is our band (Project 11)';
const DRY_RUN = process.argv.includes('--dry-run');
const UPDATE = process.argv.includes('--update');

if (!DRY_RUN && (!EMAIL || !PASSWORD)) {
  console.error('Set OW_ADMIN_EMAIL and OW_ADMIN_PASSWORD (or use --dry-run to only validate content).');
  process.exit(1);
}

let cookie = '';

async function api(method, path, body) {
  const headers = { Accept: 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

async function main() {
  const { worksheets } = buildUnit5Worksheets();
  console.log(`Content OK: ${worksheets.length} worksheets — ${worksheets.map((w) => `${w.title} (${w.items.length} items, ${w.pages.length} pages)`).join(' | ')}`);

  if (DRY_RUN) {
    console.log('Dry run — no server calls. Content validated.');
    return;
  }

  await api('POST', '/api/auth/login', { email: EMAIL, password: PASSWORD });
  console.log('Logged in as admin.');

  const classesData = await api('GET', '/api/classes');
  const cls = (classesData.classes || []).find((c) => c.name === CLASS_NAME);
  if (!cls) throw new Error(`class "${CLASS_NAME}" not found (have: ${(classesData.classes || []).map((c) => c.name).join(', ')})`);
  const classId = cls.id;
  console.log(`Class "${CLASS_NAME}" -> ${classId} (code ${cls.code}, ${cls.itemCount} items)`);

  const detail = await api('GET', `/api/classes/${classId}`);
  const existingItems = (detail.class.items || []).map((item) => ({
    assignmentId: item.assignmentId,
    courseId: item.courseId || null,
    bonus: item.bonus ? true : undefined,
  }));
  let course = (detail.class.courses || []).find((c) => c.title === COURSE_TITLE);
  if (course) {
    console.log(`Course "${COURSE_TITLE}" already exists -> ${course.id} (reusing, no new assignments)`);
  } else {
    const courseRes = await api('POST', `/api/classes/${classId}/courses`, {
      title: COURSE_TITLE,
      description: 'MORE 1 Unit 5 — drei selbstgesteuerte Arbeitsblätter (Kapitel 1–3 der Geschichte "Project 11"): erst Flashcards, dann Wörter anwenden & richtig schreiben, am Ende ein zufälliger Vokabel-Check pro Schüler:in.',
    });
    course = courseRes.class.courses.find((c) => c.title === COURSE_TITLE);
    if (!course) throw new Error('course id not returned');
    console.log(`Course created -> ${course.id}`);
  }
  const courseId = course.id;

  const newEntries = [];
  for (const definition of worksheets) {
    // already assigned in the class?
    const already = (detail.class.items || []).find((item) => item.title === definition.title);
    if (already && UPDATE) {
      // update the existing activity definition in place (same assignment/code)
      const assignment = (await api('GET', `/api/assignments/${already.assignmentId}`)).assignment;
      const activity = (await api('GET', `/api/activities/${assignment.activityId}`)).activity;
      await api('PUT', `/api/activities/${activity.id}`, {
        title: definition.title,
        description: definition.description || '',
        template: definition.template,
        locale: definition.locale || 'de',
        definition,
        revision: activity.revision,
      });
      console.log(`  ~ ${definition.title} updated in place (code ${already.code || assignment.code}, ${definition.items.length} items, ${definition.pages.length} pages)`);
      continue;
    }
    if (already) {
      console.log(`  = ${definition.title} already in class (${already.code || already.assignmentId}) — skipped (use --update to refresh)`);
      continue;
    }
    const act = await api('POST', '/api/activities', {
      title: definition.title,
      template: definition.template,
      locale: definition.locale || 'de',
    });
    const activity = act.activity;
    await api('PUT', `/api/activities/${activity.id}`, {
      title: definition.title,
      description: definition.description || '',
      template: definition.template,
      locale: definition.locale || 'de',
      definition,
      revision: activity.revision,
    });
    const pub = await api('POST', `/api/activities/${activity.id}/publish`, { title: definition.title });
    newEntries.push({ assignmentId: pub.assignment.id, courseId, bonus: undefined });
    console.log(`  + ${definition.title} -> assignment code ${pub.assignment.code} (${BASE}/a/${pub.assignment.code})`);
  }

  if (newEntries.length > 0) {
    await api('PUT', `/api/classes/${classId}/items`, { items: [...existingItems, ...newEntries] });
    console.log(`Appended ${newEntries.length} item(s) to the class sequence (total ${existingItems.length + newEntries.length}).`);
  } else {
    console.log('Nothing new to append.');
  }
}

main().catch((error) => {
  console.error('SEED FAILED:', error.message);
  process.exit(1);
});
