'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const C = require('../lib/canvas');
const { BoardStore } = require('../lib/store');
const { outline, summary } = require('../lib/outline');
const { place } = require('../lib/layout');
const { Workspace, topicFileName } = require('../lib/workspace');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vice-board-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const AGENT = { kind: 'agent', agent: 'claude', sessionId: 's1' };

test('JSON Canvas: parse keeps unknown keys, drops broken nodes and dangling edges, serializes groups first', () => {
  const doc = C.parse(
    '﻿' +
      JSON.stringify({
        nodes: [
          { id: 'a', type: 'text', text: 'hi', x: 1.4, y: 2, width: 100, height: 50, color: '4', other: { keep: true } },
          { id: 'g', type: 'group', label: 'G', x: 0, y: 0, width: 500, height: 400 },
          { id: 'bad', type: 'weird' },
          { id: 'a', type: 'text', text: 'dup' },
        ],
        edges: [
          { id: 'e1', fromNode: 'a', toNode: 'g', toEnd: 'arrow' },
          { id: 'e2', fromNode: 'a', toNode: 'missing' },
        ],
        appData: 1,
      })
  );
  assert.deepEqual(doc.nodes.map((n) => n.id), ['a', 'g']);
  assert.equal(doc.nodes[0].x, 1);
  assert.deepEqual(doc.nodes[0].other, { keep: true });
  assert.deepEqual(doc.edges.map((e) => e.id), ['e1']);
  const out = JSON.parse(C.serialize(doc));
  assert.deepEqual(out.nodes.map((n) => n.id), ['g', 'a']);
  assert.equal(out.appData, 1);
  assert.equal(C.titleOf({ type: 'text', text: '\n## Player falls through floor\nsteps' }), 'Player falls through floor');
  assert.equal(C.kindOf({ type: 'file', file: 'assets/x.PNG' }), 'image');
  assert.equal(C.kindOf({ type: 'text', text: '', vice: { kind: 'bug' } }), 'bug');
});

test('store: ops apply atomically, stamp who changed what, and save to disk', async () => {
  const dir = tmp();
  const file = path.join(dir, 'T.canvas');
  const s = new BoardStore({ file, writeDelayMs: 10 }).load();
  const { results } = s.apply([{ op: 'addNode', node: { type: 'text', text: 'one', x: 0, y: 0 } }]);
  const id = results[0];
  assert.equal(s.node(id).vice.by.kind, 'user');
  assert.throws(() => s.apply([{ op: 'updateNode', id, patch: { text: 'two' } }, { op: 'updateNode', id: 'nope', patch: {} }]), /No card nope/);
  assert.equal(s.node(id).text, 'one', 'a failing batch changes nothing');
  s.apply([{ op: 'updateNode', id, patch: { text: 'by AI', vice: { kind: 'task', status: 'todo' } } }], AGENT);
  assert.equal(s.node(id).vice.seen, false);
  assert.equal(s.node(id).vice.by.agent, 'claude');
  assert.equal(C.kindOf(s.node(id)), 'task');
  await sleep(60);
  const saved = C.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.nodes[0].text, 'by AI');
});

test('store: undo / redo per actor, typing merges into one step, agent session undo', () => {
  const s = new BoardStore({ file: path.join(tmp(), 'U.canvas'), writeDelayMs: 5 }).load();
  const [id] = s.apply([{ op: 'addNode', node: { type: 'text', text: '' } }]).results;
  for (const t of ['h', 'he', 'hel', 'hello']) s.apply([{ op: 'updateNode', id, patch: { text: t } }], { kind: 'user' }, { mergeKey: 'text:' + id });
  assert.equal(s.node(id).text, 'hello');
  s.apply([{ op: 'addNode', node: { id: 'ai1', type: 'text', text: 'agent card' } }], AGENT);
  s.apply([{ op: 'updateNode', id, patch: { text: 'agent rewrote' } }], AGENT);
  s.apply([{ op: 'addNode', node: { id: 'ai2', type: 'text', text: 'other session' } }], { kind: 'agent', sessionId: 's2' });

  assert.equal(s.undoAgentSession('s1'), 2);
  assert.equal(s.node('ai1'), null);
  assert.equal(s.node(id).text, 'hello', "the agent's rewrite is undone");
  assert.ok(s.node('ai2'), 'another session is untouched');

  assert.equal(s.undo(), true); // the whole typing burst
  assert.equal(s.node(id).text, '');
  assert.equal(s.redo(), true);
  assert.equal(s.node(id).text, 'hello');
});

test('store: removing cards removes their links; undo restores both in place', () => {
  const s = new BoardStore({ file: path.join(tmp(), 'R.canvas'), writeDelayMs: 5 }).load();
  s.apply([
    { op: 'addNode', node: { id: 'a', type: 'text', text: 'a' } },
    { op: 'addNode', node: { id: 'b', type: 'text', text: 'b' } },
    { op: 'addNode', node: { id: 'c', type: 'text', text: 'c' } },
    { op: 'addEdge', edge: { id: 'e', fromNode: 'a', toNode: 'b' } },
  ]);
  s.apply([{ op: 'removeNodes', ids: ['b'] }]);
  assert.deepEqual(s.nodes.map((n) => n.id), ['a', 'c']);
  assert.equal(s.edges.length, 0);
  s.undo();
  assert.deepEqual(s.nodes.map((n) => n.id), ['a', 'b', 'c']);
  assert.equal(s.edge('e').toNode, 'b');
  assert.throws(() => s.apply([{ op: 'addEdge', edge: { fromNode: 'a', toNode: 'zzz' } }]), /two existing cards/);
});

test('store: external edits reload (and clear undo); our own writes do not', async () => {
  const file = path.join(tmp(), 'X.canvas');
  const changes = [];
  const s = new BoardStore({ file, writeDelayMs: 5, onChange: (_s, info) => changes.push(info) }).load();
  s.apply([{ op: 'addNode', node: { id: 'a', type: 'text', text: 'a' } }]);
  await sleep(40);
  assert.equal(s.reloadIfChanged(), false, 'our own write');
  fs.writeFileSync(file, JSON.stringify({ nodes: [{ id: 'z', type: 'text', text: 'from git', x: 0, y: 0, width: 10, height: 10 }], edges: [] }));
  assert.equal(s.reloadIfChanged(), true);
  assert.equal(s.node('z').text, 'from git');
  assert.equal(s.canUndo(), false);
  fs.writeFileSync(file, '{ "nodes": [ broken');
  assert.equal(s.reloadIfChanged(), false);
  assert.ok(s.loadError);
  assert.ok(s.node('z'), 'a half-written file keeps the last good state');
  assert.ok(changes.some((c) => c.external));
});

test('layout: next free slot inside a group grows the group; outside skips existing cards', () => {
  const g = { id: 'g', type: 'group', x: 0, y: 0, width: 320, height: 200 };
  const a = { id: 'a', type: 'text', x: 20, y: 20, width: 260, height: 120 };
  const p = place([g, a], { width: 260, height: 120, group: g });
  assert.equal(p.x, 20);
  assert.equal(p.y, 20 + 120 + 24);
  assert.ok(p.groupHeight > 200);
  const q = place([a], { width: 260, height: 120 });
  assert.ok(q.x >= a.x + a.width || q.y >= a.y + a.height);
});

test('outline: sections, statuses, absolute image paths, filters', () => {
  const dir = tmp();
  const doc = {
    nodes: [
      { id: 'g1', type: 'group', label: 'Confirmed', x: 0, y: 0, width: 400, height: 400 },
      { id: 'b1', type: 'text', text: 'Falls through floor\nsteps: jump at the cart', x: 20, y: 20, width: 260, height: 100, vice: { kind: 'bug', status: 'open', severity: 'high', images: ['assets/bugs/1.png'] } },
      { id: 't1', type: 'text', text: 'Fix it', x: 500, y: 0, width: 260, height: 100, vice: { kind: 'task', status: 'done', assignee: 'ali' } },
      { id: 'i1', type: 'file', file: 'assets/bugs/2.png', x: 500, y: 200, width: 260, height: 200 },
    ],
    edges: [{ id: 'e', fromNode: 't1', toNode: 'b1', label: 'fixes' }],
  };
  const o = outline(doc, { dir, name: 'Bugs', file: 'vice-board/Bugs.canvas' });
  assert.match(o, /# Bugs \(vice-board\/Bugs.canvas\): 3 cards, 1 open bug/);
  assert.match(o, /## Confirmed \(group g1\)\n- \[bug open high\] b1: Falls through floor \/ steps: jump at the cart \(images: .*1\.png\)/);
  assert.ok(o.includes(path.resolve(dir, 'assets/bugs/2.png')));
  assert.match(o, /- \S+: t1 -> b1 "fixes"/);
  const open = outline(doc, { dir, name: 'Bugs', statuses: ['open'] });
  assert.ok(!open.includes('t1:'));
  assert.equal(summary(doc).openBugs, 1);
  assert.equal(summary(doc).openTasks, 0);
});

test('workspace: topics from templates, rename, trash (never deletes), assets stay inside', async () => {
  const dir = path.join(tmp(), 'vice-board');
  const ws = new Workspace({ id: 'w', name: 'Game', dir }, { writeDelayMs: 5 });
  assert.equal(ws.createTopic('GDD', 'gdd'), 'GDD');
  assert.throws(() => ws.createTopic('gdd'), /already exists/);
  assert.equal(ws.store('gdd').nodes.filter((n) => n.type === 'group').length, 4, 'case-insensitive lookup');
  ws.createTopic('Bugs', 'bugs');
  assert.deepEqual(ws.topics().map((t) => t.name), ['Bugs', 'GDD']);
  ws.renameTopic('Bugs', 'Bugs - Dec');
  assert.ok(fs.existsSync(path.join(dir, 'Bugs - Dec.canvas')));
  const trashed = ws.trashTopic('Bugs - Dec');
  assert.ok(fs.existsSync(trashed) && trashed.includes('.trash'));
  const rel = ws.saveAsset('GDD', Buffer.from('png'), 'png', 'menu shot');
  assert.match(rel, /^assets\/gdd\/\d{8}-\d{6}-menu-shot\.png$/);
  assert.equal(fs.readFileSync(ws.resolveAsset(rel), 'utf8'), 'png');
  assert.throws(() => ws.resolveAsset('../../etc/passwd'), /outside/);
  assert.throws(() => topicFileName('  '), /needs a name/);
  assert.equal(topicFileName('A/B:C'), 'A-B-C');
  ws.close();
});
