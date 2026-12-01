'use strict';
// A board as readable Markdown for people (Discord, docs, issues): groups become headings, bugs and
// tasks become checklist items, images become links to their files.

const C = require('./canvas');

const byPos = (a, b) => a.y - b.y || a.x - b.x;
const STATUS = { open: 'Open', fixed: 'Fixed', wontfix: "Won't fix", todo: 'To do', doing: 'Doing', done: 'Done' };

function restOf(text) {
  const lines = String(text || '').split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim());
  return lines
    .slice(i + 1)
    .join('\n')
    .trim();
}

function cardMd(n, { assetLink }) {
  const k = C.kindOf(n);
  const v = n.vice || {};
  if (k === 'image' || k === 'file') return `![${n.file.split('/').pop()}](${assetLink(n.file)})`;
  if (k === 'link') return `- <${n.url}>`;
  if (k === 'bug' || k === 'task') {
    const done = ['fixed', 'done', 'wontfix'].includes(v.status);
    const tags = [k === 'bug' ? 'Bug' : 'Task', STATUS[v.status] || ''];
    if (v.severity && v.severity !== 'normal') tags.push(v.severity);
    if (v.assignee) tags.push('@' + v.assignee);
    if (v.due) tags.push('due ' + v.due);
    const head = `- [${done ? 'x' : ' '}] **${C.titleOf(n)}** _(${tags.filter(Boolean).join(', ')})_`;
    const body = restOf(n.text);
    const imgs = (Array.isArray(v.images) ? v.images : []).map((p) => `  ![screenshot](${assetLink(p)})`);
    return [head, ...(body ? body.split('\n').map((l) => '  ' + l) : []), ...imgs].join('\n');
  }
  return String(n.text || '').trim();
}

/**
 * opts: { title, assetLink(rel) -> string }
 */
function toMarkdown(doc, { title = 'Board', assetLink = (p) => p } = {}) {
  const groups = doc.nodes.filter((n) => n.type === 'group').sort(byPos);
  const cards = doc.nodes.filter((n) => n.type !== 'group').sort(byPos);
  const inGroup = new Map(groups.map((g) => [g.id, []]));
  const loose = [];
  for (const n of cards) {
    const g = C.groupOf(doc, n);
    (g ? inGroup.get(g.id) : loose).push(n);
  }
  const out = [`# ${title}`];
  const section = (list) => {
    for (const n of list) {
      const md = cardMd(n, { assetLink });
      if (md) out.push('', md);
    }
  };
  section(loose);
  for (const g of groups) {
    out.push('', `## ${g.label || 'Group'}`);
    const list = inGroup.get(g.id);
    if (!list.length) out.push('', '_(empty)_');
    section(list);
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
