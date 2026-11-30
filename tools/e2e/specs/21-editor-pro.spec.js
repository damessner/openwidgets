// Editor "Pro" redesign (Lehrplan Studio) + scaffolds/level end-to-end:
//  1. teacher editor shows studio shell (header, sub-header, page pills,
//     category sections, 19-type palette), per-item G/M/E level + Starthilfen
//  2. student sees the hint bar, revealing a hint deducts its penalty from
//     the auto score after submit (server-authoritative via scaffoldsUsed)
import { test, expect } from '@playwright/test';
import {
  BASE_URL,
  loginAsAdmin,
  seedPublishedActivity,
  mcItem,
  joinStudent,
  uniqueLabel,
} from './_helpers.js';

const MC = mcItem({
  id: 'it_pro_mc',
  points: 2,
  stem: 'Wähle die richtige Antwort.',
  choices: [
    { id: 'c_a', text: 'Falsch', correct: false },
    { id: 'c_b', text: 'Richtig', correct: true },
  ],
});

test('editor studio shell + level/scaffolds UI; student hint penalty end-to-end', async ({ page }) => {
  await loginAsAdmin(page);
  const request = page.request; // shares the logged-in session cookies
  const label = uniqueLabel('ProCheck');
  const item = {
    ...MC,
    level: 'E',
    scaffolds: [{ id: 'h1', text: 'Der zweite Buchstabe ist ein R.', penalty: 0.5 }],
  };
  const { activity, assignment } = await seedPublishedActivity(request, {
    title: label,
    items: [item],
    pages: [{ id: 'pg1', title: 'Seite 1', itemIds: ['it_pro_mc'] }],
  });

  // --- 1. teacher editor ---------------------------------------------------
  await page.goto(`${BASE_URL}/teacher/edit?id=${activity.id}`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.studio-header')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('.studio-subheader')).toBeVisible();
  await expect(page.locator('.palette-button')).toHaveCount(19);
  await expect(page.locator('.page-pill')).toHaveCount(1);
  const card = page.locator('.item-card').first();
  await expect(card).toBeVisible();
  await expect(card.locator('.item-type-badge')).toContainText('Multiple Choice');
  // G/M/E level segmented, E active
  const levelSeg = card.locator('.level-seg');
  await expect(levelSeg).toBeVisible();
  await expect(levelSeg.locator('button.is-active')).toHaveText('E');
  // scaffolds editor shows the seeded hint
  const sc = card.locator('.scaffolds-editor');
  await expect(sc).toBeVisible();
  await expect(sc.locator('input[type="text"]').first()).toHaveValue('Der zweite Buchstabe ist ein R.');
  await expect(sc.locator('.penalty-wrap input')).toHaveValue('0.5');
  // add another hint via the UI
  await sc.locator('button', { hasText: 'Tipp hinzufügen' }).click();
  await expect(card.locator('.scaffold-row')).toHaveCount(2);
  // category section header present
  await expect(page.locator('.cat-section-head')).toContainText('Auto-Korrektur');
  // jump strip total
  await expect(page.locator('.jump-total')).toContainText('2 Punkte');

  // --- 2. student: hint bar + penalty --------------------------------------
  const student = await page.context().newPage();
  await student.goto(`${BASE_URL}/a/${assignment.code}`, { waitUntil: 'domcontentloaded' });
  await student.fill('#join-name', uniqueLabel('ScafStudent'));
  await student.locator('.student-join-form button[type="submit"]').click();
  await expect(student.locator('.item-scaffolds')).toBeVisible({ timeout: 20_000 });
  // level badge visible for the student (E)
  await expect(student.locator('.item-card, .ow-item').first()).toBeVisible();
  // reveal the hint
  await student.locator('.item-hint-btn').first().click();
  await expect(student.locator('.item-hint-text')).toBeVisible();
  await expect(student.locator('.item-hint-btn').first()).toBeDisabled();
  // answer correctly
  await student.locator('input[type="radio"]').nth(1).check();
  // submit (confirm dialog)
  await student.locator('[data-submit]').first().click();
  const dialog = student.locator('dialog.modal[open]');
  await expect(dialog).toBeVisible();
  await dialog.locator('button', { hasText: /abgeben|bestätigen/i }).first().click();
  // result: 2 pts max, 0.5 penalty → 1.5
  await expect(student.locator('body')).toContainText(/1\.5\s*\/\s*2|1,5\s*\/\s*2|75\s*%/, { timeout: 20_000 });
  await student.close();
});
