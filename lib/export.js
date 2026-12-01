'use strict';
// A board as readable Markdown for people (Discord, docs, issues): groups become headings, bugs and
// tasks become checklist items, images become links to their files.

const C = require('./canvas');

const byPos = (a, b) => a.y - b.y || a.x - b.x;
const STATUS = { open: 'Open', fixed: 'Fixed', wontfix: "Won't fix", todo: 'To do', doing: 'Doing', done: 'Done', proposed: 'Proposed', accepted: 'Accepted', rejected: 'Rejected', superseded: 'Superseded', draft: 'Draft', review: 'In review', final: 'Final' };
const KIND = { bug: 'Bug', task: 'Task', decision: 'Decision', spec: 'Spec' };
const G = require('./geometry');

function restOf(text) {
  const lines = String(text || '').split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim());
  return lines
    .slice(i + 1)
    .join('\n')
    .trim();
}

/** Push a card's own Markdown headings below its section's heading (# -> ### under a ## group). */
function shiftHeadings(text, by) {
  if (!by) return text;
  let fence = false;
  return text
    .split('\n')
    .map((l) => {
      if (/^\s*```/.test(l)) fence = !fence;
      if (fence) return l;
      const m = /^(#{1,6})(\s)/.exec(l);
      return m ? '#'.repeat(Math.min(6, m[1].length + by)) + l.slice(m[1].length) : l;
    })
    .join('\n');
}

function cardMd(n, { assetLink, level = 1 }) {
  const k = C.kindOf(n);
  const v = n.vice || {};
  if (k === 'image') return `![${n.file.split('/').pop()}](${assetLink(n.file)})`;
  if (k === 'file') return '- `' + n.file + (v.line ? `:${v.line}` : '') + '`' + (v.caption ? ` — ${String(v.caption).trim()}` : '');
  if (k === 'link') return `- <${n.url}>`;
  if (C.TRACKED.includes(k)) {
    const done = ['fixed', 'done', 'wontfix', 'accepted', 'rejected', 'superseded', 'final'].includes(v.status);
    const tags = [KIND[k], STATUS[v.status] || ''];
    if (v.severity && v.severity !== 'normal') tags.push(v.severity);
    if (v.assignee) tags.push('@' + v.assignee);
    if (v.due) tags.push('due ' + v.due);
    const head = `- [${done ? 'x' : ' '}] **${C.titleOf(n)}** _(${tags.filter(Boolean).join(', ')})_`;
    const body = restOf(n.text);
    const imgs = (Array.isArray(v.images) ? v.images : []).map((p) => `  ![screenshot](${assetLink(p)})`);
    return [head, ...(body ? body.split('\n').map((l) => '  ' + l) : []), ...imgs].join('\n');
  }
  return shiftHeadings(String(n.text || '').trim(), level);
}

/**
 * opts: { title, assetLink(rel) -> string }
 */
function toMarkdown(doc, { title = 'Board', assetLink = (p) => p } = {}) {
  const live = doc.nodes.filter(G.visible);
  doc = { ...doc, nodes: live };
  const groups = live.filter((n) => n.type === 'group').sort(byPos);
  const cards = live.filter((n) => n.type !== 'group').sort(byPos);
  const inGroup = new Map(groups.map((g) => [g.id, []]));
  const loose = [];
  for (const n of cards) {
    const g = C.groupOf(doc, n);
    (g ? inGroup.get(g.id) : loose).push(n);
  }
  const out = [`# ${title}`];
  const section = (list, level) => {
    for (const n of list) {
      const md = cardMd(n, { assetLink, level });
      if (md) out.push('', md);
    }
  };
  section(loose, 1);
  for (const g of groups) {
    const depth = Math.min(4, G.groupPath(live, g).split(' › ').length);
    out.push('', `${'#'.repeat(depth + 1)} ${g.label || 'Group'}`);
    const list = inGroup.get(g.id);
    if (!list.length) out.push('', '_(empty)_');
    section(list, depth + 1);
  }
  const titles = new Map(cards.map((n) => [n.id, C.titleOf(n)]));
  const links = doc.edges.filter((e) => titles.has(e.fromNode) && titles.has(e.toNode));
  if (links.length) {
    out.push('', '## Links', '');
    for (const e of links) out.push(`- ${titles.get(e.fromNode)} → ${titles.get(e.toNode)}${e.label ? ` (${e.label})` : ''}`);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

module.exports = { toMarkdown };
