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

test('registers six tools with Agent Tools', () => {
  const reg = calls.find((c) => c[0] === 'agent-tools' && c[1] === 'registerTools');
  assert.ok(reg);
  assert.deepEqual(reg[2][0].map((t) => t.name), ['topics', 'read', 'search', 'add', 'update', 'link']);
  for (const t of backend.TOOLS) assert.ok(t.description.length < 260, `${t.name} description stays short`);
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
  const id = /Added bug (\w+)/.exec(r)[1];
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
  await assert.rejects(tool('read', { topic: 'Missing' }), /No topic "Missing"/);
  const t = /Added task (\w+)/.exec(await tool('add', { topic: 'Bugs', kind: 'task', text: 'Add floor collider test', assignee: 'ali' }))[1];
  assert.match(await tool('link', { topic: 'Bugs', from: t, to: id, label: 'prevents' }), /Linked/);
  assert.match(await tool('read', { topic: 'Bugs' }), new RegExp(`- ${t} -> ${id} "prevents"`));
  assert.match(await tool('search', { query: 'collider' }), /Food Cart\/Bugs \w+ \[task todo\]: Add floor collider test/);
});

test('agent: a new topic is created on add; "Undo AI changes" on the card reverts that session only', async () => {
  const me = { agent: 'claude', sessionId: 'sess-2', callId: 'x' };
  assert.match(await tool('add', { topic: 'Food Cart/Playtest 12 Dec', kind: 'note', text: 'Menu music too loud' }, me), /\(new topic\)/);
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
  assert.match(r, /Added 3 cards to Food Cart\/Bugs:\n- task \w+: Group A: physics\n- task \w+: Group B: audio\n- note \w+/);
  const t = await call('openTopic', wsId, 'Bugs');
  const added = t.nodes.filter((n) => /Group A|Group B|Both groups/.test(n.text || ''));
  assert.equal(added.length, 3);
  for (const a of added) for (const b of added) if (a !== b) assert.ok(a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height, 'no overlap');
  await assert.rejects(tool('add', { topic: 'Bugs', cards: Array.from({ length: 51 }, () => ({ kind: 'note', text: 'x' })) }), /At most 50/);
  await assert.rejects(tool('add', { topic: 'Bugs', text: 'no kind' }), /kind is required/);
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
  const { workspace } = await call('createProject', 'Trailer ideas');
  assert.equal(workspace.name, 'Trailer ideas');
  assert.ok(workspace.dir.startsWith(path.join(vice.dataDir, 'projects')));
  await call('createTopic', workspace.id, 'Shots', 'blank');
  await call('apply', workspace.id, 'Shots', [{ op: 'addNode', node: { id: 's1', type: 'text', text: 'Sunset drive' } }]);
  assert.equal(await call('duplicateTopic', workspace.id, 'Shots'), 'Shots copy');
  assert.equal(await call('duplicateTopic', workspace.id, 'Shots'), 'Shots copy 2');
  assert.equal((await call('openTopic', workspace.id, 'Shots copy')).nodes[0].text, 'Sunset drive');
  assert.equal(await call('renameProject', workspace.id, 'Trailer'), 'Trailer');
  assert.ok((await call('state')).workspaces.some((w) => w.id === workspace.id && w.name === 'Trailer'));
  assert.equal(storage.settings.workspaces.find((w) => w.id === workspace.id).name, 'Trailer', 'persisted');
});
