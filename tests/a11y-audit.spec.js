// a11y-audit.spec.js — E5 fixture: axe-core accessibility scans on the 390x844 rig.
//
// GUARANTEE: axe-core (the engine behind Lighthouse a11y, run with its FULL
// ruleset) analyzes the REAL touched surfaces, not just the boot page:
//   boot → telemetry focus → fuel settings modal → purge modal → compass
//   calibration modal → Aero fullscreen → Drive Mode → Map Mode.
// This fixture has two jobs:
//   1. FAIL on any violation NOT in the KNOWN_VIOLATION_IDS pin — new a11y
//      regressions are loud, never silent.
//   2. Track the pinned set (documented 1.14.0 Lighthouse fail-set). The pin
//      is EMPTY since 1.15.0 — zero tolerance. Adding an id needs a §1.6
//      charter-cited rationale in HISTORY.
//
// This is the primary a11y instrument on this box: both Lighthouse paths
// are unavailable (danielsogl runner: Windows \\?\ EPERM, 3 reproductions;
// chrome-devtools wrapper: audits chrome-error://, 2026-10-04 session) —
// recorded in HISTORY 1.14.3.

/* eslint-disable no-undef */
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const KNOWN_VIOLATION_IDS = new Set([]);

async function boot(page) {
  await page.goto('/');
  await page.waitForTimeout(2500); // SW install -> claim -> controllerchange self-reload window
  // RIG ARTIFACT (2026-10-08, headless-shell only): first-install
  // controllerchange reload lands on chrome-error://. One re-navigation is
  // the documented workaround; headed/device surfaces are unaffected.
  if (page.url().startsWith('chrome-error')) {
    const retry = await page.goto('/', { timeout: 20000 });
    console.log('post-artifact re-navigation status:', retry && retry.status());
  }
  await page.waitForTimeout(4000); // boot: markers, glance strip, SWR settle
}

async function scanState(page, label) {
  const results = await new AxeBuilder({ page }).analyze();
  const diag = await page.evaluate(() => ({
    url: location.href,
    title: document.title,
    lang: document.documentElement.getAttribute('lang'),
    h1: !!document.querySelector('h1'),
    main: !!document.querySelector('main'),
    dialog: !!document.querySelector('[role="dialog"]:not(.hidden)'),
  }));
  const pinned = [];
  const unknown = [];
  for (const v of results.violations) {
    const tag = `${v.id}(${v.impact}, ${v.nodes.length} nodes)`;
    if (KNOWN_VIOLATION_IDS.has(v.id)) pinned.push(tag);
    else unknown.push(tag);
  }
  console.log(`axe [${label}] diagnostics:`, JSON.stringify(diag));
  console.log(`axe [${label}] pinned:`, pinned.join(' | ') || 'none');
  console.log(`axe [${label}] unknown:`, unknown.join(' | ') || 'none');
  // Node-level detail for review — targets + contrast data.
  for (const v of results.violations) {
    const detail = v.nodes.map((n) => ({
      t: Array.isArray(n.target) ? n.target.join(' ') : n.target,
      ratio: n.any && n.any[0] && n.any[0].data ? Math.round(n.any[0].data.contrastRatio * 100) / 100 : null,
      fg: n.any && n.any[0] && n.any[0].data ? n.any[0].data.fgColor : null,
    }));
    console.log(`axe [${label}] violation [${v.id}]:`, JSON.stringify(detail).slice(0, 600));
  }
  expect(unknown, `NEW a11y violations in ${label} must be fixed before ship: ${unknown.join(', ')}`).toEqual([]);
}

test('axe: boot surface (390x844)', async ({ page }) => {
  await boot(page);
  await scanState(page, 'boot');
});

test('axe: telemetry focus diagnostics', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Focus Telemetry"]').click();
  // The model table can be EMPTY when no route intel has landed — Playwright
  // treats zero-height elements as hidden. Assert the state class instead.
  await expect(page.locator('#sec-telemetry')).toHaveClass(/section-fullscreen/);
  await scanState(page, 'telemetry focus');
});

test('axe: pit stop settings modal', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Fuel Settings"]').click();
  await expect(page.locator('#fuel-settings-modal')).toBeVisible();
  await scanState(page, 'fuel settings modal');
});

test('axe: purge confirmation modal', async ({ page }) => {
  await boot(page);
  await page.locator('button[aria-label="Purge System Storage"]').click();
  await expect(page.locator('#custom-modal')).toBeVisible();
  await scanState(page, 'purge modal');
});

test('axe: compass calibration modal', async ({ page }) => {
  await boot(page);
  await page.locator('#magcal-btn').click();
  await expect(page.locator('#magcal-modal')).toBeVisible();
  await scanState(page, 'magcal modal');
});

test('axe: Aero HUD fullscreen', async ({ page }) => {
  await boot(page);
  await page.locator('#radar-expand-btn').click();
  await expect(page.locator('#aero-vector-card')).toHaveClass(/aero-fullscreen/);
  await scanState(page, 'aero fullscreen');
});

test('axe: Drive Mode and Map Mode', async ({ page }) => {
  await boot(page);
  await page.locator('#tactical-btn').click();
  await expect(page.locator('#hud-map')).toBeVisible();
  await scanState(page, 'tactical mode 1');
  await page.locator('#tactical-btn').click();
  await scanState(page, 'tactical mode 0');
});
