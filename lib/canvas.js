'use strict';
// JSON Canvas 1.0 (https://jsoncanvas.org) read / validate / write, plus Board's card model on top.
// Board-specific fields live under one extra key per node, `vice`, which other apps ignore.

const crypto = require('crypto');

const NODE_TYPES = ['text', 'file', 'link', 'group'];
const SIDES = ['top', 'right', 'bottom', 'left'];
const ENDS = ['none', 'arrow'];

const KINDS = ['note', 'image', 'file', 'link', 'bug', 'task', 'decision', 'spec', 'group'];
/** Text-card kinds that carry a status (vice.kind). */
const TRACKED = ['bug', 'task', 'decision', 'spec'];
const STATUSES = {
  bug: ['open', 'fixed', 'wontfix'],
  task: ['todo', 'doing', 'done'],
  decision: ['proposed', 'accepted', 'rejected', 'superseded'],
  spec: ['draft', 'review', 'final'],
};
const SEVERITIES = ['low', 'normal', 'high', 'critical'];
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

/** 16 hex chars, like Obsidian's canvas ids. */
function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function num(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** Board kind of a node. */
function kindOf(node) {
  if (!node) return 'note';
  if (node.type === 'group') return 'group';
  if (node.type === 'link') return 'link';
  if (node.type === 'file') return IMAGE_EXT.test(node.file || '') ? 'image' : 'file';
  const k = node.vice && node.vice.kind;
  return TRACKED.includes(k) ? k : 'note';
}

/** First non-empty line of a card's text, without Markdown heading / list markers. */
function titleOf(node) {
  if (!node) return '';
  if (node.type === 'group') return node.label || '';
  if (node.type === 'link') return node.url || '';
  if (node.type === 'file') return node.file || '';
  const line = String(node.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return (line || '').replace(/^(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '').trim();
}

/** Keep a node valid JSON Canvas; unknown keys (other apps' data) are preserved. */
function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = NODE_TYPES.includes(raw.type) ? raw.type : null;
  if (!type || typeof raw.id !== 'string' || !raw.id) return null;
  const node = { ...raw };
  node.x = Math.round(num(raw.x, 0));
  node.y = Math.round(num(raw.y, 0));
  node.width = Math.max(20, Math.round(num(raw.width, type === 'group' ? 400 : 260)));
  node.height = Math.max(20, Math.round(num(raw.height, type === 'group' ? 300 : 120)));
  if (type === 'text') node.text = typeof raw.text === 'string' ? raw.text : '';
  if (type === 'file') node.file = typeof raw.file === 'string' ? raw.file : '';
  if (type === 'link') node.url = typeof raw.url === 'string' ? raw.url : '';
  if (type === 'group' && raw.label != null) node.label = String(raw.label);
  if (raw.vice != null && (typeof raw.vice !== 'object' || Array.isArray(raw.vice))) delete node.vice;
  return node;
}

function normalizeEdge(raw, nodeIds) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
  if (!nodeIds.has(raw.fromNode) || !nodeIds.has(raw.toNode)) return null;
  const edge = { ...raw };
  if (edge.fromSide != null && !SIDES.includes(edge.fromSide)) delete edge.fromSide;
  if (edge.toSide != null && !SIDES.includes(edge.toSide)) delete edge.toSide;
  if (edge.fromEnd != null && !ENDS.includes(edge.fromEnd)) delete edge.fromEnd;
  if (edge.toEnd != null && !ENDS.includes(edge.toEnd)) delete edge.toEnd;
  if (edge.label != null) edge.label = String(edge.label);
  return edge;
}

/** Parse a .canvas file's text. Invalid nodes/edges are dropped; an unreadable file throws. */
function parse(text) {
  const src = String(text || '').replace(/^﻿/, '').trim();
  const data = src ? JSON.parse(src) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Not a JSON Canvas file');
  const nodes = [];
  const seen = new Set();
  for (const raw of Array.isArray(data.nodes) ? data.nodes : []) {
    const n = normalizeNode(raw);
    if (!n || seen.has(n.id)) continue;
    seen.add(n.id);
    nodes.push(n);
  }
  const edges = [];
  const seenEdges = new Set();
  for (const raw of Array.isArray(data.edges) ? data.edges : []) {
    const e = normalizeEdge(raw, seen);
    if (!e || seenEdges.has(e.id)) continue;
    seenEdges.add(e.id);
    edges.push(e);
  }
  const extra = { ...data };
  delete extra.nodes;
  delete extra.edges;
  return { nodes, edges, extra };
}

/** JSON Canvas text: groups first (they render below other nodes), tab-indented like Obsidian. */
function serialize(doc) {
  const groups = doc.nodes.filter((n) => n.type === 'group');
  const others = doc.nodes.filter((n) => n.type !== 'group');
  return JSON.stringify({ ...(doc.extra || {}), nodes: [...groups, ...others], edges: doc.edges }, null, '\t') + '\n';
}

/** Is (x, y, w, h) fully inside group g? */
function inside(n, g) {
  return n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height;
}

/**
 * Does node n belong to group g? Fully inside, or its top-left corner is inside (a card that grew
 * past the group's right / bottom border still belongs to it and moves with it).
 */
function belongs(n, g) {
  if (n.id === g.id) return false;
  if (inside(n, g)) return true;
  if (n.type === 'group' && n.width * n.height >= g.width * g.height) return false;
  return n.x >= g.x && n.y >= g.y && n.x < g.x + g.width && n.y < g.y + g.height;
}

/** The smallest group that a node belongs to (JSON Canvas groups are spatial). */
function groupOf(doc, node) {
  let best = null;
  for (const g of doc.nodes) {
    if (g.type !== 'group' || g.id === node.id || !belongs(node, g)) continue;
    if (!best || g.width * g.height < best.width * best.height) best = g;
  }
  return best;
}

module.exports = {
  NODE_TYPES,
  KINDS,
  TRACKED,
  STATUSES,
  SEVERITIES,
  IMAGE_EXT,
  newId,
  kindOf,
  titleOf,
  normalizeNode,
  parse,
  serialize,
  inside,
  belongs,
  groupOf,
};
