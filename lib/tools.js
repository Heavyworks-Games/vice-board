'use strict';
// Board's AI agent tools (registered with Agent Tools as board_<name>): read, search, add, update,
// link, group, layout, archive, undo, snapshot, export, changes, working.
// Every change goes through BoardStore.apply as the agent (undoable, marked "AI edit" for people).

const fs = require('fs');
const path = require('path');
const C = require('./canvas');
const G = require('./geometry');
const S = require('./sources');
const { place, sizeForText, GAP } = require('./layout');
const { outline, oneLine, revOf } = require('./outline');
const { toMarkdown } = require('./export');

const MAX_BATCH = 50;
const MAX_INLINE_IMAGES = 6;
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const SIDES = ['top', 'right', 'bottom', 'left'];
const TEXT_KINDS = ['note', 'bug', 'task', 'decision', 'spec'];
const ADD_KINDS = [...TEXT_KINDS, 'link', 'file'];
const COLOR_RE = /^([1-6]|#[0-9a-fA-F]{6})$/;
const GROUP_W = 2 * 260 + GAP + 2 * G.PAD;

const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));
const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const num = (v, name) => {
  if (v == null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return Math.round(n);
};

function color(v) {
  if (v == null) return undefined;
  if (v === '' || v === 'none') return null;
  const s = String(v);
  const named = { red: '1', orange: '2', yellow: '3', green: '4', cyan: '5', blue: '5', purple: '6' }[s.toLowerCase()];
  if (named) return named;
  if (!COLOR_RE.test(s)) throw new Error('color is 1-6 (red, orange, yellow, green, cyan, purple), a name of those, or #rrggbb');
  return s;
}

function side(v, name) {
  if (v == null) return undefined;
  if (!SIDES.includes(v)) throw new Error(`${name} is one of: ${SIDES.join(', ')}`);
  return v;
}

/**
 * deps: { workspaces: Map, personalId, assertWritable(ws), note(ws, topic, meta, label, detail),
 *         working(ws, topic, ids, on, meta, text), changes: ChangeLog, snapshot?: (doc, opts) => Promise }
 */
function createTools(deps) {
  const { workspaces, personalId, assertWritable, note = () => {}, working = () => {}, changes } = deps;

  const actorOf = (meta = {}) => ({ kind: 'agent', agent: meta.agent || 'agent', sessionId: meta.sessionId || meta.callId || 'agent' });

  /** "Bugs", "Food Cart/Bugs", or { workspace, topic } -> { ws, topic | null, name }. */
  function resolveTopic(args = {}, { mustExist = true } = {}) {
    let wsName = args.workspace ? String(args.workspace) : '';
    let topic = String(args.topic || '').trim();
    if (!wsName && topic.includes('/')) {
      const i = topic.lastIndexOf('/');
      wsName = topic.slice(0, i).trim();
      topic = topic.slice(i + 1).trim();
    }
    let candidates = [...workspaces.values()];
    if (wsName) {
      const w = wsName.toLowerCase();
      candidates = candidates.filter((ws) => ws.name.toLowerCase() === w || ws.id === wsName || (ws.projectPath && ws.projectPath.toLowerCase() === w));
      if (!candidates.length) throw new Error(`Unknown project "${wsName}". Projects: ${[...workspaces.values()].map((w2) => w2.name).join(', ')}.`);
    }
    if (!topic) throw new Error('Give a page (topic) name. Call board_topics to list them.');
    const hits = candidates.map((ws) => ({ ws, topic: ws.findTopic(topic) })).filter((h) => h.topic);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`"${topic}" exists in several projects (${hits.map((h) => h.ws.name).join(', ')}); pass "<project>/${topic}".`);
    if (mustExist) throw new Error(`No page "${topic}". Call board_topics to list pages.`);
    if (candidates.length !== 1 && !wsName) {
      const projects = candidates.filter((w) => w.id !== personalId);
      if (projects.length === 1) return { ws: projects[0], topic: null, name: topic };
      throw new Error(`Page "${topic}" does not exist yet; say which project to create it in ("<project>/${topic}"). Projects: ${candidates.map((w) => w.name).join(', ')}.`);
    }
    return { ws: candidates[0], topic: null, name: topic };
  }

  const rootOf = (ws) => ws.projectPath || ws.dir;

  function open(args, { write = false, create = false } = {}) {
    const r = resolveTopic(args, { mustExist: !create });
    let topic = r.topic;
    let created = false;
    if (write) assertWritable(r.ws);
    if (!topic) {
      topic = r.ws.createTopic(r.name, 'blank');
      created = true;
    }
    return { ws: r.ws, topic, store: r.ws.store(topic), created };
  }

  function findNode(nodes, id, topic) {
    const n = nodes.find((x) => x.id === String(id || ''));
    if (!n) throw new Error(`No card ${id} on ${topic}. Call board_read to get ids.`);
    return n;
  }

  function findGroup(nodes, ref, { optional = false } = {}) {
    if (!ref) return null;
    const r = String(ref).trim().toLowerCase();
    const groups = nodes.filter((n) => n.type === 'group' && G.visible(n));
    const g = groups.find((x) => x.id === ref) || groups.find((x) => (x.label || '').trim().toLowerCase() === r) || groups.find((x) => G.groupPath(nodes, x).toLowerCase() === r);
    if (!g && !optional) throw new Error(`No group "${ref}". Groups: ${groups.map((x) => `${x.label || '(untitled)'} (${x.id})`).join(', ') || 'none'}. board_group creates one (board_add creates missing groups too).`);
    return g || null;
  }

  function checkRev(n, rev) {
    if (rev == null) return;
    if (String(rev) !== revOf(n)) throw new Error(`Card ${n.id} was changed since you read it (rev is now ${revOf(n)}, you sent ${rev}). Read it again (board_read with geometry: true) and retry.`);
  }

  function viceFields(args, kind) {
    const v = {};
    if (C.TRACKED.includes(kind)) v.kind = kind;
    const allowed = C.STATUSES[kind];
    if (args.status != null) {
      if (!allowed) throw new Error(`status applies to ${C.TRACKED.join(', ')} cards, not ${kind}`);
      if (!allowed.includes(args.status)) throw new Error(`status for a ${kind} is one of: ${allowed.join(', ')}`);
      v.status = args.status;
    } else if (allowed && args.defaultStatus !== false) v.status = allowed[0];
    if (args.severity != null) {
      if (kind !== 'bug') throw new Error('severity applies to bugs');
      if (!C.SEVERITIES.includes(args.severity)) throw new Error(`severity is one of: ${C.SEVERITIES.join(', ')}`);
      v.severity = args.severity;
    }
    if (args.assignee != null) v.assignee = String(args.assignee).slice(0, 60);
    if (args.due != null) v.due = String(args.due).slice(0, 30);
    return v;
  }

  /** In-memory simulation of the pending ops, so later cards / links in one call see earlier ones. */
  function pendingNodes(store, ops) {
    const nodes = store.nodes.map((n) => ({ ...n }));
    for (const o of ops) {
      if (o.op === 'addNode') nodes.push({ ...o.node });
      else if (o.op === 'updateNode') {
        const i = nodes.findIndex((n) => n.id === o.id);
        if (i >= 0) nodes[i] = { ...nodes[i], ...o.patch, vice: o.patch.vice ? { ...(nodes[i].vice || {}), ...o.patch.vice } : nodes[i].vice };
      }
    }
    return nodes;
  }

  /** Grow group g (never shrink) so it wraps `cards` with padding; queues the op. */
  function growGroup(store, ops, gid) {
    const nodes = pendingNodes(store, ops);
    const g = nodes.find((n) => n.id === gid);
    const mine = ops.filter((o) => o.op === 'addNode' && o.group === gid).map((o) => nodes.find((n) => n.id === o.node.id));
    const kids = [...G.membersOf(nodes, g), ...mine.filter(Boolean)];
    if (!kids.length) return;
    const b = G.bounds(kids.map(G.box));
    const x = Math.min(g.x, b.x - G.PAD);
    const y = Math.min(g.y, b.y - G.PAD);
    const r = Math.max(g.x + g.width, b.x + b.width + G.PAD);
    const bt = Math.max(g.y + g.height, b.y + b.height + G.PAD);
    if (x !== g.x || y !== g.y || r - x !== g.width || bt - y !== g.height) ops.push({ op: 'updateNode', id: gid, patch: { x, y, width: r - x, height: bt - y } });
  }

  function newGroupOps(store, ops, { label, color: col, parent, x, y, width, height }) {
    const nodes = pendingNodes(store, ops);
    const w = width || GROUP_W;
    const h = height || 200;
    let pos;
    if (x != null && y != null) pos = { x, y };
    else if (parent) {
      const q = place(nodes, { width: w, height: h + G.LABEL, group: parent });
      pos = { x: q.x, y: q.y + G.LABEL };
    } else pos = G.freeArea(nodes, w, h);
    const node = { id: C.newId(), type: 'group', label: clip(String(label || 'Group'), 80), x: pos.x, y: pos.y, width: w, height: h };
    if (col) node.color = col;
    ops.push({ op: 'addNode', node, group: parent ? parent.id : undefined });
    if (parent) growGroup(store, ops, parent.id);
    return node;
  }

  /** One card for board_add: validates, sizes, places, queues ops. */
  function buildCard(ws, topic, store, args, ops, created) {
    const kind = String(args.kind || 'note');
    if (!ADD_KINDS.includes(kind)) throw new Error(`kind is one of: ${ADD_KINDS.join(', ')}`);
    let group = null;
    if (args.group) {
      group = findGroup(pendingNodes(store, ops), args.group, { optional: true });
      if (!group) {
        if (args.createGroup === false) findGroup(pendingNodes(store, ops), args.group); // throws the helpful error
        const parent = args.parentGroup ? findGroup(pendingNodes(store, ops), args.parentGroup) : null;
        group = newGroupOps(store, ops, { label: args.group, color: color(args.groupColor), parent });
        created.push(group);
      }
    }
    const width = num(args.width, 'width');
    const height = num(args.height, 'height');
    let node;
    if (kind === 'link') {
      const url = String(args.url || '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
      node = { type: 'link', url, width: width || 300, height: height || 160 };
    } else if (kind === 'file') {
      const p = String(args.path || args.file || '').trim();
      if (!p) throw new Error('A file card needs path (absolute, or relative to the project folder)');
      const abs = path.isAbsolute(p) ? p : path.resolve(rootOf(ws), p);
      const rel = path.relative(ws.dir, abs);
      const file = !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs.split(path.sep).join('/');
      node = { type: 'file', file, width: width || 320, height: height || (args.text ? 110 : 80), vice: {} };
      const line = num(args.line, 'line');
      if (line) node.vice.line = Math.max(1, line);
      if (args.text) node.vice.caption = clip(String(args.text), 400);
      if (!fs.existsSync(abs)) node.vice.missing = true;
    } else {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('text is required');
      node = { type: 'text', text, ...sizeForText(text, kind, { width, height }), vice: viceFields(args, kind) };
    }
    const c = color(args.color);
    if (c) node.color = c;
    if (args.sources) node.vice = { ...(node.vice || {}), sources: S.record(args.sources, rootOf(ws)) };
    if (args.commit) node.vice = { ...(node.vice || {}), commit: String(args.commit).slice(0, 64) };
    if (args.image) {
      const rel = ws.importAsset(topic, args.image);
      if (node.type === 'text' && kind !== 'note') {
        node.vice = { ...(node.vice || {}), images: [rel] };
        node.height = Math.max(node.height, 260);
      } else {
        const pos = place(pendingNodes(store, ops), { width: 360, height: 220, group });
        ops.push({ op: 'addNode', node: { id: C.newId(), type: 'file', file: rel, x: pos.x, y: pos.y, width: 360, height: 220 }, group: group && group.id });
      }
    }
    let pos;
    const x = num(args.x, 'x');
    const y = num(args.y, 'y');
    if (x != null && y != null) pos = { x, y };
    else pos = place(pendingNodes(store, ops), { width: node.width, height: node.height, group: group && pendingNodes(store, ops).find((n) => n.id === group.id) });
    node = { id: C.newId(), ...node, x: pos.x, y: pos.y };
    if (node.vice && !Object.keys(node.vice).length) delete node.vice;
    ops.push({ op: 'addNode', node, group: group && group.id });
    if (group) growGroup(store, ops, group.id);
    return { kind, node, group };
  }

  function edgeOf(nodes, refs, l) {
    const idOf = (v, name) => {
      const key = String(v == null ? '' : v);
      const id = refs.get(key) || key;
      if (!nodes.some((n) => n.id === id)) throw new Error(`Link ${name} "${key}": no such card (use a card id or a ref from this call)`);
      return id;
    };
    const edge = { fromNode: idOf(l.from, 'from'), toNode: idOf(l.to, 'to') };
    if (l.label) edge.label = clip(String(l.label), 80);
    const fs1 = side(l.fromSide, 'fromSide');
    const ts = side(l.toSide, 'toSide');
    if (fs1) edge.fromSide = fs1;
    if (ts) edge.toSide = ts;
    const c = color(l.color);
    if (c) edge.color = c;
    if (l.toEnd === 'none') edge.toEnd = 'none';
    if (l.fromEnd === 'arrow') edge.fromEnd = 'arrow';
    return edge;
  }

  /** The store ops without our bookkeeping fields. */
  const clean = (ops) => ops.map(({ group, ...o }) => o); // eslint-disable-line no-unused-vars

  const geoLine = (n) => `${n.id} @${n.x},${n.y} ${n.width}x${n.height}`;

  function layoutReport(store, ids) {
    const warn = G.warnings(store.nodes, { ids: new Set(ids) });
    return warn.length ? `\nLayout warnings:\n${warn.map((w) => `- ${w}`).join('\n')}` : '';
  }

  // ------------------------------------------------------------------ tool definitions

  const cardFields = {
    kind: { type: 'string', enum: ADD_KINDS },
    text: { type: 'string', description: 'Markdown (first line = title). For link / file cards: a caption.' },
    ref: { type: 'string', description: 'Your temporary name for this card, usable in links[] of the same call.' },
    url: { type: 'string', description: 'kind=link' },
    path: { type: 'string', description: 'kind=file: a code / doc file, absolute or relative to the project folder. Clicking the card opens it.' },
    line: { type: 'number', description: 'kind=file: line to open at.' },
    group: { type: 'string', description: 'Group label or id. A missing group is created (set createGroup: false to refuse).' },
    groupColor: { type: 'string', description: 'Color for a group created here.' },
    parentGroup: { type: 'string', description: 'Create the missing group inside this group (nesting, e.g. Economy > Loans).' },
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number', description: 'Default: fitted to the text (tables and code get wider cards).' },
    height: { type: 'number', description: 'Default: fitted to the text.' },
    color: { type: 'string', description: '1-6 / red, orange, yellow, green, cyan, purple / #rrggbb.' },
    status: { type: 'string', description: 'bug: open|fixed|wontfix; task: todo|doing|done; decision: proposed|accepted|rejected|superseded; spec: draft|review|final.' },
    severity: { type: 'string', enum: C.SEVERITIES },
    assignee: { type: 'string' },
    due: { type: 'string' },
    image: { type: 'string', description: 'Absolute path of an image to attach (copied into the board).' },
    sources: { type: 'array', items: { type: 'string' }, description: 'Source files this card documents; the card is flagged stale when they change.' },
    commit: { type: 'string', description: 'Commit sha the card was written at (shown with stale warnings).' },
  };
  const linkFields = {
    type: 'object',
    properties: {
      from: { type: 'string', description: 'Card id or a ref from this call.' },
      to: { type: 'string' },
      label: { type: 'string' },
      fromSide: { type: 'string', enum: SIDES },
      toSide: { type: 'string', enum: SIDES },
      color: { type: 'string' },
      toEnd: { type: 'string', enum: ['arrow', 'none'] },
    },
    required: ['from', 'to'],
  };
  const updateFields = {
    id: { type: 'string' },
    rev: { type: 'string', description: 'The rev from board_read (geometry: true). If the card changed since, the update is refused instead of overwriting.' },
    text: { type: 'string', description: 'New full text.' },
    append: { type: 'string', description: 'Text added below the current text.' },
    kind: { type: 'string', enum: TEXT_KINDS, description: 'Turn a text card into another kind.' },
    status: { type: 'string' },
    severity: { type: 'string', enum: C.SEVERITIES },
    assignee: { type: 'string' },
    due: { type: 'string' },
    group: { type: 'string', description: 'Move into this group (label or id); it grows to fit.' },
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number' },
    height: { type: 'number' },
    fitText: { type: 'boolean', description: 'Resize the card to fit its text.' },
    color: { type: 'string', description: 'Color, or "none".' },
    label: { type: 'string', description: 'Group label.' },
    url: { type: 'string' },
    path: { type: 'string' },
    line: { type: 'number' },
    comment: { type: 'string', description: 'Add a comment to the card (shown to people; replies to their comments).' },
    sources: { type: 'array', items: { type: 'string' } },
    commit: { type: 'string' },
    refreshSources: { type: 'boolean', description: 'Mark the card up to date with its source files again.' },
  };

  const TOOLS = [
    {
      name: 'topics',
      description: 'List Board projects and their pages (design boards, bug lists, task lists, docs) with card / open bug / open task counts.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'read',
      description:
        'Read one page. Default: an outline (groups, cards with id, kind, status, text, comments; links; image paths you can open). geometry: true adds x/y/size/color/rev per card and layout warnings (overlaps, cards crossing group borders, text that overflows its card). format: "json" gives nodes and edges; "markdown" a document.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Page name, or "<project>/<page>".' },
          geometry: { type: 'boolean' },
          format: { type: 'string', enum: ['outline', 'json', 'markdown'] },
          group: { type: 'string', description: 'Only this group (label or id), including nested groups.' },
          kinds: { type: 'array', items: { type: 'string', enum: C.KINDS } },
          status: { type: 'array', items: { type: 'string' } },
          unseen: { type: 'boolean', description: 'Only cards AI agents changed that the user has not looked at yet.' },
          since: { type: 'number', description: 'Only cards changed after this time (epoch ms).' },
          stale: { type: 'boolean', description: 'Only cards whose source files changed since they were written.' },
          archived: { type: 'boolean', description: 'Include archived cards.' },
          full: { type: 'boolean', description: 'Full card text (default: first 280 characters).' },
          images: { type: 'boolean', description: 'Also return up to 6 screenshots inline (if you cannot open files).' },
        },
        required: ['topic'],
      },
    },
    {
      name: 'search',
      description: 'Search card text across all boards. Optional kind / status filters.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' }, kind: { type: 'string', enum: C.KINDS }, status: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'add',
      description:
        'Add cards to a page (the page is created if missing): note, bug, task, decision (ADR), spec (Markdown, first line = title; checklists with "- [ ]"), link, or file (a code/doc file that opens on click). Sized to fit their text and placed automatically (or at x/y), optionally in a group — a missing group is created and groups grow to fit. Several at once with cards[]; give cards a ref and connect them in the same call with links[].',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          cards: { type: 'array', maxItems: MAX_BATCH, items: { type: 'object', properties: cardFields } },
          links: { type: 'array', maxItems: 100, items: linkFields },
          ...cardFields,
        },
        required: ['topic'],
      },
    },
    {
      name: 'update',
      description:
        'Change cards: text (replace / append), kind, status, severity, assignee, due, color, position / size, group membership, comments, source files. One card (id + fields) or many (cards[]). Pass rev from board_read to avoid overwriting a change the user made meanwhile. Never deletes (see board_archive).',
      inputSchema: {
        type: 'object',
        properties: { topic: { type: 'string' }, cards: { type: 'array', maxItems: MAX_BATCH, items: { type: 'object', properties: updateFields, required: ['id'] } }, ...updateFields },
        required: ['topic'],
      },
    },
    {
      name: 'link',
      description: 'Draw arrows between cards (one, or many with links[]), with label, color and the sides they leave / enter. unlink: link ids to remove.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          links: { type: 'array', maxItems: 100, items: linkFields },
          ...linkFields.properties,
          unlink: { type: 'array', items: { type: 'string' }, description: 'Link ids (from board_read) to remove.' },
        },
        required: ['topic'],
      },
    },
    {
      name: 'group',
      description:
        'Create or change groups (sections/columns on the canvas): label, color, nested inside another group (parent), position and size. fit: true wraps a group around its cards. Several with groups[].',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          groups: { type: 'array', maxItems: 30, items: { type: 'object' } },
          id: { type: 'string', description: 'Existing group (id or label) to change; omit to create.' },
          label: { type: 'string' },
          color: { type: 'string' },
          parent: { type: 'string', description: 'Put the new group inside this group.' },
          x: { type: 'number' },
          y: { type: 'number' },
          width: { type: 'number' },
          height: { type: 'number' },
          fit: { type: 'boolean', description: 'Wrap the group around its content.' },
        },
        required: ['topic'],
      },
    },
    {
      name: 'layout',
      description:
        'Move and resize cards and groups (a group carries its cards along), auto-arrange a group (grid, columns, row, column), and fit groups to their content. Returns the new geometry and layout warnings.',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          moves: {
            type: 'array',
            maxItems: 100,
            items: { type: 'object', properties: { id: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, dx: { type: 'number' }, dy: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' }, fitText: { type: 'boolean' } }, required: ['id'] },
          },
          arrange: {
            type: 'object',
            properties: { group: { type: 'string' }, mode: { type: 'string', enum: ['grid', 'columns', 'row', 'column'] }, columns: { type: 'number' }, gap: { type: 'number' }, order: { type: 'string', enum: ['position', 'title'] } },
            required: ['group'],
          },
          fit: { type: 'array', items: { type: 'string' }, description: 'Group ids / labels to fit to their content, or ["all"].' },
          pushApart: { type: 'boolean', description: 'Move neighbour groups out of the way when a group grows (default true).' },
        },
        required: ['topic'],
      },
    },
    {
      name: 'archive',
      description: 'Archive cards (hidden from the board, restorable by you or the user; the user can delete them for good). restore: true brings them back. Archiving a group archives its cards too.',
      inputSchema: {
        type: 'object',
        properties: { topic: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, restore: { type: 'boolean' } },
        required: ['topic', 'ids'],
      },
    },
    {
      name: 'undo',
      description: 'Undo your own latest changes on a page (default 1 step). Only your session\'s changes; the user\'s are never touched.',
      inputSchema: { type: 'object', properties: { topic: { type: 'string' }, steps: { type: 'number' } }, required: ['topic'] },
    },
    {
      name: 'snapshot',
      description:
        'A PNG picture of a page (or one group / some cards) as laid out: cards, text, tables, images, arrows, with overflowing cards marked. Use it to check how the board looks to the user.',
      inputSchema: {
        type: 'object',
        properties: { topic: { type: 'string' }, group: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, theme: { type: 'string', enum: ['dark', 'light'] }, maxWidth: { type: 'number' } },
        required: ['topic'],
      },
    },
    {
      name: 'export',
      description: 'A page as a Markdown document (groups become headings, cards sections; for Discord, changelogs, docs). path: also write it to that .md file.',
      inputSchema: { type: 'object', properties: { topic: { type: 'string' }, path: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['topic'] },
    },
    {
      name: 'changes',
      description:
        'What the user changed or commented on the boards since a cursor (start with no cursor; pass the returned cursor next time). wait: seconds to wait for the next change (max 300) — use it to follow the user while they work.',
      inputSchema: { type: 'object', properties: { topic: { type: 'string', description: 'Only this page.' }, cursor: { type: 'number' }, wait: { type: 'number' } } },
    },
    {
      name: 'working',
      description: 'Show the user which cards you are working on right now (a live "AI working" badge), with an optional note. on: false clears it; it also clears by itself after 2 minutes.',
      inputSchema: {
        type: 'object',
        properties: { topic: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } }, group: { type: 'string' }, note: { type: 'string' }, on: { type: 'boolean' } },
        required: ['topic'],
      },
    },
  ];

  // ------------------------------------------------------------------ implementations

  const tools = {
    topics() {
      const lines = [];
      for (const ws of workspaces.values()) {
        const topics = ws.topics();
        lines.push(`${ws.name}${ws.projectPath ? ` (${ws.projectPath})` : ''}: ${topics.length ? '' : 'no pages yet'}`);
        for (const t of topics) lines.push(`- ${t.name}: ${t.text}${t.error ? ` (unreadable: ${t.error})` : ''}`);
      }
      return lines.join('\n');
    },

    read(args = {}) {
      const { ws, topic } = resolveTopic(args);
      const store = ws.store(topic);
      const group = args.group ? findGroup(store.nodes, args.group) : null;
      const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds : null;
      const statuses = Array.isArray(args.status) && args.status.length ? args.status : null;
      if (args.format === 'markdown') return toMarkdown(store, { title: topic });
      if (args.format === 'json') {
        const keep = new Set(group ? [group.id, ...G.membersOf(store.nodes, group).map((n) => n.id)] : store.nodes.map((n) => n.id));
        const nodes = store.nodes
          .filter((n) => keep.has(n.id) && (args.archived || G.visible(n)) && (!kinds || kinds.includes(C.kindOf(n))))
          .map((n) => ({ ...n, kind: C.kindOf(n), rev: revOf(n) }));
        const ids = new Set(nodes.map((n) => n.id));
        const edges = store.edges.filter((e) => ids.has(e.fromNode) || ids.has(e.toNode));
        return JSON.stringify({ page: `${ws.name}/${topic}`, file: path.join(ws.dir, `${topic}.canvas`), nodes, edges, warnings: G.warnings(store.nodes, { ids }) }, null, 1);
      }
      const stale = S.staleMap(store.nodes, rootOf(ws));
      const text = outline(store, {
        dir: ws.dir,
        name: `${ws.name} / ${topic}`,
        file: path.join(ws.dir, `${topic}.canvas`),
        full: !!args.full,
        kinds,
        statuses,
        geometry: !!args.geometry,
        archived: !!args.archived,
        unseen: !!args.unseen,
        since: Number(args.since) || null,
        group,
        stale,
        staleOnly: !!args.stale,
      });
      if (!args.images) return text;
      const rels = [];
      for (const n of [...store.nodes].sort((a, b) => a.y - b.y || a.x - b.x)) {
        if (!G.visible(n)) continue;
        const k = C.kindOf(n);
        if (kinds && !kinds.includes(k)) continue;
        if (statuses && !statuses.includes((n.vice || {}).status)) continue;
        if (k === 'image') rels.push(n.file);
        for (const p of n.vice && Array.isArray(n.vice.images) ? n.vice.images : []) rels.push(p);
      }
      const content = [{ type: 'text', text }];
      let skipped = 0;
      for (const rel of rels) {
        if (content.length > MAX_INLINE_IMAGES * 2) {
          skipped++;
          continue;
        }
        try {
          const abs = ws.resolveAsset(rel);
          const ext = path.extname(abs).slice(1).toLowerCase();
          if (!MIME[ext] || fs.statSync(abs).size > MAX_INLINE_IMAGE_BYTES) {
            skipped++;
            continue;
          }
          content.push({ type: 'text', text: `Image ${rel}:` }, { type: 'image', data: fs.readFileSync(abs).toString('base64'), mimeType: MIME[ext] });
        } catch {
          skipped++;
        }
      }
      if (skipped) content.push({ type: 'text', text: `${skipped} more image(s) not inlined (too many or too large); open them by path.` });
      return { content };
    },

    search(args = {}) {
      const q = String(args.query || '').trim().toLowerCase();
      if (q.length < 2) throw new Error('query needs at least 2 characters');
      const out = [];
      for (const ws of workspaces.values()) {
        for (const t of ws.topicNames()) {
          const store = ws.store(t);
          for (const n of store.nodes) {
            if (n.type === 'group' || !G.visible(n)) continue;
            const k = C.kindOf(n);
            if (args.kind && k !== args.kind) continue;
            if (args.status && (n.vice || {}).status !== args.status) continue;
            const comments = (n.vice && Array.isArray(n.vice.comments) ? n.vice.comments : []).map((c) => c.text).join(' ');
            const hay = `${n.text || ''} ${n.url || ''} ${n.file || ''} ${comments}`.toLowerCase();
            if (!hay.includes(q)) continue;
            out.push(`- ${ws.name}/${t} ${n.id} [${k}${(n.vice || {}).status ? ' ' + n.vice.status : ''}]: ${clip(oneLine(n.text || n.url || n.file), 160)}`);
            if (out.length >= 50) break;
          }
        }
      }
      return out.length ? out.join('\n') : 'No matches.';
    },

    add(args = {}, meta = {}) {
      const items = Array.isArray(args.cards) ? args.cards : args.kind || args.text ? [args] : [];
      const links = list(args.links);
      if (!items.length && !links.length) throw new Error('Nothing to add: give kind + text, or cards[] / links[]');
      if (items.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} cards per call`);
      const { ws, topic, store, created } = open(args, { write: true, create: true });
      const ops = [];
      const added = [];
      const groupsMade = [];
      const refs = new Map();
      for (const card of items) {
        const one = buildCard(ws, topic, store, { ...card, topic: undefined }, ops, groupsMade);
        if (card.ref != null) refs.set(String(card.ref), one.node.id);
        added.push(one);
      }
      for (const l of links) ops.push({ op: 'addEdge', edge: edgeOf(pendingNodes(store, ops), refs, l) });
      pushNeighbours(store, ops, new Set([...added.filter((a) => a.group).map((a) => a.group.id), ...groupsMade.map((g) => g.id)]));
      const label = added.length > 1 ? `Add ${added.length} cards` : added.length ? `Add ${added[0].kind}` : `Add ${links.length} link${links.length === 1 ? '' : 's'}`;
      const res = store.apply(clean(ops), actorOf(meta), { label });
      for (const a of added) note(ws, topic, meta, `Added ${a.kind}`, C.titleOf(a.node));
      for (const g of groupsMade) note(ws, topic, meta, 'Added group', g.label);
      if (links.length) note(ws, topic, meta, `Linked ${links.length} pair${links.length === 1 ? '' : 's'}`, '');
      const edgeIds = res.results.filter((r, i) => clean(ops)[i].op === 'addEdge');
      const lines = [`${added.length ? `Added ${added.length} card${added.length === 1 ? '' : 's'}` : 'Added'}${links.length ? ` and ${links.length} link${links.length === 1 ? '' : 's'}` : ''} to ${ws.name}/${topic}${created ? ' (new page)' : ''}:`];
      for (const g of groupsMade) lines.push(`- new group ${g.id} "${g.label}"`);
      for (const a of added) {
        const n = store.node(a.node.id);
        lines.push(`- ${a.kind} ${geoLine(n)}${a.group ? ` in "${a.group.label}"` : ''}: ${clip(C.titleOf(n), 70)}`);
      }
      if (edgeIds.length) lines.push(`- links: ${edgeIds.join(', ')}`);
      return lines.join('\n') + layoutReport(store, added.map((a) => a.node.id));
    },

    update(args = {}, meta = {}) {
      const items = Array.isArray(args.cards) ? args.cards : [args];
      if (!items.length) throw new Error('cards is empty');
      if (items.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} cards per call`);
      const { ws, topic, store } = open(args, { write: true });
      const ops = [];
      const report = [];
      const touched = [];
      const grown = new Set(); // groups that grew: their neighbours move away
      for (const it of items) {
        const nodes = pendingNodes(store, ops);
        const n = findNode(nodes, it.id, topic);
        checkRev(store.node(n.id) || n, it.rev);
        const kind = C.kindOf(n);
        const patch = {};
        const vice = {};
        const changes = [];
        if (it.text != null || it.append != null) {
          if (n.type !== 'text') throw new Error(`A ${kind} card has no text`);
          patch.text = it.text != null ? String(it.text) : `${n.text || ''}\n\n${String(it.append)}`.trim();
          changes.push('text');
        }
        let newKind = kind;
        if (it.kind != null && it.kind !== kind) {
          if (n.type !== 'text' || !TEXT_KINDS.includes(it.kind)) throw new Error(`Only text cards change kind (to ${TEXT_KINDS.join(', ')})`);
          newKind = it.kind;
          vice.kind = C.TRACKED.includes(newKind) ? newKind : null;
          vice.status = C.STATUSES[newKind] ? C.STATUSES[newKind][0] : null;
          if (newKind !== 'bug') vice.severity = null;
          changes.push(`kind ${newKind}`);
        }
        const vf = {};
        for (const k of ['status', 'severity', 'assignee', 'due']) if (it[k] != null) vf[k] = it[k];
        if (Object.keys(vf).length) {
          const fields = viceFields({ ...vf, defaultStatus: false }, newKind);
          delete fields.kind;
          Object.assign(vice, fields);
          changes.push(...Object.keys(vf).map((k) => `${k} ${vf[k]}`));
        }
        const c = color(it.color);
        if (c !== undefined) {
          patch.color = c;
          changes.push(`color ${c || 'none'}`);
        }
        if (it.label != null) {
          if (n.type !== 'group') throw new Error('label applies to groups');
          patch.label = clip(String(it.label), 80);
          changes.push('label');
        }
        if (it.url != null) {
          if (n.type !== 'link') throw new Error('url applies to link cards');
          if (!/^https?:\/\//i.test(String(it.url))) throw new Error('url must start with http:// or https://');
          patch.url = String(it.url);
          changes.push('url');
        }
        if (it.path != null || it.line != null) {
          if (kind !== 'file') throw new Error('path / line apply to file cards');
          if (it.path != null) {
            const abs = path.isAbsolute(it.path) ? it.path : path.resolve(rootOf(ws), it.path);
            const rel = path.relative(ws.dir, abs);
            patch.file = !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs.split(path.sep).join('/');
          }
          if (it.line != null) vice.line = Math.max(1, num(it.line, 'line'));
          changes.push('file');
        }
        if (it.comment) {
          const list2 = n.vice && Array.isArray(n.vice.comments) ? n.vice.comments : [];
          const by = actorOf(meta);
          vice.comments = [...list2, { id: C.newId().slice(0, 8), by: { kind: 'agent', agent: by.agent }, text: clip(String(it.comment), 2000), at: Date.now() }].slice(-50);
          changes.push('comment');
        }
        if (it.sources) {
          vice.sources = S.record(it.sources, rootOf(ws));
          changes.push('sources');
        } else if (it.refreshSources && n.vice && Array.isArray(n.vice.sources)) {
          vice.sources = S.record(n.vice.sources.map((s) => s.path), rootOf(ws));
          changes.push('sources refreshed');
        }
        if (it.commit) vice.commit = String(it.commit).slice(0, 64);
        if (Object.keys(vice).length) patch.vice = vice;
        // geometry
        const geo = {};
        for (const k of ['width', 'height']) if (it[k] != null) geo[k] = Math.max(40, num(it[k], k));
        if (it.fitText && n.type === 'text') Object.assign(geo, sizeForText(patch.text != null ? patch.text : n.text, newKind, { width: geo.width || n.width, widen: it.width == null }));
        if (Object.keys(patch).length) ops.push({ op: 'updateNode', id: n.id, patch });
        if (Object.keys(geo).length) {
          const owner = C.groupOf({ nodes: pendingNodes(store, ops) }, n);
          ops.push({ op: 'updateNode', id: n.id, patch: geo });
          if (owner && n.type !== 'group') {
            growGroupFor(store, ops, owner.id, n.id);
            grown.add(owner.id);
          }
          changes.push(`size ${geo.width || n.width}x${geo.height || n.height}`);
        }
        if (it.x != null || it.y != null) {
          const cur = pendingNodes(store, ops).find((x) => x.id === n.id);
          ops.push(...G.moveOps(pendingNodes(store, ops), cur, { x: it.x != null ? num(it.x, 'x') : cur.x, y: it.y != null ? num(it.y, 'y') : cur.y }));
          changes.push('moved');
        }
        if (it.group) {
          const g = findGroup(pendingNodes(store, ops), it.group);
          const cur = pendingNodes(store, ops).find((x) => x.id === n.id);
          const others = pendingNodes(store, ops).filter((x) => x.id !== n.id);
          const pos = place(others, { width: cur.width, height: cur.height, group: g });
          ops.push(...G.moveOps(pendingNodes(store, ops), cur, { x: pos.x, y: pos.y }));
          growGroupFor(store, ops, g.id, n.id);
          grown.add(g.id);
          changes.push(`moved to ${g.label}`);
        }
        if (!changes.length) throw new Error(`Nothing to change on ${n.id}`);
        touched.push(n.id);
        report.push(`${n.id}: ${changes.join(', ')}`);
      }
      pushNeighbours(store, ops, grown);
      const realOps = clean(ops);
      store.apply(realOps, actorOf(meta), { label: items.length > 1 ? `Update ${items.length} cards` : 'Update card' });
      for (const line of report) note(ws, topic, meta, 'Updated', line);
      const geoInfo = touched.map((id) => store.node(id)).filter(Boolean).map((n) => `  ${geoLine(n)} rev ${revOf(n)}`);
      return `Updated ${report.length} card${report.length === 1 ? '' : 's'}:\n${report.map((r) => `- ${r}`).join('\n')}\nNow:\n${geoInfo.join('\n')}` + layoutReport(store, touched);
    },

    link(args = {}, meta = {}) {
      const { ws, topic, store } = open(args, { write: true });
      const links = Array.isArray(args.links) ? args.links : args.from != null || args.to != null ? [args] : [];
      const unlink = list(args.unlink).map(String);
      if (!links.length && !unlink.length) throw new Error('Give from + to, links[], or unlink[]');
      const ops = [];
      for (const l of links) ops.push({ op: 'addEdge', edge: edgeOf(store.nodes, new Map(), l) });
      if (unlink.length) {
        for (const id of unlink) if (!store.edges.some((e) => e.id === id)) throw new Error(`No link ${id} on ${topic}`);
        ops.push({ op: 'removeEdges', ids: unlink });
      }
      const r = store.apply(ops, actorOf(meta), { label: links.length ? 'Link cards' : 'Remove links' });
      for (const l of links) note(ws, topic, meta, 'Linked cards', `${clip(C.titleOf(store.node(l.from) || {}), 40)} → ${clip(C.titleOf(store.node(l.to) || {}), 40)}`);
      if (unlink.length) note(ws, topic, meta, `Removed ${unlink.length} link${unlink.length === 1 ? '' : 's'}`, '');
      const ids = r.results.slice(0, links.length);
      return [links.length ? `Linked ${links.length}: ${ids.join(', ')}` : '', unlink.length ? `Removed ${unlink.length} link(s).` : ''].filter(Boolean).join('\n');
    },

    group(args = {}, meta = {}) {
      const { ws, topic, store } = open(args, { write: true, create: true });
      const items = Array.isArray(args.groups) ? args.groups : [args];
      const ops = [];
      const out = [];
      for (const it of items) {
        const nodes = pendingNodes(store, ops);
        if (it.id) {
          const g = findGroup(nodes, it.id);
          const patch = {};
          if (it.label != null) patch.label = clip(String(it.label), 80);
          const c = color(it.color);
          if (c !== undefined) patch.color = c;
          if (it.width != null) patch.width = Math.max(100, num(it.width, 'width'));
          if (it.height != null) patch.height = Math.max(80, num(it.height, 'height'));
          if (Object.keys(patch).length) ops.push({ op: 'updateNode', id: g.id, patch });
          if (it.x != null || it.y != null) ops.push(...G.moveOps(pendingNodes(store, ops), { ...g, ...patch }, { x: it.x != null ? num(it.x, 'x') : g.x, y: it.y != null ? num(it.y, 'y') : g.y }));
          if (it.fit) {
            const cur = pendingNodes(store, ops).find((n) => n.id === g.id);
            const fp = G.fitPatch(pendingNodes(store, ops), cur);
            if (fp) ops.push({ op: 'updateNode', id: g.id, patch: fp });
          }
          if (!ops.length) throw new Error(`Nothing to change on group ${g.id}`);
          out.push(g.id);
        } else {
          if (!it.label) throw new Error('A new group needs a label (or pass id to change an existing one)');
          const existing = findGroup(nodes, it.label, { optional: true });
          if (existing) throw new Error(`A group "${it.label}" already exists (${existing.id}); pass id to change it`);
          const parent = it.parent ? findGroup(nodes, it.parent) : null;
          const g = newGroupOps(store, ops, {
            label: it.label,
            color: color(it.color) || undefined,
            parent,
            x: num(it.x, 'x'),
            y: num(it.y, 'y'),
            width: num(it.width, 'width'),
            height: num(it.height, 'height'),
          });
          out.push(g.id);
        }
      }
      pushNeighbours(store, ops, new Set(out));
      store.apply(clean(ops), actorOf(meta), { label: items.length > 1 ? `Groups` : 'Group' });
      for (const id of out) note(ws, topic, meta, 'Group', (store.node(id) || {}).label || id);
      return `Groups:\n${out.map((id) => store.node(id)).filter(Boolean).map((g) => `- ${g.id} "${g.label || ''}" @${g.x},${g.y} ${g.width}x${g.height}`).join('\n')}` + layoutReport(store, out);
    },

    layout(args = {}, meta = {}) {
      const { ws, topic, store } = open(args, { write: true });
      const ops = [];
      const touched = new Set();
      const grown = new Set();
      // who belongs to which group is decided once, from the board as it was before this call
      const before = store.nodes;
      const membersAtStart = new Map(before.filter((g) => g.type === 'group').map((g) => [g.id, G.membersOf(before, g).map((x) => x.id)]));
      for (const m of list(args.moves)) {
        const nodes = pendingNodes(store, ops);
        const n = findNode(nodes, m.id, topic);
        const geo = {};
        if (m.width != null) geo.width = Math.max(40, num(m.width, 'width'));
        if (m.height != null) geo.height = Math.max(40, num(m.height, 'height'));
        if (m.fitText && n.type === 'text') Object.assign(geo, sizeForText(n.text, C.kindOf(n), { width: geo.width || n.width, widen: m.width == null }));
        if (Object.keys(geo).length) {
          const owner = n.type !== 'group' ? C.groupOf({ nodes }, n) : null;
          ops.push({ op: 'updateNode', id: n.id, patch: geo });
          if (owner) {
            growGroupFor(store, ops, owner.id, n.id);
            grown.add(owner.id);
          }
          if (n.type === 'group') grown.add(n.id);
        }
        const moved = G.moveOps(pendingNodes(store, ops), pendingNodes(store, ops).find((x) => x.id === n.id), { x: num(m.x, 'x'), y: num(m.y, 'y'), dx: num(m.dx, 'dx'), dy: num(m.dy, 'dy') }, membersAtStart.get(n.id) || null);
        ops.push(...moved);
        touched.add(n.id);
      }
      if (args.arrange) {
        const nodes = pendingNodes(store, ops);
        const g = findGroup(nodes, args.arrange.group);
        const a = G.arrangeOps(nodes, g, { mode: args.arrange.mode, columns: args.arrange.columns, gap: num(args.arrange.gap, 'gap') ?? GAP, order: args.arrange.order });
        ops.push(...a);
        touched.add(g.id);
        grown.add(g.id);
        for (const o of a) touched.add(o.id);
      }
      const fit = list(args.fit);
      if (fit.length) {
        const nodes0 = pendingNodes(store, ops);
        const targets = fit.includes('all') ? nodes0.filter((n) => n.type === 'group' && G.visible(n)) : fit.map((f) => findGroup(nodes0, f));
        // innermost first, so outer groups wrap the fitted inner ones
        targets.sort((a, b) => a.width * a.height - b.width * b.height);
        for (const g of targets) {
          const cur = pendingNodes(store, ops).find((n) => n.id === g.id);
          const fp = G.fitPatch(pendingNodes(store, ops), cur);
          if (fp) ops.push({ op: 'updateNode', id: g.id, patch: fp });
          touched.add(g.id);
          grown.add(g.id);
        }
      }
      if (args.pushApart !== false) pushNeighbours(store, ops, grown, touched);
      if (!ops.length) return 'Nothing changed (already there).' + layoutReport(store, [...touched]);
      store.apply(ops, actorOf(meta), { label: 'Layout' });
      note(ws, topic, meta, 'Rearranged', `${touched.size} item${touched.size === 1 ? '' : 's'}`);
      const now = [...touched].map((id) => store.node(id)).filter(Boolean).map((n) => `- ${geoLine(n)}${n.type === 'group' ? ` (group "${n.label || ''}")` : ''}`);
      return `Layout updated:\n${now.join('\n')}` + layoutReport(store, [...touched]);
    },

    archive(args = {}, meta = {}) {
      const { ws, topic, store } = open(args, { write: true });
      const ids = list(args.ids).map(String);
      if (!ids.length) throw new Error('ids is empty');
      const all = new Set();
      for (const id of ids) {
        const n = findNode(store.nodes, id, topic);
        all.add(n.id);
        if (n.type === 'group') for (const m of G.membersOf(store.nodes.map((x) => ({ ...x, vice: { ...(x.vice || {}), archived: false } })), n)) all.add(m.id);
      }
      const restore = !!args.restore;
      const ops = [...all].map((id) => ({ op: 'updateNode', id, patch: { vice: restore ? { archived: null, archivedAt: null } : { archived: true, archivedAt: Date.now() } } }));
      store.apply(ops, actorOf(meta), { label: restore ? 'Restore cards' : 'Archive cards' });
      note(ws, topic, meta, restore ? 'Restored' : 'Archived', `${all.size} card${all.size === 1 ? '' : 's'}`);
      return `${restore ? 'Restored' : 'Archived'} ${all.size} card${all.size === 1 ? '' : 's'}: ${[...all].join(', ')}.${restore ? '' : ' The user can restore them or delete them for good from the page menu; board_archive with restore: true brings them back.'}`;
    },

    undo(args = {}, meta = {}) {
      const { ws, topic, store } = open(args, { write: true });
      const steps = Math.max(1, Math.min(50, num(args.steps, 'steps') || 1));
      const a = actorOf(meta);
      let n = 0;
      while (n < steps && store.undo({ kind: 'agent', sessionId: a.sessionId })) n++;
      if (n) note(ws, topic, meta, 'Undid', `${n} change${n === 1 ? '' : 's'}`);
      return n ? `Undid ${n} of your change${n === 1 ? '' : 's'} on ${ws.name}/${topic}.` : 'Nothing of yours to undo on this page (only changes from this session can be undone).';
    },

    async snapshot(args = {}) {
      const { ws, topic } = resolveTopic(args);
      const store = ws.store(topic);
      if (!deps.snapshot) throw new Error('Snapshots are not available in this version of Board.');
      const group = args.group ? findGroup(store.nodes, args.group) : null;
      const ids = list(args.ids).map(String);
      for (const id of ids) findNode(store.nodes, id, topic);
      const r = await deps.snapshot(
        { nodes: store.nodes, edges: store.edges },
        { dir: ws.dir, groupId: group ? group.id : undefined, ids: ids.length ? ids : undefined, theme: args.theme === 'light' ? 'light' : 'dark', maxWidth: Math.max(400, Math.min(4000, num(args.maxWidth, 'maxWidth') || 2000)) }
      );
      const head = `${ws.name}/${topic}${group ? ` › ${group.label || group.id}` : ''}: ${r.width}x${r.height}px at ${Math.round(r.scale * 100)}% (a layout preview; fonts may differ slightly from the app).`;
      const warn = r.warnings && r.warnings.length ? `\nWarnings:\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : '';
      return { content: [{ type: 'text', text: head + warn }, { type: 'image', data: r.png.toString('base64'), mimeType: 'image/png' }] };
    },

    export(args = {}) {
      const { ws, topic } = resolveTopic(args);
      const store = ws.store(topic);
      const md = toMarkdown(store, { title: topic, assetLink: (rel) => (path.isAbsolute(rel) ? rel : path.join(ws.dir, rel)).split(path.sep).join('/') });
      if (!args.path) return md;
      const out = String(args.path);
      if (!path.isAbsolute(out) || !/\.(md|markdown|txt)$/i.test(out)) throw new Error('path must be an absolute .md file path');
      if (fs.existsSync(out) && !args.overwrite) throw new Error(`${out} exists; pass overwrite: true to replace it`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, md);
      return `Wrote ${md.length} characters to ${out}.`;
    },

    async changes(args = {}) {
      let filter = {};
      if (args.topic) {
        const { ws, topic } = resolveTopic(args);
        filter = { workspaceId: ws.id, topic };
      }
      const cursor = Number(args.cursor) || 0;
      const waitMs = Math.max(0, Math.min(300, Number(args.wait) || 0)) * 1000;
      let items = cursor ? await changes.wait(cursor, waitMs, filter) : changes.since(0, filter).slice(-20);
      if (!cursor && !items.length && waitMs) items = await changes.wait(changes.cursor, waitMs, filter);
      const next = Math.max(changes.cursor, cursor);
      if (!items.length) return `No changes by the user${waitMs ? ` in ${waitMs / 1000}s` : ''}. cursor: ${next}`;
      const lines = items.map((c) => {
        const ws = workspaces.get(c.workspaceId);
        const titles = ws
          ? c.ids
              .slice(0, 6)
              .map((id) => {
                const n = ws.store(c.topic).node(id);
                return n ? `${id} "${clip(C.titleOf(n), 40)}"` : `${id} (removed)`;
              })
              .join(', ')
          : '';
        return `- ${new Date(c.at).toISOString().slice(11, 19)} ${c.workspace}/${c.topic}: ${c.label}${titles ? ` — ${titles}` : ''}`;
      });
      return `${lines.join('\n')}\ncursor: ${next}`;
    },

    working(args = {}, meta = {}) {
      const { ws, topic, store } = open(args);
      const ids = list(args.ids).map(String);
      if (args.group) {
        const g = findGroup(store.nodes, args.group);
        ids.push(g.id);
      }
      for (const id of ids) findNode(store.nodes, id, topic);
      const on = args.on !== false;
      working(ws, topic, ids, on, meta, args.note ? clip(String(args.note), 120) : '');
      return on ? `Showing "working" on ${ids.length || 'the page'}${ids.length ? ` card${ids.length === 1 ? '' : 's'}` : ''}.` : 'Cleared.';
    },
  };

  /** Groups that grew or moved: overlapping neighbour groups move away (right / down) with their cards. */
  function pushNeighbours(store, ops, gids, touched = null) {
    for (const gid of gids) {
      const push = G.pushApartOps(pendingNodes(store, ops), gid, undefined, store.nodes);
      ops.push(...push);
      if (touched) for (const o of push) if (pendingNodes(store, []).find((n) => n.id === o.id && n.type === 'group')) touched.add(o.id);
    }
  }

  /** Like growGroup, for a card moved into a group by update. */
  function growGroupFor(store, ops, gid, id) {
    const nodes = pendingNodes(store, ops);
    const g = nodes.find((n) => n.id === gid);
    const n = nodes.find((x) => x.id === id);
    const kids = [...G.membersOf(nodes, g), n];
    const b = G.bounds(kids.map(G.box));
    const x = Math.min(g.x, b.x - G.PAD);
    const y = Math.min(g.y, b.y - G.PAD);
    const r = Math.max(g.x + g.width, b.x + b.width + G.PAD);
    const bt = Math.max(g.y + g.height, b.y + b.height + G.PAD);
    if (x !== g.x || y !== g.y || r - x !== g.width || bt - y !== g.height) ops.push({ op: 'updateNode', id: gid, patch: { x, y, width: r - x, height: bt - y } });
  }

  return { TOOLS, tools, resolveTopic };
}

module.exports = { createTools, MAX_BATCH };
