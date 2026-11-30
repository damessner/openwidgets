// Spec 22 — Live "check" grades the current page for everyone: with instant
// feedback OFF, clicking "Aktuelle Seite auswerten" in the control room must
// show each pupil their own correct/wrong mark on their device (SSE push).
import { test, expect } from '@playwright/test';
import { loginAsAdmin, mcItem, seedPublishedActivity, uniqueLabel } from './_helpers.js';

test('live check shows per-item result on the student page even with feedback off', async ({ page, context }) => {
  test.setTimeout(120_000);
  await loginAsAdmin(page);
  const { assignment } = await seedPublishedActivity(page.request, {
    title: uniqueLabel('E2E LiveCheck'),
    items: [mcItem({ id: 'q1', points: 1, stem: 'Wie viel ist 1+1?' })],
  });

  const created = await page.request.post(`/api/assignments/${assignment.id}/live`, { data: {} });
  expect(created.ok()).toBeTruthy();
  const { session } = await created.json();
  await page.goto(`/teacher/live?code=${session.code}`);

  const studentPage = await context.newPage();
  await studentPage.goto(`/l/${session.code}`);
  await studentPage.fill('#live-name', 'Check Elias');
  await studentPage.click('button[type="submit"]');
  await expect(studentPage.locator('text=Gleich geht es los')).toBeVisible({ timeout: 20_000 });

  // instant feedback OFF → autosave must not reveal the result
  await page.uncheck('#live-feedback');
  await page.waitForTimeout(800);

  await page.click('button:has-text("Start")');
  await expect(studentPage.locator('.student-item')).toHaveCount(1, { timeout: 20_000 });

  // answer q1 correctly (first choice "Blau" is correct in mcItem)
  await studentPage.locator('.student-item .item-choice, .student-item button, .student-item [role="radio"], .student-item input').first().click();
  await expect(studentPage.locator('#save-status')).toContainText('Gespeichert', { timeout: 20_000 });
  await studentPage.waitForTimeout(800);
  await expect(studentPage.locator('.item-result:visible')).toHaveCount(0);

  // teacher checks the current page → student sees their own mark
  await page.click('button:has-text("Aktuelle Seite auswerten")');
  await expect(studentPage.locator('.item-result:visible')).toHaveCount(1, { timeout: 10_000 });
  await expect(studentPage.locator('.ow-item').first()).toHaveAttribute('data-result', 'correct');
  await expect(studentPage.locator('.item-result').first()).toContainText('Richtig');
  // teacher side: class table with the check result
  await expect(page.locator('table.table')).toHaveCount(1);

  await studentPage.close();
});
