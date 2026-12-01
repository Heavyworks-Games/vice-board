'use strict';
// Geometry helpers for agents and the UI-independent backend: what is inside a group, moving a
// group together with its cards, fitting a group to its content, arranging cards, and warnings
// (overlaps, cards crossing a group border, text that no longer fits its card).

const C = require('./canvas');
const { measureText, needHeight, GAP } = require('./layout');

const PAD = 20; // inside a group
const LABEL = 30; // a group's label sits above its box: room for it inside a parent group
const visible = (n) => !(n.vice && n.vice.archived);

/** Nodes that belong to group g (cards and nested groups, at any depth). */
function membersOf(nodes, g) {
  const direct = nodes.filter((n) => n.id !== g.id && visible(n) && C.belongs(n, g));
  // cards of nested groups that stick out of the outer group still come along
  const ids = new Set(direct.map((n) => n.id));
  for (const sub of direct.filter((n) => n.type === 'group')) for (const m of nodes) if (!ids.has(m.id) && m.id !== g.id && visible(m) && C.belongs(m, sub)) ids.add(m.id);
  return nodes.filter((n) => ids.has(n.id));
}

/** Direct children: members whose smallest containing group is g. */
function childrenOf(nodes, g) {
  const doc = { nodes };
  return membersOf(nodes, g).filter((n) => {
    const p = C.groupOf(doc, n);
    return p && p.id === g.id;
  });
}

/** "Economy › Loans" for a nested group. */
function groupPath(nodes, g) {
  const doc = { nodes };
  const names = [g.label || 'Untitled group'];
  let cur = g;
  for (let i = 0; i < 8; i++) {
    const p = C.groupOf(doc, cur);
    if (!p) break;
    names.unshift(p.label || 'Untitled group');
    cur = p;
  }
  return names.join(' › ');
}

/** The area a node takes on screen (a group's label above it included). */
const box = (n) => (n.type === 'group' ? { ...n, y: n.y - LABEL, height: n.height + LABEL } : n);

function bounds(list) {
  if (!list.length) return null;
  const x = Math.min(...list.map((n) => n.x));
  const y = Math.min(...list.map((n) => n.y));
  const r = Math.max(...list.map((n) => n.x + n.width));
  const b = Math.max(...list.map((n) => n.y + n.height));
  return { x, y, width: r - x, height: b - y };
}

/**
 * Ops that move node `id` to (x, y) or by (dx, dy); a group takes everything inside it along.
 * Returns updateNode ops.
 */
function moveOps(nodes, node, { x, y, dx, dy }, members = null) {
  const ddx = dx != null ? Number(dx) : x != null ? Number(x) - node.x : 0;
  const ddy = dy != null ? Number(dy) : y != null ? Number(y) - node.y : 0;
  if (!Number.isFinite(ddx) || !Number.isFinite(ddy)) throw new Error('x / y / dx / dy must be numbers');
  if (!ddx && !ddy) return [];
  // members: who belongs to the group, decided once before a batch of moves (else a group moved
  // first could drop its cards into another group's old place, and that group would take them)
  const ids = node.type === 'group' ? new Set((members || membersOf(nodes, node)).map((m) => (typeof m === 'string' ? m : m.id))) : new Set();
  const list = [node, ...nodes.filter((n) => ids.has(n.id) && n.id !== node.id)];
  return list.map((n) => ({ op: 'updateNode', id: n.id, patch: { x: Math.round(n.x + ddx), y: Math.round(n.y + ddy) } }));
}

/** Patch that makes group g wrap its content (with padding); null when it is empty. */
function fitPatch(nodes, g, { pad = PAD, shrink = true } = {}) {
  const kids = membersOf(nodes, g);
  if (!kids.length) return null;
  const b = bounds(kids.map(box));
  let x = b.x - pad;
  let y = b.y - pad;
  let r = b.x + b.width + pad;
  let bt = b.y + b.height + pad;
  if (!shrink) {
    x = Math.min(x, g.x);
    y = Math.min(y, g.y);
    r = Math.max(r, g.x + g.width);
    bt = Math.max(bt, g.y + g.height);
  }
  const patch = { x: Math.round(x), y: Math.round(y), width: Math.round(r - x), height: Math.round(bt - y) };
  return patch.x === g.x && patch.y === g.y && patch.width === g.width && patch.height === g.height ? null : patch;
}

/**
 * Arrange the direct children of group g (or the given nodes) inside it.
 * mode: 'grid' (rows of `columns`), 'columns' (one column per `columns`, filled top to bottom,
 * shortest column first), 'row' (one row), 'column' (one column). Returns updateNode ops for the
 * cards and a fitting patch for the group.
 */
function arrangeOps(nodes, g, { mode = 'grid', columns, gap = GAP, order = 'position', ids } = {}) {
  let kids = ids ? nodes.filter((n) => ids.includes(n.id)) : childrenOf(nodes, g);
  if (!kids.length) return [];
  kids = [...kids].sort(order === 'title' ? (a, b) => C.titleOf(a).localeCompare(C.titleOf(b)) : (a, b) => a.y - b.y || a.x - b.x);
  const originX = g ? g.x + PAD : Math.min(...kids.map((n) => n.x));
  const originY = g ? g.y + PAD : Math.min(...kids.map((n) => n.y));
  const ops = [];
  // a nested group's label needs room above it
  const lab = (n) => (n.type === 'group' ? LABEL : 0);
  const hOf = (n) => n.height + lab(n);
  const moveTo = (n, x, y) => {
    for (const o of moveOps(nodes, n, { x, y: y + lab(n) })) ops.push(o);
  };
  if (mode === 'row' || mode === 'column') {
    let off = 0;
    for (const n of kids) {
      if (mode === 'row') moveTo(n, originX + off, originY);
      else moveTo(n, originX, originY + off);
      off += (mode === 'row' ? n.width : hOf(n)) + gap;
    }
  } else if (mode === 'columns') {
    const cols = Math.max(1, Math.min(12, Number(columns) || 3));
    const colW = Math.max(...kids.map((n) => n.width));
    const heights = new Array(cols).fill(0);
    for (const n of kids) {
      const c = heights.indexOf(Math.min(...heights));
      moveTo(n, originX + c * (colW + gap), originY + heights[c]);
      heights[c] += hOf(n) + gap;
    }
  } else {
    const cols = Math.max(1, Math.min(12, Number(columns) || Math.ceil(Math.sqrt(kids.length))));
    const colW = Math.max(...kids.map((n) => n.width));
    let y = originY;
    for (let i = 0; i < kids.length; i += cols) {
      const row = kids.slice(i, i + cols);
      row.forEach((n, j) => moveTo(n, originX + j * (colW + gap), y));
      y += Math.max(...row.map(hOf)) + gap;
    }
  }
  if (g) {
    // fit the group to the arranged cards
    // fit the group around the arranged cards (they may now reach past its old border)
    const moved = new Map(ops.map((o) => [o.id, o.patch]));
    const placed = kids.map((n) => (moved.has(n.id) ? { ...n, ...moved.get(n.id) } : n));
    const b = bounds(placed.map(box));
    const fp = { x: Math.round(b.x - PAD), y: Math.round(b.y - PAD), width: Math.round(b.width + PAD * 2), height: Math.round(b.height + PAD * 2) };
    if (fp.x !== g.x || fp.y !== g.y || fp.width !== g.width || fp.height !== g.height) ops.push({ op: 'updateNode', id: g.id, patch: fp });
  }
  return ops;
}

/** Problems an agent should know about: overlaps, cards crossing a group border, overflowing text. */
function warnings(nodes, { ids = null, max = 40 } = {}) {
  const out = [];
  const list = nodes.filter(visible);
  const cards = list.filter((n) => n.type !== 'group');
  const groups = list.filter((n) => n.type === 'group');
  const want = (n) => !ids || ids.has(n.id);
  const title = (n) => JSON.stringify(String(C.titleOf(n) || n.label || '').slice(0, 40));
  for (const n of cards) {
    if (!want(n)) continue;
    if (n.type === 'text') {
      const m = measureText(n.text, n.width, C.kindOf(n));
      const need = needHeight(n.text, n.width, C.kindOf(n)) + (n.vice && Array.isArray(n.vice.images) && n.vice.images.length ? 106 : 0);
      if (need > n.height + 4) out.push(`overflow: card ${n.id} ${title(n)} needs ~${Math.ceil(need / 10) * 10}px height, has ${n.height}px (layout moves with fitText: true fixes it)`);
      if (m.minWidth > n.width + 8) out.push(`too narrow: card ${n.id} ${title(n)} has a table / code ~${m.minWidth}px wide, card is ${n.width}px`);
    }
    for (const g of groups) {
      const crossing = n.x < g.x + g.width && n.x + n.width > g.x && n.y < g.y + g.height && n.y + n.height > g.y && !C.inside(n, g) && !C.inside(g, n);
      if (crossing) out.push(`crosses group border: card ${n.id} ${title(n)} is partly inside group ${g.id} ${title(g)}`);
    }
  }
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i];
      const b = cards[j];
      if (!want(a) && !want(b)) continue;
      if (a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y) out.push(`overlap: ${a.id} ${title(a)} and ${b.id} ${title(b)}`);
    }
  }
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const a = groups[i];
      const b = groups[j];
      const touch = a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
      if (touch && !C.inside(a, b) && !C.inside(b, a)) out.push(`groups overlap: ${a.id} ${title(a)} and ${b.id} ${title(b)}`);
    }
  }
  return out.length > max ? [...out.slice(0, max), `… and ${out.length - max} more`] : out;
}

/** A free area right of everything (for a new group). */
function freeArea(nodes, width, height) {
  const list = nodes.filter(visible);
  if (!list.length) return { x: 0, y: 0 };
  const b = bounds(list);
  return { x: b.x + b.width + 60, y: b.y };
}

/**
 * Groups that now overlap group `gid` (same level: not its parents or its own subgroups) move
 * right or down, with their cards, until nothing overlaps. Returns updateNode ops.
 */
function pushApartOps(nodes, gid, gap = GAP * 2, base = null) {
  // who is inside whom comes from the board before this change (once groups overlap, the grown
  // one would otherwise "contain" its neighbour)
  const ref = base && base.some((n) => n.id === gid) ? base : nodes;
  const refDoc = { nodes: ref };
  const refNode = (id) => ref.find((n) => n.id === id);
  let cur = nodes.map((n) => ({ ...n }));
  const ops = [];
  const queue = [gid];
  const touch = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
  for (let guard = 0; queue.length && guard < 60; guard++) {
    const g = cur.find((n) => n.id === queue.shift());
    if (!g) continue;
    const gRef = refNode(g.id) || g;
    const related = new Set([g.id, ...membersOf(ref, gRef).map((m) => m.id)]);
    for (let p = C.groupOf(refDoc, gRef); p; p = C.groupOf(refDoc, p)) related.add(p.id);
    const level = C.groupOf(refDoc, gRef);
    for (const o of cur) {
      if (o.type !== 'group' || related.has(o.id) || !visible(o)) continue;
      const oRef = refNode(o.id) || o;
      const lo = C.groupOf(refDoc, oRef);
      if ((lo && lo.id) !== (level && level.id)) continue; // only siblings
      if (membersOf(ref, oRef).some((m) => m.id === g.id)) continue;
      const a = box(g);
      const b = box(o);
      if (!touch(a, b)) continue;
      // push away along the axis where it sits further out
      const right = b.x - a.x >= b.y - a.y;
      const d = right ? { dx: a.x + a.width + gap - b.x, dy: 0 } : { dx: 0, dy: a.y + a.height + gap - b.y };
      // o's own cards: those that belonged to it before, plus new ones inside it now (not g's)
      const own = new Set(membersOf(ref, oRef).map((m) => m.id));
      for (const m of membersOf(cur, o)) if (!related.has(m.id) && !refNode(m.id)) own.add(m.id);
      const mv = moveOps(cur, o, d, [...own]);
      ops.push(...mv);
      const m = new Map(mv.map((x) => [x.id, x.patch]));
      cur = cur.map((n) => (m.has(n.id) ? { ...n, ...m.get(n.id) } : n));
      queue.push(o.id);
    }
  }
  return ops;
}

module.exports = { membersOf, childrenOf, groupPath, bounds, box, moveOps, fitPatch, arrangeOps, warnings, freeArea, pushApartOps, PAD, LABEL, visible };
