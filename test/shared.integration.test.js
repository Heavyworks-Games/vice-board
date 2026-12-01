'use strict';
// SharedSpace (a whole shared project) against a real vice-sync server (wrangler dev, test users):
//   VICE_SYNC_TEST_SERVER=http://127.0.0.1:8799 node --test test/shared.integration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Workspace } = require('../lib/workspace');
const { SharedSpace } = require('../lib/shared');

const SERVER = process.env.VICE_SYNC_TEST_SERVER;
const skip = !SERVER && 'set VICE_SYNC_TEST_SERVER to a vice-sync dev server';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vice-space-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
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
    await sleep(40);
  }
}
async function api(method, p, token, body) {
  const res = await fetch(SERVER + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${data.error}`);
  return data;
}
const sign = async (gh) => (await api('POST', '/v1/auth/github', null, { accessToken: gh })).token;

/** One person: a workspace folder wired like Board does (hooks -> space). */
function person(token, role) {
  const p = { token, role, statuses: [], space: null };
  p.ws = new Workspace(
    { id: 'w', name: 'W', dir: path.join(tmp(), 'vice-board') },
    {
      writeDelayMs: 5,
      onTopicChange: (_ws, topic, _store, info) => p.space && !(info && (info.remote || info.meta || info.saveError)) && p.space.onLocalChange(topic),
      onTopicsChange: () => p.space && p.space.onLocalTopics(),
    }
  );
  p.join = (spaceId) => {
    p.space = new SharedSpace({ workspace: p.ws, spaceId, role: p.role, session: async () => ({ server: SERVER, token: p.token }), onStatus: (s) => p.statuses.push(s.status) });
    return p.space.start();
  };
  return p;
}
const names = (p) => p.ws.topicNames();

test('a shared project: all boards, new boards, renames, trash, images, offline, restart, viewer', { skip }, async () => {
  const ali = person(await sign('gh-ali'), 'owner');
  const ayse = person(await sign('gh-ayse'), 'editor');
  const can = person(await sign('gh-can'), 'viewer');

  // Ali's project already has two boards, one with a screenshot
  ali.ws.createTopic('GDD', 'gdd');
  ali.ws.createTopic('Bugs', 'bugs');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const rel = ali.ws.saveAsset('Bugs', png, 'png', 'floor');
  ali.ws.store('Bugs').apply([{ op: 'addNode', node: { id: 'bug1', type: 'text', text: 'Falls through floor', x: 20, y: 20, vice: { kind: 'bug', status: 'open', images: [rel] } } }]);
  const { board } = await api('POST', '/v1/boards', ali.token, { title: 'Food Cart' });
  await ali.join(board.id);
  ali.space.pushAll();
  await until(() => ali.space.status === 'online' && ali.space.assets.has(rel), 'ali online with the image uploaded');

  for (const [p, role] of [
    [ayse, 'editor'],
    [can, 'viewer'],
  ]) {
    const code = (await api('POST', `/v1/boards/${board.id}/invites`, ali.token, { role })).invite.code;
    await api('POST', `/v1/invites/${code}/accept`, p.token);
    await p.join(board.id);
  }

  // Ayşe and Can get every board, with the same content and the screenshot
  await until(() => names(ayse).join() === 'Bugs,GDD' && ayse.ws.store('GDD').nodes.length === 20 && ayse.ws.store('Bugs').node('bug1'), 'ayse has both boards');
  await until(() => fs.existsSync(ayse.ws.resolveAsset(rel)), 'ayse has the screenshot');
  assert.deepEqual(fs.readFileSync(ayse.ws.resolveAsset(rel)), png);
  await until(() => names(can).join() === 'Bugs,GDD', 'can has both boards');

  // a new board created by Ayşe appears for Ali; Ali renames it; Ayşe sees the new name
  ayse.ws.createTopic('Playtest 12 Dec', 'playtest');
  await until(() => names(ali).includes('Playtest 12 Dec') && ali.ws.store('Playtest 12 Dec').nodes.length === 4, 'ali sees the new board');
  ali.ws.renameTopic('Playtest 12 Dec', 'Playtest #1');
  await until(() => names(ayse).includes('Playtest #1') && !names(ayse).includes('Playtest 12 Dec'), 'ayse sees the rename');
  assert.ok(ayse.ws.store('Playtest #1').meta().topicId, 'the board keeps its id across the rename');

  // live edits both ways, in different boards
  ayse.ws.store('Bugs').apply([{ op: 'updateNode', id: 'bug1', patch: { vice: { status: 'fixed' } } }]);
  ali.ws.store('GDD').apply([{ op: 'addNode', node: { id: 'idea1', type: 'text', text: 'Night market level', x: 0, y: 900 } }]);
  await until(() => ali.ws.store('Bugs').node('bug1').vice.status === 'fixed', 'ali sees the fix');
  await until(() => ayse.ws.store('GDD').node('idea1'), 'ayse sees the idea');

  // the viewer's edits stay local
  can.ws.store('GDD').apply([{ op: 'addNode', node: { id: 'v1', type: 'text', text: 'viewer', x: 0, y: 0 } }]);
  can.ws.createTopic('Viewer board', 'blank');
  await sleep(400);
  assert.equal(ali.ws.store('GDD').node('v1'), null);
  assert.ok(!names(ali).includes('Viewer board'));

  // trash: Ali moves "Playtest #1" to the trash; Ayşe's copy goes to her .trash, nothing is deleted
  ali.space.removeTopic('Playtest #1');
  ali.ws.trashTopic('Playtest #1');
  await until(() => !names(ayse).includes('Playtest #1'), 'ayse loses the trashed board');
  assert.ok(fs.readdirSync(path.join(ayse.ws.dir, '.trash')).some((f) => f.startsWith('Playtest #1')), 'kept in .trash');

  // offline: Ayşe's connection drops; both edit; they merge on reconnect
  ayse.space.socket.terminate();
  ayse.ws.store('Bugs').apply([{ op: 'addNode', node: { id: 'off1', type: 'text', text: 'written offline', x: 600, y: 600 } }]);
  ali.ws.store('Bugs').apply([{ op: 'updateNode', id: 'bug1', patch: { text: 'Falls through floor near the pier' } }]);
  await until(() => ali.ws.store('Bugs').node('off1'), 'ali gets the offline card');
  await until(() => ayse.ws.store('Bugs').node('bug1').text.includes('pier'), 'ayse gets ali edit');

  // restart: Ayşe closes Vice, a board changes meanwhile (git pull), Vice starts again
  ayse.space.close();
  ayse.ws.store('GDD').apply([{ op: 'addNode', node: { id: 'git1', type: 'text', text: 'from git', x: 0, y: 1200 } }]);
  ayse.ws.flushAll();
  await ayse.join(board.id);
  assert.equal(ayse.space.hadState, true);
  await until(() => ali.ws.store('GDD').node('git1'), 'the edit made while closed reaches ali');
  assert.ok(ayse.ws.store('Bugs').node('off1'), 'nothing lost');

  for (const p of [ali, ayse, can]) {
    p.space.close();
    p.ws.close();
  }
});
