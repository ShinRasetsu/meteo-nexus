// Unit suite — executes deriveMotion for real (not scanned).
//
// The function lives in the inline module (index.html), which cannot be
// imported (browser globals). This file slices the EXACT shipped function
// out of index.html by brace counting and runs it in a vm sandbox together
// with the sliced fastDistance + bearingTo it depends on — so the fixtures
// exercise the shipped bytes, not a copy (the skill-adapt.test.mjs
// precedent). The function is pure by contract (args + Math only); its body
// must stay free of unbalanced braces inside strings or comments.
//
// Provenance: the "no sensors" case comes from the moving rig (2026-12-10):
// a device stub emitting coords.heading/coords.speed as null left --hud-rot
// at 0 forever and the speed readout pinned at 000.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');

function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found in source`);
  let depth = 0, i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  if (depth !== 0) throw new Error(`${name}: unbalanced braces`);
  return src.slice(start, i + 1);
}

const html = fs.readFileSync(path.join(repo, 'index.html'), 'utf8');
const sandbox = {};
vm.runInNewContext(
  sliceFunction(html, 'fastDistance') + '\n' +
  sliceFunction(html, 'bearingTo') + '\n' +
  sliceFunction(html, 'deriveMotion') + '\nderiveMotion;',
  sandbox);
const deriveMotion = sandbox.deriveMotion;
// The shipped function runs in a vm realm, so returned objects carry the vm
// realm's Object.prototype and node:assert/strict would fail on identical
// values. Normalize through JSON (plain numbers) before structural compare
// (the skill-adapt.test.mjs precedent).
const plain = (o) => JSON.parse(JSON.stringify(o));

// One degree of latitude ≈ 111.19 km under fastDistance (verified by the
// worker mirror tests); 0.001° ≈ 111 m of northward travel.
const NORTH_111M = 0.001;

test('sensor values always win (no origin churn)', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.201, lon: 121.1, now: 2000 },
    { heading: 187, speed: 9.5 }, { lat: 14.2, lon: 121.1 });
  assert.equal(out.heading, 187);
  assert.equal(out.speed, 9.5);
  assert.deepEqual(plain(out.origin), { lat: 14.2, lon: 121.1 });
});

test('missing speed is derived from distance/time (11 m in 1 s ≈ 40 km/h)', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.2 + 0.0001, lon: 121.1, now: 2000 },
    { heading: 200, speed: null }, null);
  assert.ok(Math.abs(out.speed * 3.6 - 40) < 1.5, `got ${out.speed * 3.6} km/h`);
});

test('stationary noise (< 5 m) derives 0 km/h, never fake motion', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.20002, lon: 121.1, now: 2000 },
    { heading: 200, speed: null }, null);
  assert.equal(out.speed, 0);
});

test('derived speed is capped at 250 km/h', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.25, lon: 121.1, now: 2000 },
    { heading: 200, speed: null }, null);
  assert.ok(Math.abs(out.speed * 3.6 - 250) < 1e-6);
});

test('missing heading: origin seeds first, course needs a 100 m baseline', () => {
  const one = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.2001, lon: 121.1, now: 2000 },
    { heading: null, speed: 10 }, null);
  assert.equal(one.heading, null);
  assert.deepEqual(plain(one.origin), { lat: 14.2001, lon: 121.1 });
  // 50 m further north-east-ish: still under 100 m from origin -> no course yet
  const two = deriveMotion(
    { prevLat: 14.2001, prevLon: 121.1, prevTs: 2000, lat: 14.2005, lon: 121.1, now: 3000 },
    { heading: null, speed: 10 }, one.origin);
  assert.equal(two.heading, null);
  // 120 m from origin -> course emitted and origin advances
  const three = deriveMotion(
    { prevLat: 14.2005, prevLon: 121.1, prevTs: 3000, lat: 14.2011, lon: 121.1, now: 4000 },
    { heading: null, speed: 10 }, two.origin);
  assert.ok(three.heading !== null && (three.heading < 1 || three.heading > 359), `due north expected, got ${three.heading}`);
  assert.deepEqual(plain(three.origin), { lat: 14.2011, lon: 121.1 });
});

test('course is a real bearing (due east ≈ 90°)', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.2, lon: 121.1012, now: 2000 },
    { heading: null, speed: 10 }, { lat: 14.2, lon: 121.1 });
  assert.ok(Math.abs(out.heading - 90) < 1, `got ${out.heading}`);
});

test('no previous fix (boot) returns inputs unchanged', () => {
  const out = deriveMotion(
    { prevLat: 0, prevLon: 0, prevTs: 0, lat: 14.2, lon: 121.1, now: 2000 },
    { heading: null, speed: null }, null);
  assert.equal(out.heading, null);
  assert.equal(out.speed, null);
});

test('implausible dt (stale or sub-second burst) returns inputs unchanged', () => {
  for (const now of [1200, 30000]) {
    const out = deriveMotion(
      { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.201, lon: 121.1, now },
      { heading: null, speed: null }, null);
    assert.equal(out.heading, null);
    assert.equal(out.speed, null);
  }
});

test('heading present, speed missing: only speed is derived', () => {
  const out = deriveMotion(
    { prevLat: 14.2, prevLon: 121.1, prevTs: 1000, lat: 14.2 + NORTH_111M, lon: 121.1, now: 2000 },
    { heading: 42, speed: null }, null);
  assert.equal(out.heading, 42);
  assert.ok(out.speed > 0);
});
