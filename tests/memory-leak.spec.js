// memory-leak.spec.js — E5 fixture closing the §8 "no leak detector / no
// long-task detector" blind spot. Repeatedly exercises the real stateful
// surfaces (focus, tactical mode, modal focus management) on the 390x844 rig,
// then asserts:
//   1. no long task > 100 ms during the cycles (PerformanceObserver)
//   2. post-GC JS heap growth below a bounded threshold (CDP Runtime.getHeapUsage)
//   3. DOM node count bounded (no orphaned modal/marker trees)
//
// This is a SMOKE gate, not a proof of zero leaks — thresholds are deliberately
// generous (historical 1.14.3 toggle probe: +0.8 MB over 11 cycles).

/* eslint-disable no-undef */
import { test, expect } from '@playwright/test';

const CYCLES = 10;
const MAX_HEAP_GROWTH_BYTES = 3 * 1024 * 1024;
const MAX_DOM_GROWTH = 80;
const MAX_LONG_TASKS = 0;

async function boot(page) {
  await page.addInitScript(() => {
    window.__longtasks = [];
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__longtasks.push(Math.round(e.duration));
      }).observe({ entryTypes: ['longtask'] });
    } catch { /*observer unsupported -> long-task check reports 0*/ }
  });
  await page.goto('/');
  await page.waitForTimeout(2500);
  if (page.url().startsWith('chrome-error')) await page.goto('/', { timeout: 20000 });
  await page.waitForTimeout(4000);
}

async function heap(session) {
  await session.send('HeapProfiler.collectGarbage');
  const r = await session.send('Runtime.getHeapUsage');
  return r.usedSize;
}

test('memory/long-task: repeated state toggles stay bounded', async ({ page }) => {
  test.setTimeout(60_000); // 10 cycles × 6 real interactions + boot
  await boot(page);
  const session = await page.context().newCDPSession(page);
  const before = await heap(session);
  const domBefore = await page.evaluate(() => document.querySelectorAll('*').length);
  await page.evaluate(() => { window.__longtasks.length = 0; }); // boot excluded

  for (let i = 0; i < CYCLES; i++) {
    // Mode button lives on the map — it is NOT visible during telemetry focus.
    await page.locator('#tactical-btn').click();
    await page.locator('#tactical-btn').click();
    await page.locator('button[aria-label="Focus Telemetry"]').click();
    await expect(page.locator('#sec-telemetry')).toHaveClass(/section-fullscreen/);
    await page.locator('button[aria-label="Focus Telemetry"]').click();
    await expect(page.locator('#sec-telemetry')).not.toHaveClass(/section-fullscreen/);
    await page.locator('button[aria-label="Fuel Settings"]').click();
    await expect(page.locator('#fuel-settings-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#fuel-settings-modal')).toBeHidden();
  }

  const after = await heap(session);
  const domAfter = await page.evaluate(() => document.querySelectorAll('*').length);
  const longTasks = await page.evaluate(() => [...window.__longtasks]);
  const growth = after - before;
  console.log(`memory fixture: ${CYCLES} cycles, heap ${before} -> ${after} (${growth} bytes), DOM ${domBefore} -> ${domAfter}, longtasks ${JSON.stringify(longTasks)}`);

  expect(longTasks.filter(ms => ms > 100), 'no long task > 100 ms during toggles').toHaveLength(MAX_LONG_TASKS);
  expect(growth, 'post-GC heap growth bounded').toBeLessThan(MAX_HEAP_GROWTH_BYTES);
  expect(domAfter - domBefore, 'DOM node count bounded').toBeLessThan(MAX_DOM_GROWTH);
});
