'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nearFree, overlaps } = require('../lib/layout');

const card = (x, y, w = 260, h = 150) => ({ id: `${x},${y}`, type: 'text', x, y, width: w, height: h });

test('nearFree: an empty spot is used as is, centred on the point', () => {
  assert.deepEqual(nearFree([], 500, 400, 200, 100, { x: 0, y: 0, width: 1200, height: 800 }), { x: 400, y: 350 });
});

test('nearFree: next to the cards under the point, never off screen', () => {
  const bounds = { x: 0, y: 0, width: 1400, height: 900 };
  // a dense block of cards around the paste point
  const nodes = [];
  for (let x = 300; x < 900; x += 270) for (let y = 200; y < 600; y += 160) nodes.push(card(x, y));
  const p = nearFree(nodes, 600, 400, 300, 200, bounds);
  const box = { x: p.x, y: p.y, width: 300, height: 200 };
  assert.ok(!nodes.some((n) => overlaps(box, n, 0)), 'covers no card');
  assert.ok(p.x >= 0 && p.y >= 0 && p.x + 300 <= 1400 && p.y + 200 <= 900, 'stays inside the view');
  // and close by: well under the old 1600 px diagonal walk
  assert.ok(Math.hypot(p.x + 150 - 600, p.y + 100 - 400) < 600);
});

test('nearFree: a full view puts it right at the point, on top', () => {
  const bounds = { x: 0, y: 0, width: 800, height: 600 };
  const nodes = [card(-100, -100, 1000, 800)];
  assert.deepEqual(nearFree(nodes, 400, 300, 200, 100, bounds), { x: 300, y: 250 });
});
