'use strict';
// backend.js with mocked `vice` / `electron`, real files in a temp folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-board-backend-'));
const project = path.join(root, 'Food Cart');
fs.mkdirSync(project, { recursive: true });
const shot = path.join(root, 'shot.png');
fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

const handlers = {};
const sent = [];
const cards = new Map();
const exportsMap = {};
const listeners = {};
const storage = {};
const calls = [];
const vice = {
  moduleId: 'board',
  dataDir: path.join(root, 'data'),
  ui: { send: (ch, p) => sent.push([ch, p]), open: async () => {}, isOpen: () => false },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  activity: {
    show: async (c) => cards.set(c.id, c),
    update: async (id, p) => cards.has(id) && cards.set(id, { ...cards.get(id), ...p }),
    close: async (id) => cards.delete(id),
  },
  exports: { handle: (n, fn) => (exportsMap[n] = fn) },
  modules: { isAvailable: (id) => id === 'agent-tools', call: async (...a) => (calls.push(a), { registered: [], rejected: [] }) },
  on: (ev, cb) => ((listeners[ev] = listeners[ev] || []).push(cb), () => {}),
  log: () => {},
};
const electron = {
  ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
  dialog: { showOpenDialog: async () => ({ canceled: true }) },
  shell: { openPath: async () => '', showItemInFolder: () => {}, openExternal: async () => {} },
  app: { on: () => {} },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};

const backend = require('../backend');
const call = (m, ...a) => handlers.api({}, m, ...a);
const tool = (name, args, meta = { agent: 'claude', sessionId: 'sess-1', callId: 'c' + Math.random() }) => exportsMap[`tool:${name}`]({ from: 'agent-tools' }, args, meta);

test('registers the agent tools with Agent Tools', () => {
  const reg = calls.find((c) => c[0] === 'agent-tools' && c[1] === 'registerTools');
  assert.ok(reg);
  assert.deepEqual(reg[2][0].map((t) => t.name), ['topics', 'read', 'search', 'add', 'update', 'link', 'group', 'layout', 'archive', 'undo', 'snapshot', 'export', 'changes', 'working']);
  for (const t of backend.TOOLS) assert.ok(t.description.length < 520, `${t.name} description stays short`);
});

let wsId;
test('UI: add a project workspace, create a GDD topic from the template, open it', async () => {
  await assert.rejects(call('addWorkspacePath', ''), /absolute path/);
  await assert.rejects(call('addWorkspacePath', 'relative/dir'), /absolute path/);
  await assert.rejects(call('addWorkspacePath', path.join(root, 'nope')), /Folder not found/);
  const { workspace } = await call('addWorkspacePath', project);
  wsId = workspace.id;
  assert.equal(workspace.dir, path.join(project, 'vice-board'));
  assert.equal(workspace.name, 'Food Cart');
  assert.equal(await call('createTopic', wsId, 'GDD', 'gdd'), 'GDD');
  await call('createTopic', wsId, 'Bugs', 'bugs');
  const t = await call('openTopic', wsId, 'GDD');
  assert.equal(t.nodes.filter((n) => n.type === 'group').length, 4);
  const st = await call('state');
  assert.deepEqual(st.workspaces.map((w) => w.name), ['Personal', 'Food Cart']);
  assert.deepEqual(st.last, { workspaceId: wsId, topic: 'GDD' });
  assert.equal(st.features.agentTools, true);
});

test('agent: topics, add a bug with a screenshot into a group, read it back as an outline', async () => {
  const list = await tool('topics', {});
  assert.match(list, /Food Cart .*\n- Bugs: 0 cards\n- GDD: 16 cards/);
  const r = await tool('add', { topic: 'Food Cart/Bugs', kind: 'bug', text: 'Player falls through the floor\nJump next to the cart.', severity: 'high', group: 'new', image: shot });
  const id = /- bug (\w+) @/.exec(r)[1];
  assert.match(r, /in "New"/);
  const out = await tool('read', { topic: 'bugs' });
  assert.match(out, new RegExp(`## New \\(group \\w+\\)\\n- \\[bug open high unseen AI edit\\] ${id}: Player falls through the floor / Jump next to the cart\\. \\(images: .*\\.png\\)`));
  const img = /images: (.*\.png)/.exec(out)[1];
  assert.ok(fs.existsSync(img), 'the screenshot was copied into the board assets');
  assert.ok(img.startsWith(path.join(project, 'vice-board', 'assets')));
  const card = [...cards.values()].find((c) => c.subtitle === 'Food Cart · Bugs');
  assert.equal(card.sessionId, 'sess-1', 'activity card next to the agent');
  assert.equal(card.items[0].label, 'Added bug');
  assert.ok(sent.some(([ch, p]) => ch === 'topic' && p.topic === 'Bugs' && p.nodes.some((n) => n.id === id)), 'UI got the change');
});

test('agent: update status, move between groups, append, link; invalid values are explained', async () => {
  const out = await tool('read', { topic: 'Bugs' });
  const id = /\] (\w+): Player/.exec(out)[1];
  assert.match(await tool('update', { topic: 'Bugs', id, status: 'fixed', group: 'Fixed', append: 'Fixed in 1.4.0.3' }), /text, status fixed, moved to Fixed/);
  const after = await tool('read', { topic: 'Bugs', status: ['fixed'], full: true });
  assert.match(after, /## Fixed .*\n- \[bug fixed high unseen AI edit\] \w+: Player falls through the floor \/ Jump next to the cart\. \/ Fixed in 1\.4\.0\.3/);
  await assert.rejects(tool('update', { topic: 'Bugs', id, status: 'done' }), /status for a bug is one of: open, fixed, wontfix/);
  await assert.rejects(tool('update', { topic: 'Bugs', id, group: 'Nope' }), /No group "Nope". Groups: New/);
  await assert.rejects(tool('read', { topic: 'Missing' }), /No page "Missing"/);
  const t = /- task (\w+) @/.exec(await tool('add', { topic: 'Bugs', kind: 'task', text: 'Add floor collider test', assignee: 'ali' }))[1];
  assert.match(await tool('link', { topic: 'Bugs', from: t, to: id, label: 'prevents' }), /Linked/);
  assert.match(await tool('read', { topic: 'Bugs' }), new RegExp(`- \\w+: ${t} -> ${id} "prevents"`));
  assert.match(await tool('search', { query: 'collider' }), /Food Cart\/Bugs \w+ \[task todo\]: Add floor collider test/);
});

test('agent: a new topic is created on add; "Undo AI changes" on the card reverts that session only', async () => {
  const me = { agent: 'claude', sessionId: 'sess-2', callId: 'x' };
  assert.match(await tool('add', { topic: 'Food Cart/Playtest 12 Dec', kind: 'note', text: 'Menu music too loud' }, me), /\(new page\)/);
  await tool('add', { topic: 'Food Cart/Playtest 12 Dec', kind: 'note', text: 'Second note' }, me);
  // the user adds a card too
  await call('apply', wsId, 'Playtest 12 Dec', [{ op: 'addNode', node: { type: 'text', text: 'mine', x: 900, y: 900 } }]);
  const card = [...cards.entries()].find(([, c]) => c.subtitle === 'Food Cart · Playtest 12 Dec');
  for (const cb of listeners['activity-action']) cb({ cardId: card[0], actionId: 'undo' });
  const t = await call('openTopic', wsId, 'Playtest 12 Dec');
  assert.deepEqual(t.nodes.map((n) => n.text), ['mine']);
  assert.match(cards.get(card[0]).items.at(-1).label, /Undid 2 changes/);
});

test('UI: paste an image, preview it as a data URL, undo / redo, mark AI edits seen', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
  const r = await call('addImage', wsId, 'GDD', png, 'png', { x: 100, y: 100 }, { width: 400, height: 200 });
  const gdd = await call('openTopic', wsId, 'GDD');
  const img = gdd.nodes.find((n) => n.id === r.id);
  const hit = gdd.nodes.filter((n) => n.type === 'text').find((n) => img.x < n.x + n.width && img.x + img.width > n.x && img.y < n.y + n.height && img.y + img.height > n.y);
  assert.equal(hit, undefined, 'a pasted image never covers a card');
  assert.match(r.file, /^assets\/gdd\/.*\.png$/);
  assert.match(await call('asset', wsId, r.file), /^data:image\/png;base64,/);
  await assert.rejects(call('asset', wsId, '../../secret.txt'), /outside the workspace/);
  assert.equal(await call('undo', wsId, 'GDD'), true);
  let t = await call('openTopic', wsId, 'GDD');
  assert.ok(!t.nodes.some((n) => n.id === r.id));
  assert.equal(await call('redo', wsId, 'GDD'), true);
  t = await call('openTopic', wsId, 'GDD');
  assert.ok(t.nodes.some((n) => n.id === r.id));
  const bugs = await call('openTopic', wsId, 'Bugs');
  assert.ok(bugs.nodes.some((n) => n.vice && n.vice.seen === false));
  await call('markSeen', wsId, 'Bugs', null);
  assert.ok(!(await call('openTopic', wsId, 'Bugs')).nodes.some((n) => n.vice && n.vice.seen === false));
});

test('files on disk are valid JSON Canvas that other apps can read', async () => {
  for (const ws of backend.workspaces.values()) ws.flushAll();
  const file = path.join(project, 'vice-board', 'Bugs.canvas');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(doc.nodes) && Array.isArray(doc.edges));
  for (const n of doc.nodes) assert.ok(['text', 'file', 'link', 'group'].includes(n.type) && n.id && Number.isInteger(n.x) && Number.isInteger(n.width));
  assert.equal(doc.nodes[0].type, 'group', 'groups come first');
});

test('agent: several cards in one call are one undo step, placed without overlapping', async () => {
  const me = { agent: 'codex', sessionId: 'sess-3', callId: 'b' };
  const r = await tool('add', {
    topic: 'Food Cart/Bugs',
    cards: [
      { kind: 'task', text: 'Group A: physics', group: 'New' },
      { kind: 'task', text: 'Group B: audio', group: 'New' },
      { kind: 'note', text: 'Both groups came from the playtest' },
    ],
  }, me);
  assert.match(r, /Added 3 cards to Food Cart\/Bugs:\n- task \w+ @[-\d,]+ \d+x\d+ in "New": Group A: physics\n- task \w+ @[-\d,]+ \d+x\d+ in "New": Group B: audio\n- note \w+/);
  const t = await call('openTopic', wsId, 'Bugs');
  const added = t.nodes.filter((n) => /Group A|Group B|Both groups/.test(n.text || ''));
  assert.equal(added.length, 3);
  for (const a of added) for (const b of added) if (a !== b) assert.ok(a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height, 'no overlap');
  await assert.rejects(tool('add', { topic: 'Bugs', cards: Array.from({ length: 51 }, () => ({ kind: 'note', text: 'x' })) }), /At most 50/);
  assert.match(await tool('add', { topic: 'Bugs', text: 'no kind given' }), /- note \w+/, 'kind defaults to note');
  await assert.rejects(tool('add', { topic: 'Bugs' }), /Nothing to add/);
  // "Undo AI changes" on the board header: every agent session, newest first
  const before = (await call('openTopic', wsId, 'Bugs')).nodes.length;
  const n = await call('undoAgents', wsId, 'Bugs');
  assert.ok(n >= 2);
  const after = await call('openTopic', wsId, 'Bugs');
  assert.ok(after.nodes.length < before);
  assert.ok(!after.nodes.some((x) => x.vice && x.vice.by && x.vice.by.kind === 'agent'), 'no agent cards left');
});

test('agent: read with images returns the screenshots inline', async () => {
  await tool('add', { topic: 'Food Cart/Bugs', kind: 'bug', text: 'Camera clips into wall', image: shot });
  const r = await tool('read', { topic: 'Bugs', kinds: ['bug'], images: true });
  assert.equal(r.content[0].type, 'text');
  assert.match(r.content[0].text, /Camera clips into wall/);
  const img = r.content.find((c) => c.type === 'image');
  assert.equal(img.mimeType, 'image/png');
  assert.equal(Buffer.from(img.data, 'base64')[1], 0x50);
});

test('UI: paste cards from another workspace copies their images; markdown export', async () => {
  const personal = 'personal';
  await call('createTopic', personal, 'Scratch', 'blank');
  const src = await call('openTopic', wsId, 'Bugs');
  const bug = src.nodes.find((n) => /Camera clips/.test(n.text || ''));
  const ids = await call('pasteCards', personal, 'Scratch', { workspaceId: wsId, nodes: [bug], edges: [] }, { x: 0, y: 0 });
  const dst = await call('openTopic', personal, 'Scratch');
  const copy = dst.nodes.find((n) => n.id === ids[0]);
  assert.notEqual(copy.id, bug.id);
  assert.equal(Math.round(copy.x + copy.width / 2), 0);
  const img = copy.vice.images[0];
  assert.ok(fs.existsSync(path.join(vice.dataDir, 'boards', img)), 'image copied into the Personal workspace');
  const md = await call('markdown', wsId, 'Bugs');
  assert.match(md, /^# Bugs\n/);
  assert.match(md, /## New\n/);
  assert.match(md, /- \[ \] \*\*Camera clips into wall\*\* _\(Bug, Open\)_\n  !\[screenshot\]\(file:\/\/\/.*\.png\)/);
});

test('projects that live in Vice; rename a project; duplicate a page', async () => {
  const { workspace, topic } = await call('createProject', 'Trailer ideas');
  assert.equal(workspace.name, 'Trailer ideas');
  assert.ok(workspace.dir.startsWith(path.join(vice.dataDir, 'projects')));
  // a new project starts with a task board: To do / Doing / Done lists, opened as cards
  assert.equal(topic, 'Tasks');
  assert.deepEqual(workspace.topics.map((t) => t.name), ['Tasks']);
  const tasks = await call('openTopic', workspace.id, 'Tasks');
  assert.equal(tasks.view, 'cards');
  assert.deepEqual(tasks.nodes.filter((n) => n.type === 'group').map((g) => g.label), ['To do', 'Doing', 'Done']);
  const bare = await call('createProject', 'Empty', { starter: false });
  assert.equal(bare.topic, null);
  assert.equal(bare.workspace.topics.length, 0);
  assert.equal((await call('openTopic', wsId, 'GDD')).view, null, 'other templates open on the canvas');
  await call('createTopic', workspace.id, 'Shots', 'blank');
  await call('apply', workspace.id, 'Shots', [{ op: 'addNode', node: { id: 's1', type: 'text', text: 'Sunset drive' } }]);
  assert.equal(await call('duplicateTopic', workspace.id, 'Shots'), 'Shots copy');
  assert.equal(await call('duplicateTopic', workspace.id, 'Shots'), 'Shots copy 2');
  assert.equal((await call('openTopic', workspace.id, 'Shots copy')).nodes[0].text, 'Sunset drive');
  assert.equal(await call('renameProject', workspace.id, 'Trailer'), 'Trailer');
  assert.ok((await call('state')).workspaces.some((w) => w.id === workspace.id && w.name === 'Trailer'));
  assert.equal(storage.settings.workspaces.find((w) => w.id === workspace.id).name, 'Trailer', 'persisted');
});

// ---------------------------------------------------------------- agent tools added in 0.5.0
// (the report of an agent that built a documentation board: groups, layout, geometry, bulk
// links / updates, file cards, revisions, archive / undo, staleness, comments, changes, working)

const docsMe = { agent: 'claude', sessionId: 'docs-1', callId: 'd' };
const docsTool = (name, args) => tool(name, args, docsMe);
const nodeOf = async (topic, id) => (await call('openTopic', wsId, topic)).nodes.find((n) => n.id === id);
const idsOf = (r) => [...r.matchAll(/^- \w+ (\w{16}) @/gm)].map((m) => m[1]);

test('agent tools: missing groups are created and grow; cards + links (refs) in one call', async () => {
  const r = await docsTool('add', {
    topic: 'Food Cart/Docs',
    cards: [
      { ref: 'a', kind: 'spec', text: '# Order system\nHow orders flow.', group: 'Economy', groupColor: 'green' },
      { ref: 'b', kind: 'decision', text: '# Use a queue\nWe queue orders.', status: 'accepted', group: 'Economy' },
      { ref: 'c', kind: 'note', text: '# Loans\nInterest per day.', group: 'Loans', parentGroup: 'Economy' },
      { ref: 'd', kind: 'note', text: '| Item | Price | Stock | Supplier | Notes |\n|---|---|---|---|---|\n| Hot dog with onions | 4.50 | 120 | Butcher Bros | Best seller on the pier |\n| Lemonade large cup | 2.00 | 80 | Fresh Co | Summer only |', group: 'Economy' },
    ],
    links: [
      { from: 'a', to: 'b', label: 'decided by', fromSide: 'right', toSide: 'left' },
      { from: 'b', to: 'c' },
    ],
  });
  assert.match(r, /\(new page\)/);
  assert.match(r, /new group \w+ "Economy"/);
  assert.match(r, /new group \w+ "Loans"/);
  assert.match(r, /links: \w+, \w+/);
  const t = await call('openTopic', wsId, 'Docs');
  const eco = t.nodes.find((n) => n.label === 'Economy');
  const loans = t.nodes.find((n) => n.label === 'Loans');
  assert.equal(eco.color, '4');
  const inside = (n, g) => n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height;
  for (const n of t.nodes.filter((x) => x.type === 'text')) {
    const g = /Loans/.test(n.text) ? loans : eco;
    assert.ok(inside(n, g), `${n.text.slice(0, 12)} fits inside its group (group grew)`);
  }
  assert.ok(inside(loans, eco), 'nested group sits inside its parent');
  const table = t.nodes.find((n) => /Hot dog/.test(n.text));
  assert.ok(table.width > 260, 'a table card is wider');
  const e = t.edges.find((x) => x.label === 'decided by');
  assert.equal(e.fromSide, 'right');
  assert.equal(e.toSide, 'left');
  const out = await docsTool('read', { topic: 'Docs' });
  assert.match(out, /## Economy › Loans \(group/);
  assert.match(out, /\[decision accepted unseen AI edit\]/);
  assert.match(out, /\[spec draft unseen AI edit\]/);
});

test('agent tools: read geometry shows positions, revs and layout warnings; layout moves a group with its cards', async () => {
  const t0 = await call('openTopic', wsId, 'Docs');
  const eco = t0.nodes.find((n) => n.label === 'Economy');
  const kids = t0.nodes.filter((n) => n.id !== eco.id && n.x >= eco.x && n.x + n.width <= eco.x + eco.width && n.y >= eco.y && n.y + n.height <= eco.y + eco.height);
  const geo = await docsTool('read', { topic: 'Docs', geometry: true });
  assert.match(geo, new RegExp(`## Economy \\(group ${eco.id} @${eco.x},${eco.y} ${eco.width}x${eco.height} color 4\\)`));
  assert.match(geo, /@-?\d+,-?\d+ \d+x\d+ rev \d+/);
  assert.match(geo, /## Layout warnings\n- none/);
  // move the whole group: cards come along
  const r = await docsTool('layout', { topic: 'Docs', moves: [{ id: eco.id, dx: 500, dy: 40 }] });
  assert.match(r, /Layout updated/);
  const t1 = await call('openTopic', wsId, 'Docs');
  for (const k of kids) {
    const now = t1.nodes.find((n) => n.id === k.id);
    assert.deepEqual([now.x, now.y], [k.x + 500, k.y + 40], 'members moved with the group');
  }
  // squeeze a card: the overflow is reported
  const spec = t1.nodes.find((n) => /Order system/.test(n.text || ''));
  const squeezed = await docsTool('layout', { topic: 'Docs', moves: [{ id: spec.id, height: 40 }] });
  assert.match(squeezed, /overflow: card \w+ "Order system" needs ~\d+px height, has 40px/);
  assert.match(await docsTool('layout', { topic: 'Docs', moves: [{ id: spec.id, fitText: true }] }), /Layout warnings|Layout updated/);
  // arrange the group in one row and fit
  const arr = await docsTool('layout', { topic: 'Docs', arrange: { group: 'Economy', mode: 'row' }, fit: ['all'] });
  assert.match(arr, /group "Economy"/);
  const t2 = await call('openTopic', wsId, 'Docs');
  const direct = t2.nodes.filter((n) => n.type === 'text' && !/Loans/.test(n.text));
  const ys = new Set(direct.map((n) => n.y));
  assert.equal(ys.size, 1, 'row: same top');
  const g2 = t2.nodes.find((n) => n.label === 'Economy');
  for (const n of direct) assert.ok(n.x >= g2.x && n.x + n.width <= g2.x + g2.width, 'fitted group wraps the row');
  const json = JSON.parse(await docsTool('read', { topic: 'Docs', format: 'json', group: 'Loans' }));
  assert.ok(json.nodes.every((n) => typeof n.x === 'number' && n.rev));
  assert.ok(json.nodes.some((n) => n.label === 'Loans'));
});

test('agent tools: bulk update with revisions; a stale rev is refused', async () => {
  const t = await call('openTopic', wsId, 'Docs');
  const [a, b] = t.nodes.filter((n) => n.type === 'text').slice(0, 2);
  const r = await docsTool('update', {
    topic: 'Docs',
    cards: [
      { id: a.id, color: 'purple', rev: String(a.vice.updatedAt) },
      { id: b.id, append: '- [ ] follow-up', x: b.x, y: b.y + 10 },
    ],
  });
  assert.match(r, /Updated 2 cards/);
  assert.equal((await nodeOf('Docs', a.id)).color, '6');
  // the user edits a card after the agent read it
  const fresh = await nodeOf('Docs', a.id);
  await new Promise((res) => setTimeout(res, 5));
  await call('apply', wsId, 'Docs', [{ op: 'updateNode', id: a.id, patch: { text: 'user rewrote this' } }]);
  await assert.rejects(docsTool('update', { topic: 'Docs', id: a.id, text: 'agent text', rev: String(fresh.vice.updatedAt) }), /was changed since you read it/);
  assert.equal((await nodeOf('Docs', a.id)).text, 'user rewrote this', 'the user change survived');
  // kinds can change
  assert.match(await docsTool('update', { topic: 'Docs', id: b.id, kind: 'task' }), /kind task/);
  assert.equal((await nodeOf('Docs', b.id)).vice.status, 'todo');
});

test('agent tools: file cards, sources and staleness, comments, export', async () => {
  const src = path.join(project, 'Order.cs');
  fs.writeFileSync(src, 'class Order {}\n');
  const r = await docsTool('add', {
    topic: 'Docs',
    cards: [
      { kind: 'file', path: 'Order.cs', line: 12, text: 'Order model' },
      { kind: 'note', text: '# Order notes\nOrders are queued.', sources: ['Order.cs'], commit: 'abc1234' },
    ],
  });
  const [fileId, noteId] = idsOf(r);
  const f = await nodeOf('Docs', fileId);
  assert.equal(f.type, 'file');
  assert.equal(f.vice.line, 12);
  assert.ok(path.isAbsolute(f.file.replace(/\//g, path.sep)) || f.file.startsWith('..') === false);
  assert.match(await docsTool('read', { topic: 'Docs' }), new RegExp(`\\[file[^\\]]*\\] ${fileId}: .*Order\\.cs:12 — Order model`));
  assert.doesNotMatch(await docsTool('read', { topic: 'Docs' }), /STALE/);
  fs.writeFileSync(src, 'class Order { int id; }\n');
  const stale = await docsTool('read', { topic: 'Docs', stale: true });
  assert.match(stale, new RegExp(`\\[note STALE unseen AI edit\\] ${noteId}`));
  assert.match(stale, /stale: Order\.cs changed since commit abc1234/);
  const topicView = await call('openTopic', wsId, 'Docs');
  assert.match(topicView.stale[noteId], /Order\.cs changed/);
  await docsTool('update', { topic: 'Docs', id: noteId, refreshSources: true });
  assert.doesNotMatch(await docsTool('read', { topic: 'Docs', stale: true }), new RegExp(noteId));
  // comments: the agent replies; people's comments show in read
  await call('apply', wsId, 'Docs', [{ op: 'updateNode', id: noteId, patch: { vice: { comments: [{ id: 'u1', by: { kind: 'user' }, text: 'Is this still true?', at: Date.now() }] } } }]);
  await docsTool('update', { topic: 'Docs', id: noteId, comment: 'Yes, checked against Order.cs.' });
  const withComments = await docsTool('read', { topic: 'Docs' });
  assert.match(withComments, /> user: Is this still true\?\n\s+> claude: Yes, checked against Order\.cs\./);
  // export
  const md = await docsTool('export', { topic: 'Docs' });
  assert.match(md, /^# Docs/);
  assert.match(md, /## Economy/);
  assert.match(md, /### Loans/);
  assert.match(md, /Spec, Draft/);
  const outFile = path.join(root, 'out', 'docs.md');
  assert.match(await docsTool('export', { topic: 'Docs', path: outFile }), /Wrote/);
  await assert.rejects(docsTool('export', { topic: 'Docs', path: outFile }), /exists; pass overwrite/);
});

test('agent tools: archive hides and restores; people delete for good; undo only touches the agent\'s own changes', async () => {
  const r = await docsTool('add', { topic: 'Docs', kind: 'note', text: 'Wrong card' });
  const [id] = idsOf(r);
  assert.match(await docsTool('archive', { topic: 'Docs', ids: [id] }), /Archived 1 card/);
  assert.doesNotMatch(await docsTool('read', { topic: 'Docs' }), /Wrong card/);
  assert.match(await docsTool('read', { topic: 'Docs' }), /archived card hidden/);
  assert.match(await docsTool('read', { topic: 'Docs', archived: true }), /\[note archived unseen AI edit\] \w+: Wrong card/);
  assert.deepEqual((await call('archived', wsId, 'Docs')).map((a) => a.title), ['Wrong card']);
  await docsTool('archive', { topic: 'Docs', ids: [id], restore: true });
  assert.match(await docsTool('read', { topic: 'Docs' }), /Wrong card/);
  await docsTool('archive', { topic: 'Docs', ids: [id] });
  assert.equal(await call('deleteArchived', wsId, 'Docs', [id]), 1);
  assert.equal(await nodeOf('Docs', id), undefined);
  // undo: the agent's latest change only
  const r2 = await docsTool('add', { topic: 'Docs', kind: 'note', text: 'Temp note' });
  const [tmp] = idsOf(r2);
  await call('apply', wsId, 'Docs', [{ op: 'addNode', node: { type: 'text', text: 'user card', x: -900, y: -900 } }]);
  assert.match(await docsTool('undo', { topic: 'Docs' }), /Undid 1/);
  const t = await call('openTopic', wsId, 'Docs');
  assert.ok(!t.nodes.some((n) => n.id === tmp), 'agent card undone');
  assert.ok(t.nodes.some((n) => n.text === 'user card'), 'user card kept');
  assert.match(await tool('undo', { topic: 'Docs' }, { agent: 'codex', sessionId: 'other', callId: 'o' }), /Nothing of yours to undo/);
});

test('agent tools: changes feed with wait; working badges reach the UI; new groups via board_group', async () => {
  const start = await docsTool('changes', {});
  const cursor = Number(/cursor: (\d+)/.exec(start)[1]);
  const waiting = docsTool('changes', { cursor, wait: 5, topic: 'Docs' });
  setTimeout(() => call('apply', wsId, 'Docs', [{ op: 'addNode', node: { type: 'text', text: 'Live user note', x: -500, y: -500 } }], { label: 'Add note' }), 50);
  const got = await waiting;
  assert.match(got, /Food Cart\/Docs: Add note — \w+ "Live user note"/);
  const next = Number(/cursor: (\d+)/.exec(got)[1]);
  assert.ok(next > cursor);
  assert.match(await docsTool('changes', { cursor: next }), /No changes by the user/);
  // agents' own changes are not in the feed, they flash on the board instead
  sent.length = 0;
  await docsTool('add', { topic: 'Docs', kind: 'note', text: 'agent note' });
  assert.match(await docsTool('changes', { cursor: next }), /No changes by the user/);
  assert.ok(sent.some(([ch, p]) => ch === 'agent-touch' && p.topic === 'Docs' && p.ids.length), 'UI flashes agent edits');
  // working
  const t = await call('openTopic', wsId, 'Docs');
  const some = t.nodes.find((n) => n.type === 'text');
  sent.length = 0;
  assert.match(await docsTool('working', { topic: 'Docs', ids: [some.id], note: 'rewriting' }), /Showing "working"/);
  const w = sent.find(([ch]) => ch === 'working');
  assert.deepEqual(w[1].items[0].ids, [some.id]);
  assert.equal(w[1].items[0].note, 'rewriting');
  assert.equal((await call('openTopic', wsId, 'Docs')).working.length, 1);
  await docsTool('working', { topic: 'Docs', on: false });
  assert.equal((await call('openTopic', wsId, 'Docs')).working.length, 0);
  // board_group
  const g = await docsTool('group', { topic: 'Docs', groups: [{ label: 'Audio', color: 'cyan' }, { label: 'Music', parent: 'Audio' }] });
  assert.match(g, /"Audio"/);
  assert.match(g, /"Music"/);
  await assert.rejects(docsTool('group', { topic: 'Docs', label: 'Audio' }), /already exists/);
  const fit = await docsTool('group', { topic: 'Docs', id: 'Audio', fit: true, label: 'Sound' });
  assert.match(fit, /"Sound"/);
});

// ---------------------------------------------------------------- 0.5.2: the second agent report

const lay = { agent: 'claude', sessionId: 'lay-1', callId: 'l' };
const layTool = (name, args) => tool(name, args, lay);
const nodesOf = async (topic) => (await call('openTopic', wsId, topic)).nodes;
const box = (n) => ({ x: n.x, y: n.y, r: n.x + n.width, b: n.y + n.height });
const overlapsBox = (a, b) => a.x < b.r && a.r > b.x && a.y < b.b && a.b > b.y;

test('report 2 #8: board_group creates a missing page', async () => {
  assert.match(await layTool('group', { topic: 'Food Cart/Layout', groups: [{ label: 'Economy', x: 0, y: 0, width: 600, height: 300 }, { label: 'Orders', x: 0, y: 400, width: 600, height: 300 }] }), /"Economy"[\s\S]*"Orders"/);
});

test('report 2 #1: moving several groups in one call keeps every card with its own group', async () => {
  await layTool('add', { topic: 'Layout', cards: [{ text: 'Wallet', group: 'Economy' }, { text: 'Loans', group: 'Economy' }, { text: 'Queue', group: 'Orders' }] });
  const n0 = await nodesOf('Layout');
  const eco = n0.find((n) => n.label === 'Economy');
  const ord = n0.find((n) => n.label === 'Orders');
  // Economy moves down onto Orders' old place, Orders moves away: Economy's cards must not follow Orders
  await layTool('layout', { topic: 'Layout', moves: [{ id: eco.id, dy: 400 }, { id: ord.id, dx: 1000 }], pushApart: false });
  const n1 = await nodesOf('Layout');
  const at = (t) => n1.find((n) => n.text === t);
  assert.equal(at('Wallet').y, n0.find((n) => n.text === 'Wallet').y + 400);
  assert.equal(at('Wallet').x, n0.find((n) => n.text === 'Wallet').x, 'Wallet did not go with Orders');
  assert.equal(at('Loans').x, n0.find((n) => n.text === 'Loans').x);
  assert.equal(at('Queue').x, n0.find((n) => n.text === 'Queue').x + 1000, 'Queue went with Orders');
  // back
  await layTool('layout', { topic: 'Layout', moves: [{ id: eco.id, dy: -400 }, { id: ord.id, dx: -1000 }], pushApart: false });
});

test('report 2 #2 / #4: fitText grows the group around the card; the card keeps moving with its group', async () => {
  const long = '# Day loop\n' + Array.from({ length: 60 }, (_, i) => `- step ${i + 1}: something happens in the day loop`).join('\n');
  const r = await layTool('add', { topic: 'Layout', cards: [{ text: long, group: 'Economy', height: 120 }] });
  const id = /- note (\w+) @/.exec(r)[1];
  await layTool('layout', { topic: 'Layout', moves: [{ id, fitText: true }] });
  let ns = await nodesOf('Layout');
  const card = ns.find((n) => n.id === id);
  const eco = ns.find((n) => n.label === 'Economy');
  assert.ok(card.height > 1000, `tall card (${card.height}px), no 900px cap`);
  assert.ok(card.y + card.height <= eco.y + eco.height, 'the group grew around it');
  // the grown group pushed Orders out of the way
  const ord = ns.find((n) => n.label === 'Orders');
  assert.ok(!overlapsBox(box(eco), box(ord)), 'Orders moved away instead of being overlapped');
  // a card that sticks out past the border still belongs to the group
  await layTool('update', { topic: 'Layout', id, height: card.height + 400 });
  ns = await nodesOf('Layout');
  const eco2 = ns.find((n) => n.label === 'Economy');
  const before = ns.find((n) => n.id === id);
  await layTool('layout', { topic: 'Layout', moves: [{ id: eco2.id, dx: 50 }] });
  const after = (await nodesOf('Layout')).find((n) => n.id === id);
  assert.equal(after.x, before.x + 50, 'the oversized card moved with its group');
  // the snapshot agrees with the size fitText picked
  const snap = await layTool('snapshot', { topic: 'Layout' });
  const text = snap.content[0].text;
  assert.doesNotMatch(text, new RegExp(`Card ${id} .*text needs`), 'no overflow warning for the fitted card');
});

test('report 2 #3 / #5: arrange and moving a card into a group push overlapping neighbour groups away', async () => {
  const r = await layTool('add', { topic: 'Layout', cards: Array.from({ length: 6 }, (_, i) => ({ text: `Order card ${i}`, group: 'Orders' })) });
  assert.match(r, /Added 6 cards/);
  await layTool('layout', { topic: 'Layout', arrange: { group: 'Orders', mode: 'column' } });
  const ns = await nodesOf('Layout');
  const groups = ns.filter((n) => n.type === 'group' && !(n.vice && n.vice.archived));
  for (const a of groups) for (const b of groups) if (a !== b && a.label !== 'Loans' && b.label !== 'Loans') assert.ok(!overlapsBox(box(a), box(b)) || a.label === b.label, `${a.label} / ${b.label} don't overlap`);
  const read = await layTool('read', { topic: 'Layout', geometry: true });
  assert.doesNotMatch(read, /groups overlap/);
  // move a card into Economy: placed inside, the group grows, no group overlap afterwards
  const loose = /- note (\w+) @/.exec(await layTool('add', { topic: 'Layout', text: 'Loose card', x: 3000, y: 3000 }))[1];
  await layTool('update', { topic: 'Layout', id: loose, group: 'Economy' });
  const ns2 = await nodesOf('Layout');
  const eco = ns2.find((n) => n.label === 'Economy');
  const c = ns2.find((n) => n.id === loose);
  assert.ok(c.x >= eco.x && c.y >= eco.y && c.x + c.width <= eco.x + eco.width && c.y + c.height <= eco.y + eco.height, 'inside Economy');
  assert.doesNotMatch(await layTool('read', { topic: 'Layout', geometry: true }), /groups overlap/);
});

test('report 2 #7: a nested group leaves room for its label inside the parent', async () => {
  await layTool('group', { topic: 'Layout', groups: [{ label: 'Credit', parent: 'Economy' }] });
  const ns = await nodesOf('Layout');
  const eco = ns.find((n) => n.label === 'Economy');
  const credit = ns.find((n) => n.label === 'Credit');
  assert.ok(credit.y - eco.y >= 30, `label room (${credit.y - eco.y}px)`);
});

test('report 2 #6: exported card headings sit below their group heading', async () => {
  await layTool('add', { topic: 'Layout', text: '# Wallet rules\nNo debt.', group: 'Economy' });
  const md = await layTool('export', { topic: 'Layout' });
  assert.match(md, /## Economy\n[\s\S]*### Wallet rules/);
  assert.doesNotMatch(md, /^# Wallet rules/m);
});
