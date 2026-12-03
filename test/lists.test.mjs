// Cards view: lists built from groups, cards added at the bottom, moved between lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLists, addCardOps, moveCardOps, addListOps, statusForList, kindForNewCard, listForStatus, PAD, GAP } from '../ui-src/lists.mjs';

const group = (id, label, x, height = 640) => ({ id, type: 'group', label, x, y: 0, width: 320, height });
const task = (id, x, y, status = 'todo', h = 100) => ({ id, type: 'text', text: id, x, y, width: 280, height: h, vice: { kind: 'task', status } });

function board() {
  return [
    group('todo', 'To do', 0),
    group('doing', 'Doing', 360),
    group('done', 'Done', 720),
    task('b', 20, 140),
    task('a', 20, 20),
    task('c', 380, 20, 'doing'),
    { id: 'loose', type: 'text', text: 'outside', x: 2000, y: 0, width: 200, height: 80 },
    { ...task('gone', 20, 300), vice: { kind: 'task', archived: true } },
  ];
}

/** Apply ops the way the store does (shallow merge, vice one level deeper). */
function apply(nodes, ops) {
  const out = nodes.map((n) => ({ ...n, vice: n.vice ? { ...n.vice } : undefined }));
  for (const o of ops) {
    if (o.op === 'addNode') out.push({ ...o.node });
    if (o.op === 'updateNode') {
      const n = out.find((x) => x.id === o.id);
      const { vice, ...rest } = o.patch;
      Object.assign(n, rest);
      if (vice) n.vice = { ...(n.vice || {}), ...vice };
    }
  }
  return out;
}

test('lists: top-level groups left to right, cards top to bottom, archived hidden, loose kept', () => {
  const m = buildLists(board());
  assert.deepEqual(m.lists.map((l) => l.group.label), ['To do', 'Doing', 'Done']);
  assert.deepEqual(m.lists[0].cards.map((c) => c.id), ['a', 'b']);
  assert.deepEqual(m.lists[1].cards.map((c) => c.id), ['c']);
  assert.deepEqual(m.loose.map((c) => c.id), ['loose']);
});

test('lists: a group inside a group is not a list of its own', () => {
  const nodes = [group('outer', 'Outer', 0), { ...group('inner', 'Inner', 10, 200), y: 10, width: 300 }, task('t', 20, 30)];
  const m = buildLists(nodes);
  assert.deepEqual(m.lists.map((l) => l.group.id), ['outer']);
  assert.deepEqual(m.lists[0].cards.map((c) => c.id), ['t']);
});

test('add a card: at the bottom of the list, full list width, list grows when needed', () => {
  const nodes = board();
  const m = buildLists(nodes);
  const { ops } = addCardOps(m.lists[0], { id: 'n1', text: 'Write the trailer script', kind: 'task', status: 'todo' });
  const add = ops[0].node;
  assert.equal(add.x, PAD);
  assert.equal(add.y, 140 + 100 + GAP);
  assert.equal(add.width, 320 - PAD * 2);
  assert.deepEqual(add.vice, { kind: 'task', status: 'todo' });
  assert.equal(ops.length, 1, 'list is tall enough');
  const after = buildLists(apply(nodes, ops));
  assert.deepEqual(after.lists[0].cards.map((c) => c.id), ['a', 'b', 'n1']);

  const short = buildLists([group('g', 'To do', 0, 100), task('x', 20, 20)]);
  const r = addCardOps(short.lists[0], { id: 'n2', text: 'x', kind: 'task' });
  const grow = r.ops.find((o) => o.op === 'updateNode' && o.id === 'g');
  assert.ok(grow && grow.patch.height >= r.ops[0].node.y + r.ops[0].node.height + PAD, 'group grew to hold the card');
});

test('add a card to an empty list: at the top; notes carry no status', () => {
  const m = buildLists(board());
  const { ops } = addCardOps(m.lists[2], { id: 'n', text: 'Idea', kind: 'note' });
  assert.equal(ops[0].node.y, PAD);
  assert.equal(ops[0].node.vice, undefined);
});

test('move a card to another list: restacks both lists and takes the list status', () => {
  const nodes = board();
  const ops = moveCardOps(buildLists(nodes), 'a', 'done', 0);
  const after = apply(nodes, ops);
  const m = buildLists(after);
  assert.deepEqual(m.lists[0].cards.map((c) => c.id), ['b']);
  assert.equal(after.find((n) => n.id === 'b').y, PAD, 'gap in the old list closed');
  assert.deepEqual(m.lists[2].cards.map((c) => c.id), ['a']);
  assert.equal(after.find((n) => n.id === 'a').vice.status, 'done');
  assert.equal(after.find((n) => n.id === 'a').x, 720 + PAD);
});

test('move within a list reorders; dropping in place does nothing', () => {
  const nodes = board();
  assert.deepEqual(moveCardOps(buildLists(nodes), 'a', 'todo', 0), []);
  const after = apply(nodes, moveCardOps(buildLists(nodes), 'a', 'todo', 1));
  assert.deepEqual(buildLists(after).lists[0].cards.map((c) => c.id), ['b', 'a']);
  assert.equal(after.find((n) => n.id === 'a').vice.status, 'todo', 'same list keeps the status');
});

test('move a card in between: lands at the index, the rest move down', () => {
  const nodes = board();
  const after = apply(nodes, moveCardOps(buildLists(nodes), 'c', 'todo', 1));
  assert.deepEqual(buildLists(after).lists[0].cards.map((c) => c.id), ['a', 'c', 'b']);
  assert.equal(after.find((n) => n.id === 'c').vice.status, 'todo');
});

test('a loose card can be dropped into a list', () => {
  const nodes = board();
  const after = apply(nodes, moveCardOps(buildLists(nodes), 'loose', 'doing', 5));
  const m = buildLists(after);
  assert.deepEqual(m.lists[1].cards.map((c) => c.id), ['c', 'loose']);
  assert.equal(m.loose.length, 0);
});

test('add a list: right of the others, same height', () => {
  const nodes = board();
  const [op] = addListOps(buildLists(nodes), nodes, { id: 'l', label: 'Blocked' });
  assert.equal(op.node.x, 720 + 320 + 40);
  assert.equal(op.node.height, 640);
  const [first] = addListOps(buildLists([]), [], { id: 'l', label: 'To do' });
  assert.equal(first.node.x, 0);
});

test('list names map to statuses', () => {
  assert.equal(statusForList('To do', 'task'), 'todo');
  assert.equal(statusForList('TODO', 'task'), 'todo');
  assert.equal(statusForList('In progress', 'task'), 'doing');
  assert.equal(statusForList('Done ✅', 'task'), 'done');
  assert.equal(statusForList('Fixed', 'bug'), 'fixed');
  assert.equal(statusForList("Won't fix", 'bug'), 'wontfix');
  assert.equal(statusForList('Confirmed', 'bug'), 'open');
  assert.equal(statusForList('Ideas for later', 'task'), null);
  assert.equal(statusForList('Done', 'note'), null);
  const m = buildLists(board());
  assert.equal(listForStatus(m.lists, 'task', 'doing').group.id, 'doing');
});

test('new card kind: like its list, else the board, else the list name', () => {
  const m = buildLists(board());
  assert.equal(kindForNewCard(m.lists[2], m.lists.flatMap((l) => l.cards)), 'task');
  const empty = buildLists([group('g', 'To do', 0)]);
  assert.equal(kindForNewCard(empty.lists[0], []), 'task');
  const notes = buildLists([group('g', 'Characters', 0)]);
  assert.equal(kindForNewCard(notes.lists[0], []), 'note');
  const bugs = buildLists([group('g', 'Bugs', 0)]);
  assert.equal(kindForNewCard(bugs.lists[0], []), 'bug');
});

test('applyOps: shows sent ops before the backend echoes them; applying twice changes nothing', async () => {
  const { applyOps } = await import('../ui-src/lists.mjs');
  const nodes = board();
  const m = buildLists(nodes);
  const a = addCardOps(m.lists[0], { id: 'n1', text: 'one', kind: 'task', status: 'todo' }).ops;
  const once = applyOps(nodes, a);
  // the second card is placed below the first one even before the server answered
  const b = addCardOps(buildLists(once).lists[0], { id: 'n2', text: 'two', kind: 'task', status: 'todo' }).ops;
  const twice = applyOps(applyOps(once, a), b);
  assert.equal(twice.filter((n) => n.id === 'n1').length, 1, 'no duplicate on re-apply');
  assert.deepEqual(buildLists(twice).lists[0].cards.map((c) => c.id), ['a', 'b', 'n1', 'n2']);
  const done = applyOps(nodes, [{ op: 'updateNode', id: 'a', patch: { vice: { status: 'done', archived: null } } }]);
  assert.equal(done.find((n) => n.id === 'a').vice.status, 'done');
  assert.equal(nodes.find((n) => n.id === 'a').vice.status, 'todo', 'input not mutated');
});
