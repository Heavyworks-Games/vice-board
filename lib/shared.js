'use strict';
// A shared workspace (a whole project: GDD, Bugs, every board in it): binds a local Workspace
// folder to one Yjs document that a vice-sync server relays between everyone on the project.
//
//   Y doc
//     topics:   topicId -> Y.Map { name, nodes: Y.Map(id -> node), edges: Y.Map(id -> edge) }
//     deleted:  topicId -> true      (tombstones: boards moved to the trash by someone)
//     assets:   workspace-relative path -> { sha, mime, size }   (images, content-addressed)
//
//   local edits (UI, agents, git pull) -> pushTopic()  -> Y -> server -> others
//   others' edits                      -> pullRemote() -> .canvas files (+ UI)
//
// Every board file carries a stable topic id in its metadata, so renames follow the board. The Y
// document is saved under <workspace>/.vice-sync/ so offline edits survive a restart and merge
// when the connection comes back. Deleting only ever happens through removeTopic() (an explicit
// "move to trash"), never because a file went missing; remote deletions move the local file to
// the workspace's .trash folder.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Y = require('yjs');
const syncProtocol = require('y-protocols/sync');
const awarenessProtocol = require('y-protocols/awareness');
const encoding = require('lib0/encoding');
const decoding = require('lib0/decoding');

const MSG_SYNC = 0;
const MSG_AWARENESS = 1;
const LOCAL = 'local';
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
const WRITE_ROLES = new Set(['owner', 'editor']);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const newTopicId = () => crypto.randomBytes(8).toString('hex');

/** Asset paths a set of nodes references (image cards and bug / task screenshots). */
function assetRefs(nodes) {
  const out = new Set();
  for (const n of nodes) {
    if (n.type === 'file' && n.file) out.add(n.file);
    for (const p of (n.vice && Array.isArray(n.vice.images) ? n.vice.images : [])) out.add(p);
  }
  return out;
}

function uniqueName(ws, base) {
  let name = base;
  for (let i = 2; ws.findTopic(name); i++) name = `${base} (${i})`;
  return name;
}

class SharedSpace {
  /**
   * @param {object} o
   * @param {import('./workspace').Workspace} o.workspace
   * @param {string} o.spaceId          the vice-sync board id of this project
   * @param {() => Promise<{ server, token, user }>} o.session
   * @param {string} [o.role]
   * @param {(status) => void} [o.onStatus]
   */
  constructor({ workspace, spaceId, session, role = 'editor', onStatus = () => {}, WebSocket, fetchImpl = fetch }) {
    this.ws = workspace;
    this.spaceId = spaceId;
    this.session = session;
    this.role = role;
    this.onStatus = onStatus;
    this.WS = WebSocket || require('ws');
    this.fetch = fetchImpl;
    this.status = 'connecting';
    this.people = [];
    this.closed = false;
    this.socket = null;
    this.retry = 0;
    this.retryTimer = null;
    this.saveTimer = null;
    this.synced = false;
    this.applying = 0; // > 0 while remote changes are written to disk (their hooks are ignored)
    this.uploading = new Set();
    this.downloading = new Set();
    this.onTopicsChanged = null;
    this.onAssets = null;

    this.doc = new Y.Doc();
    this.topics = this.doc.getMap('topics');
    this.deleted = this.doc.getMap('deleted');
    this.assets = this.doc.getMap('assets');
    this.awareness = new awarenessProtocol.Awareness(this.doc);

    this.stateFile = path.join(workspace.dir, '.vice-sync', `${spaceId}.ydoc`);
    this.hadState = false;
    try {
      Y.applyUpdate(this.doc, fs.readFileSync(this.stateFile), 'disk');
      this.hadState = true;
    } catch {
      /* first time on this machine */
    }
    this.doc.on('update', (update, origin) => this.onDocUpdate(update, origin));
    this.awareness.on('update', ({ added, updated, removed }, origin) => this.onAwareness(added, updated, removed, origin));
  }

  get writable() {
    return WRITE_ROLES.has(this.role);
  }

  // ------------------------------------------------------------------ topic ids

  /** Stable id of a local board (stored in the file's metadata), created on first use. */
  topicId(name) {
    const store = this.ws.store(name);
    let id = store.meta().topicId;
    if (!id) {
      id = newTopicId();
      this.applying++;
      try {
        store.setMeta({ topicId: id });
      } finally {
        this.applying--;
      }
    }
    return id;
  }

  /** topicId -> local board name, for the boards in the folder. */
  localIndex() {
    const idx = new Map();
    for (const name of this.ws.topicNames()) {
      try {
        const id = this.ws.store(name).meta().topicId;
        if (id) idx.set(id, name);
      } catch {
        /* unreadable file */
      }
    }
    return idx;
  }

  // ------------------------------------------------------------------ local -> Y

  /** Called by Board for every local change of a board (UI, agents, git pull). */
  onLocalChange(name) {
    if (this.applying || this.closed) return;
    this.pushTopic(name);
  }

  pushTopic(name) {
    if (!this.writable || this.closed) return;
    let store;
    try {
      store = this.ws.store(name);
    } catch {
      return;
    }
    const id = this.topicId(name);
    if (this.deleted.has(id)) return; // someone trashed it; pullRemote moves ours away
    this.doc.transact(() => {
      let t = this.topics.get(id);
      if (!t) {
        t = new Y.Map();
        this.topics.set(id, t);
        t.set('nodes', new Y.Map());
        t.set('edges', new Y.Map());
      }
      if (t.get('name') !== name) t.set('name', name);
      const nodes = t.get('nodes');
      const edges = t.get('edges');
      const ids = new Set();
      for (const n of store.nodes) {
        ids.add(n.id);
        if (!same(nodes.get(n.id), n)) nodes.set(n.id, n);
      }
      for (const k of [...nodes.keys()]) if (!ids.has(k)) nodes.delete(k);
      const eids = new Set();
      for (const e of store.edges) {
        eids.add(e.id);
        if (!same(edges.get(e.id), e)) edges.set(e.id, e);
      }
      for (const k of [...edges.keys()]) if (!eids.has(k)) edges.delete(k);
    }, LOCAL);
    this.uploadMissingAssets();
  }

  /** Boards were added / renamed in the folder (by Board or a watcher): push unless it was us. */
  onLocalTopics() {
    if (this.applying || this.closed) return;
    this.pushAll();
  }

  /** Every board in the folder (new boards, boards edited while Vice was closed). */
  pushAll() {
    for (const name of this.ws.topicNames()) this.pushTopic(name);
  }

  /** The user moved a board to the trash: remove it for everyone (others keep it in .trash). */
  removeTopic(name) {
    if (!this.writable) return;
    const id = this.ws.store(name).meta().topicId;
    if (!id) return;
    this.doc.transact(() => {
      this.topics.delete(id);
      this.deleted.set(id, true);
    }, LOCAL);
  }

  // ------------------------------------------------------------------ Y -> local

  pullRemote() {
    if (this.closed) return;
    this.applying++;
    let changed = false;
    try {
      const local = this.localIndex();
      // boards someone moved to the trash
      for (const [id, name] of local) {
        if (this.deleted.has(id) && !this.topics.has(id)) {
          try {
            this.ws.trashTopic(name);
            changed = true;
          } catch {
            /* already gone */
          }
          local.delete(id);
        }
      }
      for (const [id, t] of this.topics) {
        if (!(t instanceof Y.Map)) continue;
        const remoteName = String(t.get('name') || 'Board');
        let name = local.get(id);
        if (!name) {
          // a board someone else created
          name = this.ws.findTopic(remoteName) ? uniqueName(this.ws, remoteName) : remoteName;
          this.ws.createTopic(name, 'blank');
          this.ws.store(name).setMeta({ topicId: id });
          changed = true;
        } else if (name !== remoteName && !this.ws.findTopic(remoteName)) {
          // renamed by someone else
          try {
            name = this.ws.renameTopic(name, remoteName);
            changed = true;
          } catch {
            /* keep our name */
          }
        }
        const store = this.ws.store(name);
        const nodesMap = t.get('nodes');
        const edgesMap = t.get('edges');
        if (!nodesMap || !edgesMap) continue;
        const remote = new Map([...nodesMap.entries()]);
        const order = store.nodes.map((n) => n.id).filter((nid) => remote.has(nid));
        const known = new Set(order);
        const newcomers = [...remote.keys()]
          .filter((nid) => !known.has(nid))
          .sort((a, b) => {
            const A = remote.get(a);
            const B = remote.get(b);
            return (A.type === 'group' ? 0 : 1) - (B.type === 'group' ? 0 : 1) || ((A.vice || {}).createdAt || 0) - ((B.vice || {}).createdAt || 0);
          });
        const nodes = [...order, ...newcomers].map((nid) => remote.get(nid));
        const edges = [...edgesMap.values()].filter((e) => remote.has(e.fromNode) && remote.has(e.toNode));
        if (!same(nodes, store.nodes) || !same(edges, store.edges)) store.replaceFromRemote(nodes, edges);
      }
    } finally {
      this.applying--;
    }
    if (changed && this.onTopicsChanged) this.onTopicsChanged();
    this.downloadMissingAssets();
  }

  onDocUpdate(update, origin) {
    this.scheduleStateSave();
    if (origin === 'remote') this.pullRemote();
    if (origin === 'remote' || origin === 'disk') return;
    if (this.socket && this.socket.readyState === 1 && this.synced) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      this.send(encoding.toUint8Array(enc));
    }
  }

  scheduleStateSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveState(), 500);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  saveState() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, Y.encodeStateAsUpdate(this.doc));
      fs.renameSync(tmp, this.stateFile);
    } catch {
      /* best effort; the server has the content */
    }
  }

  // ------------------------------------------------------------------ assets

  allNodes() {
    const out = [];
    for (const name of this.ws.topicNames()) {
      try {
        out.push(...this.ws.store(name).nodes);
      } catch {
        /* unreadable */
      }
    }
    return out;
  }

  async uploadMissingAssets() {
    if (!this.writable) return;
    const s = await this.session();
    if (!s.token) return;
    for (const rel of assetRefs(this.allNodes())) {
      if (this.assets.has(rel) || this.uploading.has(rel)) continue;
      let abs;
      try {
        abs = this.ws.resolveAsset(rel);
      } catch {
        continue;
      }
      const ext = path.extname(rel).slice(1).toLowerCase();
      if (!MIME[ext] || !fs.existsSync(abs)) continue;
      this.uploading.add(rel);
      try {
        const data = fs.readFileSync(abs);
        const sha = crypto.createHash('sha256').update(data).digest('hex');
        const res = await this.fetch(`${s.server}/v1/boards/${this.spaceId}/assets/${sha}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': MIME[ext] },
          body: data,
        });
        if (res.ok && !this.closed) this.doc.transact(() => this.assets.set(rel, { sha, mime: MIME[ext], size: data.length }), LOCAL);
      } catch {
        /* offline: retried on the next change / reconnect */
      } finally {
        this.uploading.delete(rel);
      }
    }
  }

  async downloadMissingAssets() {
    const s = await this.session();
    if (!s.token) return;
    let got = false;
    for (const [rel, info] of this.assets.entries()) {
      if (this.downloading.has(rel) || !info || !/^[0-9a-f]{64}$/.test(info.sha)) continue;
      let abs;
      try {
        abs = this.ws.resolveAsset(rel);
      } catch {
        continue; // a path that would leave the workspace: never written
      }
      if (fs.existsSync(abs)) continue;
      this.downloading.add(rel);
      try {
        const res = await this.fetch(`${s.server}/v1/boards/${this.spaceId}/assets/${info.sha}`, { headers: { Authorization: `Bearer ${s.token}` } });
        if (!res.ok) continue;
        const data = Buffer.from(await res.arrayBuffer());
        if (crypto.createHash('sha256').update(data).digest('hex') !== info.sha) continue;
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, data);
        got = true;
      } catch {
        /* offline */
      } finally {
        this.downloading.delete(rel);
      }
    }
    if (got && this.onAssets) this.onAssets();
  }

  // ------------------------------------------------------------------ connection

  setStatus(status, extra = {}) {
    this.status = status;
    this.onStatus({ status, role: this.role, people: this.people, ...extra });
  }

  /** Start syncing; boards edited while Vice was closed are folded in first. */
  start() {
    if (this.hadState) this.pushAll();
    return this.connect();
  }

  async connect() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    const s = await this.session();
    if (!s.token) {
      this.setStatus('signed-out');
      return;
    }
    const url = `${s.server.replace(/^http/, 'ws')}/v1/boards/${this.spaceId}/sync`;
    this.setStatus(this.synced ? 'reconnecting' : 'connecting');
    const ws = new this.WS(url, { headers: { Authorization: `Bearer ${s.token}` } });
    ws.binaryType = 'arraybuffer';
    this.socket = ws;
    this.synced = false;
    ws.on('unexpected-response', (_req, res) => {
      const code = res.statusCode;
      this.socket = null;
      if (code === 401) this.setStatus('signed-out');
      else if (code === 404 || code === 403) this.setStatus('removed');
      else this.scheduleRetry();
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    });
    ws.on('open', () => {
      this.retry = 0;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeSyncStep1(enc, this.doc);
      this.send(encoding.toUint8Array(enc));
      this.sendAwareness();
    });
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('close', (code) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.synced = false;
      this.people = [];
      if (this.closed) return;
      if (code === 4004) return this.setStatus('deleted');
      this.scheduleRetry(code === 4003 ? 200 : undefined);
    });
    ws.on('error', () => {
      /* 'close' follows */
    });
  }

  scheduleRetry(ms) {
    if (this.closed) return;
    const delay = ms != null ? ms : Math.min(30000, 1000 * 2 ** Math.min(this.retry++, 5));
    this.setStatus('offline', { retryInMs: delay });
    this.retryTimer = setTimeout(() => this.connect(), delay);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  send(data) {
    try {
      if (this.socket && this.socket.readyState === 1) this.socket.send(data);
    } catch {
      /* closing */
    }
  }

  onMessage(data, isBinary) {
    if (!isBinary) {
      if (String(data) === 'readonly' && this.role !== 'owner') {
        this.role = 'viewer';
        this.setStatus('online');
      }
      return;
    }
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const type = decoding.readVarUint(decoder);
    if (type === MSG_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      const kind = syncProtocol.readSyncMessage(decoder, enc, this.doc, 'remote');
      if (encoding.length(enc) > 1) this.send(encoding.toUint8Array(enc));
      if (kind === syncProtocol.messageYjsSyncStep2 && !this.synced) {
        this.synced = true;
        // send everything we have (including offline edits), then bring the folder up to date
        const enc2 = encoding.createEncoder();
        encoding.writeVarUint(enc2, MSG_SYNC);
        syncProtocol.writeSyncStep2(enc2, this.doc);
        this.send(encoding.toUint8Array(enc2));
        this.pullRemote();
        this.pushAll();
        this.setStatus('online');
      }
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), 'remote');
    }
  }

  // ------------------------------------------------------------------ presence

  setPresence(state) {
    this.awareness.setLocalState(state);
  }

  sendAwareness() {
    if (!this.awareness.getLocalState()) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MSG_AWARENESS);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
    this.send(encoding.toUint8Array(enc));
  }

  onAwareness(_added, _updated, _removed, origin) {
    if (origin !== 'remote') this.sendAwareness();
    const people = [];
    for (const [id, st] of this.awareness.getStates()) if (id !== this.doc.clientID && st && st.user) people.push(st.user);
    const changed = !same(people, this.people);
    this.people = people;
    if (changed && this.status === 'online') this.setStatus('online');
  }

  // ------------------------------------------------------------------ lifecycle

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.saveState();
    try {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    } catch {
      /* ignore */
    }
    if (this.socket) {
      try {
        this.socket.close(1000);
      } catch {
        /* ignore */
      }
    }
    this.socket = null;
    this.awareness.destroy(); // stops its timer
    this.doc.destroy();
  }
}

module.exports = { SharedSpace, assetRefs };
