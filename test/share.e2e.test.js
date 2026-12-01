'use strict';
// Board's project sharing across three "machines" (processes) and a real vice-sync server:
//   VICE_SYNC_TEST_SERVER=http://127.0.0.1:8799 node --test test/share.e2e.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = process.env.VICE_SYNC_TEST_SERVER;
const skip = !SERVER && 'set VICE_SYNC_TEST_SERVER to a vice-sync dev server';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signIn(gh) {
  const res = await fetch(`${SERVER}/v1/auth/github`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accessToken: gh }) });
  return res.json();
}

function machine(session) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-board-machine-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'testkit', 'board-proc.js')], {
    env: { ...process.env, SYNC_SERVER: SERVER, SYNC_TOKEN: session.token, SYNC_USER: JSON.stringify(session.user), BOARD_DATA: data },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  const events = [];
  let ready;
  const readyP = new Promise((r) => (ready = r));
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (msg.ready) ready();
      else if (msg.event) events.push(msg.payload);
      else if (waiting.has(msg.id)) {
        waiting.get(msg.id)(msg);
        waiting.delete(msg.id);
      }
    }
  });
  let n = 0;
  const call = (kind, name, ...args) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error))));
      child.stdin.write(JSON.stringify({ id, kind, name, args }) + '\n');
    });
  return { api: (name, ...a) => call('api', name, ...a), tool: (name, args) => call('tool', name, args), events, ready: readyP, kill: () => child.kill() };
}

async function until(fn, what, ms = 10000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(60);
  }
}

const topicsOf = async (m, wsId) => (await m.api('state')).workspaces.find((w) => w.id === wsId).topics.map((t) => t.name);

test('share a whole project, join with a code, people and agents edit live, view-only, stop sharing', { skip }, async () => {
  const ali = machine(await signIn('gh-ali'));
  const ayse = machine(await signIn('gh-ayse'));
  const can = machine(await signIn('gh-can'));
  try {
    await Promise.all([ali.ready, ayse.ready, can.ready]);
    const project = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proj-')), 'Food Cart Demo');
    fs.mkdirSync(project);

    // Ali: a project with two boards, shared as a whole
    const { workspace } = await ali.api('addWorkspacePath', project);
    await ali.api('createTopic', workspace.id, 'GDD', 'gdd');
    await ali.api('createTopic', workspace.id, 'Bugs', 'bugs');
    const { invite } = await ali.api('shareWorkspace', workspace.id, 'editor');
    assert.match(invite.code, /^HW-/);
    await until(async () => (await ali.api('state')).workspaces.find((w) => w.id === workspace.id).shared.status === 'online', 'ali online');
    const viewerInvite = await ali.api('createInvite', workspace.id, 'viewer');

    // Ayşe joins: the project shows up as its own workspace with both boards
    const joined = await ayse.api('joinWithCode', invite.code.toLowerCase());
    const st = await ayse.api('state');
    const aw = st.workspaces.find((w) => w.id === joined.workspaceId);
    assert.equal(aw.name, 'Food Cart Demo');
    assert.equal(aw.joined, true);
    await until(async () => (await topicsOf(ayse, joined.workspaceId)).join() === 'Bugs,GDD', 'ayse has both boards');
    await until(async () => (await ayse.api('openTopic', joined.workspaceId, 'GDD')).nodes.length === 20, 'ayse has the GDD content');

    // Ayşe creates a board; Ali gets it. Her agent adds a bug; Ali's agent reads it.
    await ayse.api('createTopic', joined.workspaceId, 'Ideas', 'blank');
    await until(async () => (await topicsOf(ali, workspace.id)).includes('Ideas'), 'ali sees the new board');
    const r = await ayse.tool('add', { topic: 'Food Cart Demo/Bugs', kind: 'bug', text: 'Pitch card is empty', group: 'New' });
    const id = /Added bug (\w+)/.exec(r)[1];
    await until(async () => (await ali.api('openTopic', workspace.id, 'Bugs')).nodes.some((n) => n.id === id), 'ali sees the agent bug');
    assert.match(await ali.tool('read', { topic: 'Food Cart Demo/Bugs', kinds: ['bug'] }), /Pitch card is empty/);

    // the sharing panel
    const sharing = await ali.api('sharing', workspace.id);
    assert.deepEqual(sharing.members.map((m) => [m.login, m.role]), [
      ['ali', 'owner'],
      ['ayse', 'editor'],
    ]);

    // Can joins as viewer: reads everything, can't change anything (nor can his agent)
    const cj = await can.api('joinWithCode', viewerInvite.code);
    await until(async () => (await topicsOf(can, cj.workspaceId)).length === 3, 'can has all boards');
    await assert.rejects(can.api('apply', cj.workspaceId, 'GDD', [{ op: 'addNode', node: { type: 'text', text: 'x' } }]), /view-only/);
    await assert.rejects(can.api('createTopic', cj.workspaceId, 'Mine', 'blank'), /view-only/);
    await assert.rejects(can.tool('add', { topic: 'Food Cart Demo/GDD', kind: 'note', text: 'x' }), /view-only/);
    assert.match(await can.tool('read', { topic: 'Food Cart Demo/Bugs' }), /Pitch card is empty/);

    // joining again on the same machine opens the existing copy
    assert.equal((await ayse.api('joinWithCode', invite.code)).existed, true);

    // Ali stops sharing: everyone keeps a local copy; Ayşe sees the project deleted
    await ali.api('stopSharing', workspace.id);
    assert.equal((await ali.api('state')).workspaces.find((w) => w.id === workspace.id).shared, null);
    await until(() => ayse.events.some((e) => e.workspaceId === joined.workspaceId && e.status === 'deleted'), 'ayse sees the project deleted');
    assert.equal((await topicsOf(ayse, joined.workspaceId)).length, 3, 'ayse keeps her copy');
  } finally {
    ali.kill();
    ayse.kill();
    can.kill();
  }
});
