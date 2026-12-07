// pixel-baseline.spec.js — E5 PIXEL fixture: real rendered-output comparison.
//
// Every other scanner proves STRUCTURE (DOM, classes, transform contracts).
// This fixture proves what the rig actually PAINTS: 8 golden screenshots at
// 390x844 with dynamic regions masked and animations disabled. It catches
// gross layout/paint regressions that static scanners cannot see.
//
// HONEST LIMIT: baselines are from the headless rig, not a phone. Device
// sightings still matter for GPU compositing, real fonts and night mode.
// Golden images live in tests/__screenshots__/ and are rig-specific; regenerate
// deliberately with `npx playwright test tests/pixel-baseline.spec.js --update-snapshots`.

/* eslint-disable no-undef */
import { test, expect } from '@playwright/test';

const DYNAMIC = [
  '#local-time-text', '#status-text', '#status-icon', '#weather-desc', '#code-agreement-badge',
  '#location-badge', '#metric-temp', '#metric-feels', '#metric-agree', '#metric-wind-speed',
  '#metric-hum', '#metric-wind-dir', '#metric-pressure', '#metric-visibility', '#metric-aq',
  '#metric-uv-val', '#metric-uv-band', '#metric-uv-time', '#route-status',
  '#tracking-eta-next', '#tracking-eta-dist', '#tracking-progress-fill',
  '#live-speed', '#live-heading-deg', '#live-heading-txt', '#mainChart',
  '#focus-verdict-basis', '#focus-model-table', '#focus-outlook', '#focus-envelope',
  '.leaflet-tile-pane', '.tape-strip', '.aero-chip',
];

const OPTS = (page) => ({
  mask: DYNAMIC.map(s => page.locator(s)),
  animations: 'disabled',
  caret: 'hide',
  threshold: 0.25,
  maxDiffPixelRatio: 0.02,
});

async function boot(page) {
  await page.goto('/');
  await page.waitForTimeout(2500);
  if (page.url().startsWith('chrome-error')) await page.goto('/', { timeout: 20000 });
  await page.waitForTimeout(4000);
}

async function state(page, name) {
  await expect(page).toHaveScreenshot(`pixel-${name}.png`, OPTS(page));
}

// META-CONTROL: golden images already exist from the boot state. Inject a
// glaring paint change and prove the comparator FAILS — otherwise a green
// pixel gate would be theatre (the 1.3.8 lesson applied to pixels).
test('meta: pixel comparator detects an injected visual regression', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const el = document.getElementById('main-status-card');
    if (el) el.style.background = 'rgb(255, 0, 255)';
  });
  let rejected = false;
  try {
    await expect(page).toHaveScreenshot('pixel-boot.png', OPTS(page));
  } catch { rejected = true; }
  expect(rejected, 'pixel comparator must FAIL on a deliberate visual change').toBe(true);
});

test('pixel: boot surface', async ({ page }) => {
  await boot(page);
  await state(page, 'boot');
});

test('pixel: telemetry focus', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Focus Telemetry"]').click();
  await expect(page.locator('#sec-telemetry')).toHaveClass(/section-fullscreen/);
  await state(page, 'telemetry-focus');
});

test('pixel: pit stop modal', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Fuel Settings"]').click();
  await expect(page.locator('#fuel-settings-modal')).toBeVisible();
  await state(page, 'fuel-modal');
});

test('pixel: purge modal', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Purge System Storage"]').click();
  await expect(page.locator('#custom-modal')).toBeVisible();
  await state(page, 'purge-modal');
});

test('pixel: compass calibration modal', async ({ page }) => {
  await boot(page);
  await page.locator('#magcal-btn').click();
  await expect(page.locator('#magcal-modal')).toBeVisible();
  await state(page, 'magcal-modal');
});

test('pixel: Aero fullscreen', async ({ page }) => {
  await boot(page);
  await page.locator('#radar-expand-btn').click();
  await expect(page.locator('#aero-vector-card')).toHaveClass(/aero-fullscreen/);
  await state(page, 'aero-fullscreen');
});

test('pixel: Drive Mode and Map Mode', async ({ page }) => {
  await boot(page);
  await page.locator('#tactical-btn').click();
  await state(page, 'drive-mode');
  await page.locator('#tactical-btn').click();
  await state(page, 'map-mode');
});
