'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { renderSnapshot, buildSvg } = require('../lib/snapshot');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sampleDoc() {
  const long = Array.from({ length: 30 }, (_, i) => `Line ${i + 1}: this card has far more text than its height allows.`).join('\n');
  return {
    nodes: [
      { id: 'g1', type: 'group', label: 'Sprint <1> & "co"', color: '5', x: 0, y: 0, width: 700, height: 420 },
      { id: 'c1', type: 'text', text: '# Plan\n- [ ] write `code`\n- [x] done item\n- plain bullet', x: 30, y: 40, width: 260, height: 160, color: '4' },
      {
        id: 'bug1',
        type: 'text',
        text: 'Crash on save\nSteps: open, **save**, boom.',
        x: 330,
        y: 40,
        width: 300,
        height: 140,
        vice: { kind: 'bug', status: 'open', severity: 'high' },
      },
      {
        id: 'tbl',
        type: 'text',
        text: '## Table\n| Name | Value | Note |\n|---|---:|---|\n| alpha | 1 | first row |\n| beta | 22 | second |',
        x: 30,
        y: 230,
        width: 320,
        height: 160,
      },
      { id: 'long', type: 'text', text: '# Long\n' + long, x: 800, y: 0, width: 260, height: 300 },
      { id: 'o1', type: 'text', text: 'Overlap A', x: 800, y: 400, width: 200, height: 100 },
      { id: 'o2', type: 'text', text: 'Overlap B', x: 900, y: 450, width: 200, height: 100 },
      { id: 'arch', type: 'text', text: 'archived card', x: 2000, y: 2000, width: 200, height: 100, vice: { archived: true } },
    ],
    edges: [
      { id: 'e1', fromNode: 'c1', toNode: 'bug1', label: 'blocks <this>' },
      { id: 'e2', fromNode: 'bug1', toNode: 'long', toEnd: 'none', fromEnd: 'arrow', color: '1' },
      { id: 'e3', fromNode: 'arch', toNode: 'c1' },
    ],
  };
}

test('buildSvg: valid-looking SVG with escaped text, archived cards skipped', () => {
  const r = buildSvg(sampleDoc(), {});
  assert.match(r.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(r.svg, /<\/svg>$/);
  assert.match(r.svg, /<clipPath id="c0">/);
  assert.ok(r.svg.includes('Sprint &lt;1&gt; &amp; &quot;co&quot;'), 'group label escaped');
  assert.ok(r.svg.includes('blocks &lt;this&gt;'), 'edge label escaped');
  assert.ok(!r.svg.includes('archived card'), 'archived card not drawn');
  assert.ok(!/<[^>]*<|&(?!(amp|lt|gt|quot|apos);)/.test(r.svg.replace(/data:[^"]*/g, '')), 'no raw < or & inside markup');
  // balanced tags
  const open = (r.svg.match(/<(g|text|svg|defs|clipPath)\b[^>]*>/g) || []).filter((t) => !t.endsWith('/>')).length;
  const close = (r.svg.match(/<\/(g|text|svg|defs|clipPath)>/g) || []).length;
  assert.equal(open, close);
  assert.ok(r.width > 0 && r.height > 0 && r.scale > 0 && r.scale <= 1.5);
  // table grid: the header text and the cells are present
  for (const s of ['Name', 'Value', 'alpha', '22', 'second']) assert.ok(r.svg.includes(`>${s}</text>`), s);
});

test('buildSvg: warnings for overflow, overlap and a card crossing a group border', () => {
  const doc = sampleDoc();
  doc.nodes.push({ id: 'cross', type: 'text', text: 'Half in', x: 600, y: 300, width: 200, height: 80 });
  const { warnings, svg } = buildSvg(doc, {});
  const overflow = warnings.find((w) => w.startsWith('Card long "Long": text needs ~'));
  assert.ok(overflow, warnings.join('\n'));
  assert.match(overflow, /text needs ~\d+px, card is 300px tall$/);
  assert.ok(Number(/~(\d+)px/.exec(overflow)[1]) > 300);
  assert.ok(svg.includes('>overflows</text>'));
  assert.ok(svg.includes('stroke-dasharray'));
  assert.ok(warnings.some((w) => /^Cards o1 "Overlap A" and o2 "Overlap B" overlap by 100x50px$/.test(w)), warnings.join('\n'));
  assert.ok(warnings.some((w) => /^Card cross "Half in" crosses the border of group g1/.test(w)), warnings.join('\n'));
  // cards fully inside the group are not reported, and neither is group/card containment
  assert.ok(!warnings.some((w) => /Card (c1|bug1|tbl) .*crosses/.test(w)));
  assert.ok(!warnings.some((w) => /overlap/.test(w) && /g1/.test(w)));
  // the fitting cards do not overflow
  assert.ok(!warnings.some((w) => /^Card (c1|bug1|tbl) .*text needs/.test(w)), warnings.join('\n'));
});

test('buildSvg: groupId and ids limit the area; unknown group throws', () => {
  const doc = sampleDoc();
  const all = buildSvg(doc, {});
  const g = buildSvg(doc, { groupId: 'g1' });
  // group is 700x420 (+ label space) plus a 40px margin on each side, at most 1.5x
  assert.equal(g.scale, 1.5);
  assert.equal(g.width, Math.round((700 + 80) * 1.5));
  assert.equal(g.height, Math.round((420 + 26 + 80) * 1.5));
  assert.ok(!g.svg.includes('Overlap A'), 'cards outside the group are not drawn');
  assert.ok(!g.warnings.some((w) => /overlap/.test(w)));
  assert.match(g.svg, /viewBox="-40 -66 780 526"/);
  const ids = buildSvg(doc, { ids: ['o1', 'o2'] });
  assert.match(ids.svg, /viewBox="760 360 380 230"/);
  assert.ok(all.width >= g.width || all.scale < g.scale);
  assert.throws(() => buildSvg(doc, { groupId: 'nope' }), /No group/);
});

test('buildSvg: scales down to fit maxWidth / maxHeight', () => {
  const r = buildSvg(sampleDoc(), { maxWidth: 400, maxHeight: 4000 });
  assert.ok(r.width <= 400);
  assert.ok(r.scale < 1);
  const light = buildSvg(sampleDoc(), { theme: 'light' });
  assert.ok(light.svg.includes('#f3f4f7'));
});

test('renderSnapshot: PNG within limits, images embedded or placeholders', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-snap-'));
  // make a real PNG to embed, using the renderer itself
  const tiny = await renderSnapshot({ nodes: [{ id: 'a', type: 'text', text: 'img', x: 0, y: 0, width: 60, height: 40, color: '3' }], edges: [] }, {});
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'shot.png'), tiny.png);
  const doc = sampleDoc();
  doc.nodes.push(
    { id: 'img', type: 'file', file: 'assets/shot.png', x: 1200, y: 0, width: 200, height: 150 },
    { id: 'miss', type: 'file', file: 'assets/missing.png', x: 1200, y: 200, width: 200, height: 150 },
    { id: 'doc', type: 'file', file: 'docs/readme.md', x: 1200, y: 400, width: 200, height: 120 },
    { id: 'lnk', type: 'link', url: 'https://example.com/some/page', x: 1200, y: 560, width: 240, height: 90 },
  );
  doc.nodes[2].vice.images = ['assets/shot.png'];
  doc.nodes[2].height = 260;
  const r = await renderSnapshot(doc, { dir, maxWidth: 1200, maxHeight: 900 });
  assert.ok(Buffer.isBuffer(r.png));
  assert.deepEqual(r.png.subarray(0, 8), PNG_SIG);
  assert.ok(r.width > 0 && r.width <= 1200 && r.height > 0 && r.height <= 900, `${r.width}x${r.height}`);
  assert.equal(r.png.readUInt32BE(16), r.width);
  assert.equal(r.png.readUInt32BE(20), r.height);
  assert.ok(r.warnings.some((w) => /assets\/missing\.png: missing/.test(w)), r.warnings.join('\n'));
  const svg = buildSvg(doc, { dir }).svg;
  assert.ok(svg.includes('data:image/png;base64,'));
  // a second render reuses the initialized wasm
  const again = await renderSnapshot(doc, { dir, groupId: 'g1' });
  assert.deepEqual(again.png.subarray(0, 8), PNG_SIG);
  assert.equal(again.width, Math.round(780 * 1.5));
  fs.rmSync(dir, { recursive: true, force: true });
});
