// Spec 20 — Live Worksheet sessions (/l/:code) + sequential pages.
// A: teacher control room drives a live round: QR, start, student locked to
//    the current page, live green/red bars, next page, audio broadcast, end.
// B: paged assignment flow via API: page lock, page submit pass rule, redo.
import { test, expect } from '@playwright/test';
import {
  BASE_URL,
  joinStudent,
  loginAsAdmin,
  mcItem,
  seedPublishedActivity,
  uniqueLabel,
} from './_helpers.js';

function textItem({ id, text }) {
  return { id, type: 'text', points: 0, stem: '', help: '', media: { type: 'none' }, feedback: { correct: '', incorrect: '' }, config: { text, caseSensitive: false, trim: true, collapseSpaces: true, ignorePunctuation: true } };
}

async function seedPaged(request, title) {
  const { createActivity, publishActivity } = await import('./_helpers.js');
  const activity = await createActivity(request, {
    title,
    settings: { pagesMode: 'sequential', pageMinPercent: 50, nameRejoin: true },
    items: [
      textItem({ id: 'intro1', text: '**Seite 1** Lies und beantworte.' }),
      mcItem({ id: 'q1', points: 1, stem: 'Wie viel ist 1+1?' }),
      textItem({ id: 'intro2', text: '**Seite 2** Weiter geht es.' }),
      mcItem({ id: 'q2', points: 1, stem: 'Wie viel ist 2+2?' }),
    ],
  });
  // attach pages through the definition
  const def = activity.definition;
  def.pages = [
    { id: 'pg1', title: 'Seite 1', itemIds: ['intro1', 'q1'] },
    { id: 'pg2', title: 'Seite 2', itemIds: ['intro2', 'q2'] },
  ];
  const updated = await request.put(`/api/activities/${activity.id}`, {
    data: { title, description: '', template: 'worksheet', locale: 'de', definition: def, revision: activity.revision },
  });
  if (!updated.ok()) throw new Error('pages update failed: ' + (await updated.text()).slice(0, 300));
  const assignment = await publishActivity(request, activity.id, title);
  return { activity, assignment };
}

test.describe('Live Worksheet', () => {
  test('A: teacher-paced live round with QR, step lock, live bars, audio, end', async ({ page, context }) => {
    test.setTimeout(180_000);
    await loginAsAdmin(page);
    const { assignment } = await seedPaged(page.request, uniqueLabel('E2E LiveWS'));

    // Create a live session via the same endpoint the button uses.
    const created = await page.request.post(`/api/assignments/${assignment.id}/live`, { data: {} });
    expect(created.ok()).toBeTruthy();
    const { session } = await created.json();
    expect(session.status).toBe('lobby');
    expect(session.stepCount).toBe(2);

    // Teacher control room
    await page.goto(`/teacher/live?code=${session.code}`);
    await expect(page.locator('.qr-wrap.qr-lg svg')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.join-url')).toContainText(`/l/${session.code}`);

    // Student joins by name on /l/<code>
    const studentPage = await context.newPage();
    await studentPage.goto(`/l/${session.code}`);
    await studentPage.fill('#live-name', 'E2E Elias');
    await studentPage.click('button[type="submit"]');
    await expect(studentPage.locator('text=Gleich geht es los')).toBeVisible({ timeout: 20_000 });

    // Teacher starts → student gets page 1 (intro + q1)
    await page.click('button:has-text("Start")');
    await expect(studentPage.locator('.student-item')).toHaveCount(2, { timeout: 20_000 });
    await expect(studentPage.locator('.live-step-head .badge-primary')).toContainText('Aufgabe 1 von 2');

    // Student answers q1 correctly (first choice "Blau" is correct in mcItem)
    const choice = studentPage.locator('.student-item', { hasText: '1+1' }).locator('button, [role="radio"], .item-choice').first();
    await choice.click();
    await expect(studentPage.locator('#save-status')).toContainText('Gespeichert', { timeout: 20_000 });

    // Teacher sees the green bar / correct count update via SSE
    await expect(page.locator('.live-stat').first()).toContainText('1 richtig', { timeout: 20_000 });
    await expect(page.locator('.live-stat-correct').first()).not.toHaveCSS('width', '0px');

    // Audio broadcast button exists and is clickable
    await page.click('button:has-text("Audio abspielen")');

    // Next task → student locked to page 2
    await page.click('button:has-text("Nächste Aufgabe")');
    await expect(studentPage.locator('.live-step-head .badge-primary')).toContainText('Aufgabe 2 von 2', { timeout: 20_000 });
    await expect(studentPage.locator('.student-item')).toHaveCount(2);
    await expect(studentPage.locator('text=2+2')).toBeVisible();

    // End → student sees the done screen
    await page.click('button:has-text("Beenden")');
    await expect(studentPage.locator('text=Live-Runde beendet')).toBeVisible({ timeout: 20_000 });
    await studentPage.close();
  });

  test('B: paged assignment — page lock, submit pass rule, name rejoin, redo', async ({ page }) => {
    test.setTimeout(90_000);
    await loginAsAdmin(page);
    const { assignment } = await seedPaged(page.request, uniqueLabel('E2E Pages'));

    // Join → pages in payload
    const joined = await joinStudent(assignment.code, 'E2E Pages User');
    expect(joined.activity.pages).toHaveLength(2);
    expect(joined.resumed).toBe(false);

    // Rejoin by same name → same participant, resumed
    const rejoined = await joinStudent(assignment.code, 'E2E Pages User');
    expect(rejoined.resumed).toBe(true);
    expect(rejoined.participant.id).toBe(joined.participant.id);
    const token = rejoined.participantToken;

    // Locked page 2 rejects a response
    const locked = await fetch(`${BASE_URL}/api/participant/responses/q2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: JSON.stringify({ response: { selected: ['c1'] } }),
    });
    expect(locked.status).toBe(409);
    expect((await locked.json()).error.code).toBe('page_locked');

    // Submit page 1 with no answers → not passed (0 answered, 0% < 50)
    const fail = await fetch(`${BASE_URL}/api/participant/pages/pg1/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: '{}',
    });
    expect(fail.ok).toBeTruthy();
    const failJson = await fail.json();
    expect(failJson.passed).toBe(false);
    expect(failJson.percent).toBe(0);

    // Redo wipes everything
    const redo = await fetch(`${BASE_URL}/api/participant/redo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: '{}',
    });
    expect(redo.ok).toBeTruthy();
    const redoJson = await redo.json();
    expect(redoJson.responses).toHaveLength(0);
    expect(redoJson.pageResults).toHaveLength(0);

    // Answer q1 correctly → submit pg1 → passed (all answered), pg2 unlocked
    await fetch(`${BASE_URL}/api/participant/responses/q1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: JSON.stringify({ response: { selected: ['c1'] } }),
    });
    const pass = await fetch(`${BASE_URL}/api/participant/pages/pg1/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: '{}',
    });
    const passJson = await pass.json();
    expect(passJson.passed).toBe(true);
    expect(passJson.nextPageId).toBe('pg2');
    const save2 = await fetch(`${BASE_URL}/api/participant/responses/q2`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Participant-Token': token },
      body: JSON.stringify({ response: { selected: ['c1'] } }),
    });
    expect(save2.status).toBe(200);
  });
});
