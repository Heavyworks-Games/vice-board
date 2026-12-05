'use strict';
// Where to put a new card: a free spot inside a group, or next to the existing content.

const GAP = 24;
const PAD = 20; // inside a group
const HEADER = 0; // JSON Canvas draws group labels above the box

function overlaps(a, b, gap = GAP / 2) {
  return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;
}

/**
 * Free position for a w x h card. In a group: the next slot in reading order (rows of the
 * group's width), and how tall the group must become. Outside groups: a free spot in a grid that
 * starts at the top-left of the content, skipping groups.
 * Returns { x, y, groupHeight? }.
 */
function place(nodes, { width, height, group = null } = {}) {
  const w = width || 260;
  const h = height || 120;
  if (group) {
    const kids = nodes.filter((n) => n.id !== group.id && !(n.vice && n.vice.archived) && n.x >= group.x && n.y >= group.y && n.x < group.x + group.width && n.y < group.y + group.height);
    const cols = Math.max(1, Math.floor((group.width - PAD * 2 + GAP) / (w + GAP)));
    for (let row = 0; row < 200; row++) {
      for (let col = 0; col < cols; col++) {
        const cand = { x: group.x + PAD + col * (w + GAP), y: group.y + PAD + HEADER + row * (h + GAP), width: w, height: h };
        if (!kids.some((k) => overlaps(cand, k))) {
          const needH = cand.y + h + PAD - group.y;
          return { x: cand.x, y: cand.y, groupHeight: needH > group.height ? needH : undefined };
        }
      }
    }
  }
  const others = nodes.filter((n) => !group || n.id !== group.id);
  if (!others.length) return { x: 0, y: 0 };
  const minX = Math.min(...others.map((n) => n.x));
  const minY = Math.min(...others.map((n) => n.y));
  const cols = 6;
  for (let row = 0; row < 400; row++) {
    for (let col = 0; col < cols; col++) {
      const cand = { x: minX + col * (w + GAP), y: minY + row * (h + GAP), width: w, height: h };
      if (!others.some((n) => overlaps(cand, n))) return { x: cand.x, y: cand.y };
    }
  }
  const maxY = Math.max(...others.map((n) => n.y + n.height));
  return { x: minX, y: maxY + GAP };
}

/**
 * Top-left for a w x h card centred as near (x, y) as possible without covering a card, searched
 * in growing rings, staying inside `bounds` ({ x, y, width, height }: the part of the board the
 * user sees). No free spot there: exactly at (x, y), on top. Without bounds: within ~480 px.
 */
function nearFree(nodes, x, y, w, h, bounds = null) {
  const cards = nodes.filter((n) => n.type !== 'group' && !(n.vice && n.vice.archived));
  const step = 40;
  const fits = (p) =>
    !bounds ||
    w > bounds.width ||
    h > bounds.height ||
    (p.x >= bounds.x && p.y >= bounds.y && p.x + w <= bounds.x + bounds.width && p.y + h <= bounds.y + bounds.height);
  const base = { x: Math.round(x - w / 2), y: Math.round(y - h / 2) };
  const reach = bounds ? Math.ceil(Math.max(bounds.width, bounds.height) / step) : 12;
  for (let r = 0; r <= reach; r++) {
    const ring = [];
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) === r) ring.push({ x: base.x + dx * step, y: base.y + dy * step, d: dx * dx + dy * dy });
      }
    }
    ring.sort((a, b) => a.d - b.d);
    for (const p of ring) {
      if (fits(p) && !cards.some((n) => overlaps({ x: p.x, y: p.y, width: w, height: h }, n, 8))) return { x: p.x, y: p.y };
    }
  }
  return base;
}

const CHAR_W = 7.1; // average px per character at the card font (13px)
const LINE_H = 19.5; // 13px * 1.5
const PAD_X = 24; // card padding left + right
const PAD_Y = 22;

/**
 * Rough rendered size of a card's Markdown at a given width: { height, minWidth }.
 * Headings are taller, tables need the width of their widest row, code doesn't wrap.
 * Used to size new cards and to warn when text no longer fits.
 */
function measureText(text, width = 260, kind = 'note') {
  const perLine = Math.max(8, Math.floor((width - PAD_X) / CHAR_W));
  let h = 0;
  let minWidth = 0;
  let inCode = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.replace(/\t/g, '  ');
    if (/^\s*```/.test(l)) {
      inCode = !inCode;
      h += 6;
      continue;
    }
    if (inCode) {
      h += 18;
      minWidth = Math.max(minWidth, Math.min(900, l.length * 7.4 + PAD_X + 16));
      continue;
    }
    if (/^\s*\|/.test(l)) {
      if (/^\s*\|?\s*:?-{2,}/.test(l)) continue; // |---|---|
      const cells = l.trim().replace(/^\||\|$/g, '').split('|');
      const rowW = cells.reduce((a, c) => a + Math.max(3, c.trim().length) * CHAR_W + 14, 0) + PAD_X;
      minWidth = Math.max(minWidth, Math.min(1200, rowW));
      h += 29;
      continue;
    }
    const m = /^(#{1,6})\s+/.exec(l);
    const scale = m ? [0, 1.45, 1.3, 1.15, 1.05, 1, 1][m[1].length] : 1;
    const body = l.replace(/^(#{1,6}\s+|\s*[-*+]\s+(\[[ xX]\]\s+)?|\s*\d+[.)]\s+|>\s?)/, '');
    const n = Math.max(1, Math.ceil((body.length * scale) / perLine));
    h += n * LINE_H * scale + (m ? 6 : 0);
  }
  const head = kind === 'note' ? 0 : 34; // bug / task / decision / spec header row
  return { height: Math.round(h + PAD_Y + head), minWidth: Math.round(minWidth) };
}

/** Card size that fits a text: wider for tables / code, tall enough for the text (max 900). */
/** Exact height from the snapshot renderer's text layout (same fonts / metrics), else the estimate. */
let exact;
function needHeight(text, width, kind) {
  if (exact === undefined) {
    try {
      exact = require('./snapshot').measureCard;
    } catch {
      exact = null;
    }
  }
  const node = { type: 'text', text, vice: kind && kind !== 'note' ? { kind } : undefined };
  const m = exact ? exact(node, width) : null;
  return m ? m.height : measureText(text, width, kind).height;
}

/**
 * Card size that fits a text: wider for tables / code (unless a width is given; widen: true lets
 * an explicit width grow too), tall enough for all of the text (max 2400).
 */
function sizeForText(text, kind, opts = {}) {
  const want = opts.width || 260;
  let width = want;
  const est = measureText(text, width, kind);
  if ((!opts.width || opts.widen) && est.minWidth > width) width = Math.min(900, Math.ceil(est.minWidth / 20) * 20);
  const minH = kind === 'note' || !kind ? 80 : 110;
  const h = needHeight(text, width, kind);
  return { width, height: opts.height || Math.min(2400, Math.max(minH, Math.ceil(h / 10) * 10)) };
}

module.exports = { place, nearFree, sizeForText, measureText, needHeight, overlaps, GAP };
