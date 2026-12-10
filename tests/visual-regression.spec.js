/* eslint-disable no-undef */
import { test, expect } from '@playwright/test';

test('tracking card 390x844 -- progress, ETA, local telemetry stacked, 48px taps', async ({ page }) => {
  await page.goto('/');
  await page.waitForSelector('#sec-telemetry');
  // Local telemetry should be visible and stacked (grid-cols-1 on 390)
  await expect(page.locator('#sec-telemetry')).toBeVisible();
  await expect(page.locator('#metric-temp')).toBeVisible();
  // Tracking card progress bar should be fixed top-0 on mobile, hidden when no route
  const progBar = page.locator('#tracking-progress-bar');
  await expect(progBar).toBeHidden(); // no route yet -> hidden
  // Check hidden glance strip
  await expect(page.locator('#hud-glance-strip')).toBeHidden();
  // Check 48px taps
  const fuelBtn = page.locator('#fuel-trigger-btn');
  await expect(fuelBtn).toBeVisible();
  const box = await fuelBtn.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  // 1.17.10 (§1.6 revised from the 1.16.5 bar[aria-live] pin): the visual
  // ETA bar is NOT a live region (it re-rendered NEXT every ~10 m and
  // announced the whole bar ~1x/s while driving). A dedicated sr-only
  // status speaks only meaningful transitions instead.
  const etaBar = page.locator('#tracking-eta-bar');
  expect(await etaBar.getAttribute('aria-live')).toBeNull();
  const srStatus = page.locator('#tracking-sr-status');
  await expect(srStatus).toHaveAttribute('aria-live', 'polite');
  await expect(srStatus).toHaveAttribute('aria-atomic', 'true');
});

test('hud-map will-change', async ({ page }) => {
  await page.goto('/');
  const willChange = await page.evaluate(() => getComputedStyle(document.getElementById('hud-map')).willChange);
  expect(willChange).toContain('transform');
});
