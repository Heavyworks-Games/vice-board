'use strict';
// Compact text views of a board for agents (tokens matter): an outline grouped by section, with
// ids, kinds, statuses, text and absolute image paths the agent can open with its file viewer.
// Optional: geometry (x, y, size) with layout warnings, revisions, comments, stale sources.

const path = require('path');
const C = require('./canvas');
const G = require('./geometry');

const oneLine = (s) => String(s || '').replace(/\s*\r?\n\s*/g, ' / ').trim();

function clip(s, max) {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** "[bug open high]" / "[task doing @ali]" / "[decision accepted]" / "[note]" ... */
function tag(node, { stale } = {}) {
  const k = C.kindOf(node);
  const v = node.vice || {};
  const bits = [k];
  if (C.TRACKED.includes(k) && v.status) bits.push(v.status);
  if (k === 'bug' && v.severity && v.severity !== 'normal') bits.push(v.severity);
  if (v.assignee) bits.push('@' + v.assignee);
  if (v.due) bits.push('due ' + v.due);
  if (stale) bits.push('STALE');
  if (v.archived) bits.push('archived');
  if (v.seen === false) bits.push('unseen AI edit');
  return `[${bits.join(' ')}]`;
}

function abs(dir, rel) {
  if (!rel) return '';
  return path.isAbsolute(rel) ? rel : path.resolve(dir, rel);
}

/** A revision token for optimistic concurrency: changes whenever the card's content changes. */
function revOf(node) {
  const v = node.vice || {};
  return String(v.updatedAt || v.createdAt || 0);
}

function cardLine(node, { dir, full, max, geometry, staleInfo }) {
  const k = C.kindOf(node);
  let body;
  if (k === 'image') body = abs(dir, node.file);
  else if (k === 'file') body = `${abs(dir, node.file)}${node.vice && node.vice.line ? `:${node.vice.line}` : ''}${node.vice && node.vice.caption ? ` — ${oneLine(node.vice.caption)}` : ''}${node.vice && node.vice.missing ? ' (file not found)' : ''}`;
  else if (k === 'link') body = node.url;
  else body = full ? oneLine(node.text) : clip(oneLine(node.text), max);
  const imgs = (node.vice && Array.isArray(node.vice.images) ? node.vice.images : []).map((p) => abs(dir, p));
  const extra = imgs.length ? ` (images: ${imgs.join(', ')})` : '';
  const geo = geometry ? ` @${node.x},${node.y} ${node.width}x${node.height}${node.color ? ` color ${node.color}` : ''} rev ${revOf(node)}` : '';
  const lines = [`- ${tag(node, { stale: !!staleInfo })} ${node.id}${geo}: ${body}${extra}`];
  if (staleInfo) lines.push(`    stale: ${staleInfo}`);
  const comments = node.vice && Array.isArray(node.vice.comments) ? node.vice.comments : [];
  for (const c of comments.slice(-5)) {
    const who = c.by && c.by.kind === 'agent' ? c.by.agent || 'AI' : 'user';
    lines.push(`    > ${who}: ${clip(oneLine(c.text), 300)}`);
  }
  if (comments.length > 5) lines.push(`    > (${comments.length - 5} earlier comments)`);
  return lines.join('\n');
}

const byPos = (a, b) => a.y - b.y || a.x - b.x;

/**
 * Outline of one topic.
 * opts: { dir (workspace folder, for absolute paths), name, file, full=false, max=280,
 *         kinds?: string[], statuses?: string[], geometry=false, archived=false, unseen=false,
 *         since?: epoch ms (only cards changed after), group?: group id (only inside it),
 *         stale?: Map(id -> reason), staleOnly=false }
 */
function outline(doc, opts = {}) {
  const { dir = '.', name = 'Board', file = '', full = false, max = 280, kinds = null, statuses = null, geometry = false, archived = false, unseen = false, since = null, group = null, stale = null, staleOnly = false } = opts;
  const inScope = group ? new Set([group.id, ...G.membersOf(doc.nodes, group).map((n) => n.id)]) : null;
  const keep = (n) =>
    (!kinds || kinds.includes(C.kindOf(n))) &&
    (!statuses || statuses.includes((n.vice || {}).status)) &&
    (archived || !(n.vice && n.vice.archived)) &&
    (!unseen || (n.vice && n.vice.seen === false)) &&
    (!since || Number((n.vice || {}).updatedAt || 0) > since) &&
    (!inScope || inScope.has(n.id)) &&
    (!staleOnly || (stale && stale.has(n.id)));
  const filtered = !!(kinds || statuses || unseen || since || staleOnly);
  const groups = doc.nodes.filter((n) => n.type === 'group' && (archived || G.visible(n)) && (!inScope || inScope.has(n.id))).sort(byPos);
  const cards = doc.nodes.filter((n) => n.type !== 'group');
  const sections = new Map(groups.map((g) => [g.id, []]));
  const loose = [];
  for (const n of cards.sort(byPos)) {
    if (!keep(n)) continue;
    const g = C.groupOf(doc, n);
    if (g && sections.has(g.id)) sections.get(g.id).push(n);
    else loose.push(n);
  }
  const counts = summary(doc);
  const lines = [`# ${name}${file ? ` (${file})` : ''}: ${counts.text}`];
  const line = (n) => cardLine(n, { dir, full, max, geometry, staleInfo: stale && stale.get(n.id) });
  for (const g of groups) {
    const list = sections.get(g.id);
    if (filtered && !list.length) continue;
    const geo = geometry ? ` @${g.x},${g.y} ${g.width}x${g.height}${g.color ? ` color ${g.color}` : ''}` : '';
    lines.push('', `## ${G.groupPath(doc.nodes, g)} (group ${g.id}${geo})`);
    if (!list.length) lines.push('(empty)');
    for (const n of list) lines.push(line(n));
  }
  if (loose.length) {
    lines.push('', groups.length ? '## Not in a group' : '## Cards');
    for (const n of loose) lines.push(line(n));
  }
  const ids = new Set(doc.nodes.filter(keep).map((n) => n.id));
  const links = doc.edges.filter((e) => ids.has(e.fromNode) || ids.has(e.toNode));
  if (links.length) {
    lines.push('', '## Links');
    for (const e of links) {
      const sides = e.fromSide || e.toSide ? ` (${e.fromSide || 'auto'} → ${e.toSide || 'auto'})` : '';
      lines.push(`- ${e.id}: ${e.fromNode} -> ${e.toNode}${e.label ? ` "${e.label}"` : ''}${sides}`);
    }
  }
  if (geometry) {
    const warn = G.warnings(doc.nodes, { ids: filtered || inScope ? ids : null });
    lines.push('', '## Layout warnings');
    lines.push(...(warn.length ? warn.map((w) => `- ${w}`) : ['- none']));
  }
  const archivedCount = doc.nodes.filter((n) => n.vice && n.vice.archived).length;
  if (archivedCount && !archived) lines.push('', `(${archivedCount} archived card${archivedCount === 1 ? '' : 's'} hidden; read with archived: true to see them)`);
  if (!cards.length && !groups.length) lines.push('', '(empty board)');
  return lines.join('\n');
}

/** Counts used in topic lists: cards, open bugs, open tasks. Archived cards don't count. */
function summary(doc) {
  let cards = 0;
  let bugs = 0;
  let tasks = 0;
  let unseen = 0;
  for (const n of doc.nodes) {
    if (n.type === 'group' || (n.vice && n.vice.archived)) continue;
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

module.exports = { outline, summary, cardLine, tag, oneLine, revOf };
