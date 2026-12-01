'use strict';
// One "machine" running Board's backend with a mocked Vice and a Sync module that talks to a real
// vice-sync server. Reads JSON lines { id, kind: 'api'|'tool', name, args } on stdin and writes
// { id, ok, result | error } lines; also prints { event, channel, payload } for UI messages.
const path = require('path');
const Module = require('module');

const SERVER = process.env.SYNC_SERVER;
const TOKEN = process.env.SYNC_TOKEN;
const USER = JSON.parse(process.env.SYNC_USER);
const DATA = process.env.BOARD_DATA;

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const handlers = {};
const exportsMap = {};
const storage = {};
const vice = {
  moduleId: 'board',
  dataDir: DATA,
  ui: { send: (channel, payload) => (channel === 'sync-status' ? out({ event: true, channel, payload }) : null), open: async () => {}, isOpen: () => false },
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))) },
  activity: { show: async () => {}, update: async () => {}, close: async () => {} },
  exports: { handle: (n, fn) => (exportsMap[n] = fn) },
  modules: {
    isAvailable: (id) => id === 'sync',
    call: async (id, name, args) => {
      if (id !== 'sync') throw new Error('not available');
      if (name === 'session') return { server: SERVER, token: TOKEN, user: USER };
      if (name === 'request') {
        const { method, path: p, body } = args[0];
        const res = await fetch(SERVER + p, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        return data;
      }
      throw new Error('unknown');
    },
  },
  on: () => () => {},
  log: () => {},
};
const electron = {
  ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
  dialog: {},
  shell: { openPath: async () => '', showItemInFolder: () => {}, openExternal: async () => {} },
  app: { on: () => {} },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};
require(path.join(__dirname, '..', 'backend.js'));

let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    const run = msg.kind === 'tool' ? () => exportsMap[`tool:${msg.name}`]({ from: 'agent-tools' }, msg.args[0] || {}, { agent: 'claude', sessionId: 's' }) : () => handlers.api({}, msg.name, ...msg.args);
    Promise.resolve()
      .then(run)
      .then(
        (result) => out({ id: msg.id, ok: true, result }),
        (err) => out({ id: msg.id, ok: false, error: err.message })
      );
  }
});
out({ ready: true });
