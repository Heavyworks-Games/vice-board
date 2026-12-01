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
    const kids = nodes.filter((n) => n.id !== group.id && n.type !== 'group' && n.x >= group.x && n.y >= group.y && n.x < group.x + group.width && n.y < group.y + group.height);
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

/** Card size that fits a text (rough: ~38 chars per 260px line, 22px per line). */
function sizeForText(text, kind) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .reduce((acc, l) => acc + Math.max(1, Math.ceil(l.length / 38)), 0);
  const base = kind === 'bug' || kind === 'task' ? 70 : 50;
  return { width: 260, height: Math.min(480, Math.max(kind === 'bug' || kind === 'task' ? 110 : 80, base + lines * 22)) };
}

module.exports = { place, sizeForText, overlaps, GAP };
