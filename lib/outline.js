'use strict';
// Compact text views of a board for agents (tokens matter): an outline grouped by section, with
// ids, kinds, statuses, text and absolute image paths the agent can open with its file viewer.

const path = require('path');
const C = require('./canvas');

const oneLine = (s) => String(s || '').replace(/\s*\r?\n\s*/g, ' / ').trim();

function clip(s, max) {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** "[bug open high]" / "[task doing @ali]" / "[note]" ... */
function tag(node) {
  const k = C.kindOf(node);
  const v = node.vice || {};
  const bits = [k];
  if ((k === 'bug' || k === 'task') && v.status) bits.push(v.status);
  if (k === 'bug' && v.severity && v.severity !== 'normal') bits.push(v.severity);
  if (k === 'task' && v.assignee) bits.push('@' + v.assignee);
  if (k === 'task' && v.due) bits.push('due ' + v.due);
  if (v.seen === false) bits.push('unseen AI edit');
  return `[${bits.join(' ')}]`;
}

function abs(dir, rel) {
  return rel ? path.resolve(dir, rel) : '';
}

function cardLine(node, { dir, full, max }) {
  const k = C.kindOf(node);
  let body;
  if (k === 'image' || k === 'file') body = `${abs(dir, node.file)}`;
  else if (k === 'link') body = node.url;
  else body = full ? oneLine(node.text) : clip(oneLine(node.text), max);
  const imgs = (node.vice && Array.isArray(node.vice.images) ? node.vice.images : []).map((p) => abs(dir, p));
  const extra = imgs.length ? ` (images: ${imgs.join(', ')})` : '';
  return `- ${tag(node)} ${node.id}: ${body}${extra}`;
}

const byPos = (a, b) => a.y - b.y || a.x - b.x;

/**
 * Outline of one topic.
 * opts: { dir (workspace folder, for absolute paths), name, file, full=false, max=280,
 *         kinds?: string[], statuses?: string[] }
 */
function outline(doc, opts = {}) {
  const { dir = '.', name = 'Board', file = '', full = false, max = 280, kinds = null, statuses = null } = opts;
  const keep = (n) => (!kinds || kinds.includes(C.kindOf(n))) && (!statuses || statuses.includes((n.vice || {}).status));
  const groups = doc.nodes.filter((n) => n.type === 'group').sort(byPos);
  const cards = doc.nodes.filter((n) => n.type !== 'group');
  const sections = new Map(groups.map((g) => [g.id, []]));
  const loose = [];
  for (const n of cards.sort(byPos)) {
    if (!keep(n)) continue;
    const g = C.groupOf(doc, n);
    (g ? sections.get(g.id) : loose).push(n);
  }
  const counts = summary(doc);
  const lines = [`# ${name}${file ? ` (${file})` : ''}: ${counts.text}`];
  for (const g of groups) {
    const list = sections.get(g.id);
    if ((kinds || statuses) && !list.length) continue;
    lines.push('', `## ${g.label || 'Untitled group'} (group ${g.id})`);
    if (!list.length) lines.push('(empty)');
    for (const n of list) lines.push(cardLine(n, { dir, full, max }));
  }
  if (loose.length) {
    lines.push('', groups.length ? '## Not in a group' : '## Cards');
    for (const n of loose) lines.push(cardLine(n, { dir, full, max }));
  }
  const ids = new Set(doc.nodes.filter(keep).map((n) => n.id));
  const links = doc.edges.filter((e) => ids.has(e.fromNode) || ids.has(e.toNode));
  if (links.length) {
    lines.push('', '## Links');
    for (const e of links) lines.push(`- ${e.fromNode} -> ${e.toNode}${e.label ? ` "${e.label}"` : ''}`);
  }
  if (!cards.length && !groups.length) lines.push('', '(empty board)');
  return lines.join('\n');
}

/** Counts used in topic lists: cards, open bugs, open tasks. */
function summary(doc) {
  let cards = 0;
  let bugs = 0;
  let tasks = 0;
  let unseen = 0;
  for (const n of doc.nodes) {
    if (n.type === 'group') continue;
    cards++;
    const k = C.kindOf(n);
    const st = (n.vice || {}).status;
    if (k === 'bug' && (!st || st === 'open')) bugs++;
    if (k === 'task' && st !== 'done') tasks++;
    if (n.vice && n.vice.seen === false) unseen++;
  }
  const parts = [`${cards} card${cards === 1 ? '' : 's'}`];
  if (bugs) parts.push(`${bugs} open bug${bugs === 1 ? '' : 's'}`);
  if (tasks) parts.push(`${tasks} open task${tasks === 1 ? '' : 's'}`);
  return { cards, openBugs: bugs, openTasks: tasks, unseen, text: parts.join(', ') };
}

module.exports = { outline, summary, cardLine, tag, oneLine };
