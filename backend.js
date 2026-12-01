'use strict';
// Board - a Vice module: design boards, bug collection and task lists for people and AI agents.
// Boards are JSON Canvas files in a workspace folder (usually <project>/vice-board/).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vice = require('vice');
const { ipcMain, dialog, shell, app } = require('electron');

const C = require('./lib/canvas');
const { outline, summary, oneLine } = require('./lib/outline');
const { place, sizeForText, overlaps } = require('./lib/layout');
const { Workspace, BOARD_DIR } = require('./lib/workspace');
const { TEMPLATES } = require('./lib/templates');
const { toMarkdown } = require('./lib/export');
const { SharedSpace } = require('./lib/shared');

const PERSONAL_ID = 'personal';
const WRITE_ROLES = new Set(['owner', 'editor']);
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' };
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_IMAGES = 6;
const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_BATCH = 50;

// ------------------------------------------------------------------------------ settings

const DEFAULTS = { workspaces: [], last: null, showActivity: true, shares: {} };

function getSettings() {
  const s = vice.storage.get('settings', {}) || {};
  return { ...DEFAULTS, ...s, workspaces: Array.isArray(s.workspaces) ? s.workspaces : [], shares: s.shares && typeof s.shares === 'object' ? s.shares : {} };
}

function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  vice.storage.set('settings', next);
  return next;
}

// ------------------------------------------------------------------------------ workspaces

const workspaces = new Map(); // id -> Workspace

function wsHooks() {
  return {
    onTopicChange: (ws, topic, store, info) => {
      const sp = spaces.get(ws.id);
      if (sp && !(info && (info.remote || info.meta || info.saveError))) sp.onLocalChange(topic);
      broadcastTopic(ws, topic, store, info);
    },
    onTopicsChange: (ws) => {
      const sp = spaces.get(ws.id);
      if (sp) sp.onLocalTopics();
      safeSend('topics', { workspaceId: ws.id });
    },
  };
}

function personalDef() {
  return { id: PERSONAL_ID, name: getSettings().personalName || 'Personal', dir: path.join(vice.dataDir, 'boards') };
}

function loadWorkspaces() {
  const defs = [personalDef(), ...getSettings().workspaces];
  const shares = getSettings().shares;
  for (const def of defs) {
    if (!def || !def.id || !def.dir || workspaces.has(def.id)) continue;
    const ws = new Workspace(def, wsHooks());
    ws.joined = !!(shares[def.id] && shares[def.id].joined);
    workspaces.set(def.id, ws);
  }
}

function persistWorkspaces() {
  saveSettings({ workspaces: [...workspaces.values()].filter((w) => w.id !== PERSONAL_ID).map((w) => w.toJSON()) });
}

function getWs(id) {
  const ws = workspaces.get(id);
  if (!ws) throw new Error(`Unknown workspace ${id}`);
  return ws;
}

function addWorkspaceFolder(folder) {
  const raw = String(folder || '').trim();
  // never resolve a relative / empty path against the backend's cwd (the module folder)
  if (!raw || !path.isAbsolute(raw)) throw new Error('Pick a folder (an absolute path).');
  const abs = path.resolve(raw);
  let isDir = false;
  try {
    isDir = fs.statSync(abs).isDirectory();
  } catch {
    /* missing */
  }
  if (!isDir) throw new Error(`Folder not found: ${abs}`);
  // A folder that already holds .canvas files is used as is (an Obsidian vault folder, an
  // existing vice-board folder); otherwise it is a project and boards go to <project>/vice-board.
  const hasCanvas = (() => {
    try {
      return fs.readdirSync(abs).some((f) => f.toLowerCase().endsWith('.canvas'));
    } catch {
      return false;
    }
  })();
  const isBoardDir = hasCanvas || path.basename(abs).toLowerCase() === BOARD_DIR;
  const dir = isBoardDir ? abs : path.join(abs, BOARD_DIR);
  for (const w of workspaces.values()) if (w.dir.toLowerCase() === dir.toLowerCase()) return w;
  const projectPath = isBoardDir ? path.dirname(abs) : abs;
  const id = crypto.createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 10);
  const ws = new Workspace({ id, name: path.basename(projectPath) || abs, dir, projectPath }, wsHooks());
  workspaces.set(id, ws);
  persistWorkspaces();
  return ws;
}

function workspaceView(ws) {
  return { id: ws.id, name: ws.name, dir: ws.dir, projectPath: ws.projectPath, personal: ws.id === PERSONAL_ID, joined: !!ws.joined, exists: ws.exists(), topics: ws.topics(), shared: shareView(ws) };
}

// ------------------------------------------------------------------------------ UI events

function safeSend(channel, payload) {
  try {
    vice.ui.send(channel, payload);
  } catch {
    /* no UI */
  }
}

function topicPayload(ws, topic, store, extra = {}) {
  return {
    workspaceId: ws.id,
    topic,
    rev: store.rev,
    nodes: store.nodes,
    edges: store.edges,
    canUndo: store.canUndo(),
    canRedo: store.canRedo(),
    loadError: store.loadError,
    shared: shareView(ws),
    ...extra,
  };
}

// ------------------------------------------------------------------------------ sharing (Sync module)
// A whole workspace (project) is shared: every board in it syncs live, including new ones.

const spaces = new Map(); // workspaceId -> SharedSpace

async function syncSession() {
  if (!avail('sync')) return { server: null, token: null, user: null };
  try {
    return (await vice.modules.call('sync', 'session', [])) || { token: null };
  } catch {
    return { server: null, token: null, user: null };
  }
}

async function syncRequest(method, p, body) {
  if (!avail('sync')) throw new Error('Install the Sync module to share projects.');
  return vice.modules.call('sync', 'request', [{ method, path: p, body }]);
}

function shareOf(wsId) {
  return getSettings().shares[wsId] || null;
}

function setShare(wsId, share) {
  const shares = { ...getSettings().shares };
  if (share) shares[wsId] = share;
  else delete shares[wsId];
  saveSettings({ shares });
}

function shareView(ws) {
  const share = shareOf(ws.id);
  if (!share) return null;
  const sp = spaces.get(ws.id);
  return { id: share.id, server: share.server, title: share.title, role: sp ? sp.role : share.role || 'editor', status: sp ? sp.status : 'stopped', people: sp ? sp.people : [] };
}

function colorFor(login) {
  let h = 0;
  for (const ch of String(login || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 70% 55%)`;
}

/** Start (or restart) the live sync of a shared workspace. */
function startSpace(ws) {
  const share = shareOf(ws.id);
  if (!share || !share.id) return null;
  const old = spaces.get(ws.id);
  if (old) old.close();
  const sp = new SharedSpace({
    workspace: ws,
    spaceId: share.id,
    role: share.role || 'editor',
    session: async () => {
      const s = await syncSession();
      // a project belongs to the server it was shared on
      return s.server === share.server ? s : { server: share.server, token: null, user: null };
    },
    onStatus: (st) => {
      if (st.status === 'online') {
        syncSession().then((s) => s.user && !sp.closed && sp.setPresence({ user: { login: s.user.login, name: s.user.name || s.user.login, color: colorFor(s.user.login) } }));
        if (st.role && st.role !== (shareOf(ws.id) || {}).role) setShare(ws.id, { ...shareOf(ws.id), role: st.role });
      }
      safeSend('sync-status', { workspaceId: ws.id, ...st });
    },
  });
  sp.onTopicsChanged = () => safeSend('topics', { workspaceId: ws.id });
  sp.onAssets = () => safeSend('assets', { workspaceId: ws.id });
  spaces.set(ws.id, sp);
  sp.start().catch(() => {});
  return sp;
}

function stopSpace(ws) {
  const sp = spaces.get(ws.id);
  if (sp) sp.close();
  spaces.delete(ws.id);
}

function startAllSpaces() {
  for (const ws of workspaces.values()) if (shareOf(ws.id)) startSpace(ws);
}

/** View-only shared projects refuse changes (UI and agents alike). */
function assertWritable(ws) {
  const sp = spaces.get(ws.id);
  const share = shareOf(ws.id);
  const role = sp ? sp.role : share && share.role;
  if (share && !['owner', 'editor'].includes(role)) throw new Error('This shared project is view-only for you.');
}

function broadcastTopic(ws, topic, store, info = {}) {
  safeSend('topic', topicPayload(ws, topic, store, { external: !!info.external, by: info.actor || null, saveError: info.saveError || null }));
}

// ------------------------------------------------------------------------------ UI api

const api = {
  state() {
    const s = getSettings();
    return {
      workspaces: [...workspaces.values()].map(workspaceView),
      templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, title: t.title, description: t.description })),
      last: s.last,
      features: { agentTools: avail('agent-tools'), activity: activityAvailable(), sync: avail('sync') },
      settings: { showActivity: s.showActivity !== false },
    };
  },
  openTopic(workspaceId, topic) {
    const ws = getWs(workspaceId);
    const name = ws.findTopic(topic);
    if (!name) throw new Error(`No topic "${topic}"`);
    saveSettings({ last: { workspaceId, topic: name } });
    return topicPayload(ws, name, ws.store(name));
  },
  apply(workspaceId, topic, ops, opts = {}) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    const r = ws.store(topic).apply(ops, { kind: 'user' }, { label: String(opts.label || ''), mergeKey: opts.mergeKey || null });
    return { rev: r.rev, results: r.results };
  },
  undo(workspaceId, topic) {
    return getWs(workspaceId).store(topic).undo();
  },
  redo(workspaceId, topic) {
    return getWs(workspaceId).store(topic).redo();
  },
  markSeen(workspaceId, topic, ids) {
    return getWs(workspaceId).store(topic).markSeen(Array.isArray(ids) ? ids : null);
  },
  createTopic(workspaceId, name, template) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    return ws.createTopic(name, template);
  },
  renameTopic(workspaceId, from, to) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    const name = ws.renameTopic(from, to); // the shared space picks the new name up (onTopicsChange)
    const s = getSettings();
    if (s.last && s.last.workspaceId === workspaceId && s.last.topic === from) saveSettings({ last: { workspaceId, topic: name } });
    return name;
  },
  trashTopic(workspaceId, topic) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    const sp = spaces.get(ws.id);
    const name = ws.findTopic(topic) || topic;
    if (sp) sp.removeTopic(name); // trashed for everyone (they keep it in .trash)
    return ws.trashTopic(name);
  },

  // ---- sharing (whole projects)
  async syncState() {
    const installed = avail('sync');
    const s = installed ? await syncSession() : { token: null };
    return { installed, signedIn: !!s.token, user: s.user || null, server: s.server || null };
  },
  async openSync() {
    if (!avail('sync')) throw new Error('Install the Sync module (Module Library) to share projects.');
    await vice.modules.call('sync', 'open', []);
    return true;
  },
  /** Share a workspace with all its boards: creates it on the server and returns its first invite. */
  async shareWorkspace(workspaceId, role = 'editor') {
    const ws = getWs(workspaceId);
    if (shareOf(ws.id)) throw new Error('This project is already shared.');
    const s = await syncSession();
    if (!s.token) throw Object.assign(new Error('Sign in to Sync first.'), { code: 'SIGNED_OUT' });
    const { board } = await syncRequest('POST', '/v1/boards', { title: ws.name });
    setShare(ws.id, { id: board.id, server: s.server, title: ws.name, role: 'owner' });
    for (const t of ws.topicNames()) ws.store(t).flush();
    startSpace(ws);
    const { invite } = await syncRequest('POST', `/v1/boards/${board.id}/invites`, { role });
    safeSend('topics', { workspaceId: ws.id });
    return { board, invite };
  },
  /** Members, invites (owner) and live status of a shared project. */
  async sharing(workspaceId) {
    const view = shareView(getWs(workspaceId));
    if (!view) return null;
    const out = { ...view, members: [], invites: [] };
    try {
      out.members = (await syncRequest('GET', `/v1/boards/${view.id}/members`)).members;
      if (view.role === 'owner') out.invites = (await syncRequest('GET', `/v1/boards/${view.id}/invites`)).invites;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  },
  async createInvite(workspaceId, role = 'editor', expiresInHours = 168) {
    const view = shareView(getWs(workspaceId));
    if (!view) throw new Error('This project is not shared.');
    return (await syncRequest('POST', `/v1/boards/${view.id}/invites`, { role, expiresInHours })).invite;
  },
  async revokeInvite(code) {
    return syncRequest('DELETE', `/v1/invites/${encodeURIComponent(code)}`);
  },
  async setMemberRole(workspaceId, userId, role) {
    const view = shareView(getWs(workspaceId));
    return syncRequest('PATCH', `/v1/boards/${view.id}/members/${encodeURIComponent(userId)}`, { role });
  },
  async removeMember(workspaceId, userId) {
    const view = shareView(getWs(workspaceId));
    return syncRequest('DELETE', `/v1/boards/${view.id}/members/${encodeURIComponent(userId)}`);
  },
  /** Leave a project someone shared with you; your copy stays as a local workspace. */
  async leaveShared(workspaceId) {
    const ws = getWs(workspaceId);
    const share = shareOf(ws.id);
    if (!share) throw new Error('This project is not shared.');
    const s = await syncSession();
    if (s.user) await syncRequest('DELETE', `/v1/boards/${share.id}/members/${encodeURIComponent(s.user.id)}`).catch(() => {});
    stopSpace(ws);
    setShare(ws.id, null);
    safeSend('topics', { workspaceId: ws.id });
    return true;
  },
  /** Owner: delete the shared project for everyone; your copy stays as a local workspace. */
  async stopSharing(workspaceId) {
    const ws = getWs(workspaceId);
    const share = shareOf(ws.id);
    if (!share) throw new Error('This project is not shared.');
    await syncRequest('DELETE', `/v1/boards/${share.id}`);
    stopSpace(ws);
    setShare(ws.id, null);
    safeSend('topics', { workspaceId: ws.id });
    return true;
  },
  /** Join with an invite code: the project appears as its own workspace and syncs live. */
  async joinWithCode(code) {
    const c = String(code || '').trim().toUpperCase();
    if (!/^HW-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c)) throw new Error('Invite codes look like HW-7K3P-Q9XM.');
    const s = await syncSession();
    if (!s.token) throw Object.assign(new Error('Sign in to Sync first.'), { code: 'SIGNED_OUT' });
    const { board } = await syncRequest('POST', `/v1/invites/${c}/accept`);
    for (const ws of workspaces.values()) {
      const sh = shareOf(ws.id);
      if (sh && sh.id === board.id) return { workspaceId: ws.id, existed: true };
    }
    const id = `shared-${board.id}`.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40);
    const dir = path.join(vice.dataDir, 'shared', board.id.replace(/[^A-Za-z0-9_-]/g, ''));
    fs.mkdirSync(dir, { recursive: true });
    const ws = new Workspace({ id, name: board.title || 'Shared project', dir }, wsHooks());
    ws.joined = true;
    workspaces.set(id, ws);
    persistWorkspaces();
    setShare(id, { id: board.id, server: s.server, title: board.title, role: board.role, joined: true });
    startSpace(ws);
    safeSend('topics', { workspaceId: id });
    return { workspaceId: id, role: board.role };
  },
  async addWorkspace() {
    const r = await dialog.showOpenDialog({ title: 'Pick a game project (boards go to its vice-board folder) or a folder with .canvas files', properties: ['openDirectory'] });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    return { workspace: workspaceView(addWorkspaceFolder(r.filePaths[0])) };
  },
  /** A project that lives in Vice (no game folder): <module data>/projects/<name>. */
  createProject(name) {
    const clean = String(name || '').trim().slice(0, 80);
    if (!clean) throw new Error('A project needs a name');
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
    const id = `p-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(vice.dataDir, 'projects', id);
    fs.mkdirSync(dir, { recursive: true });
    const ws = new Workspace({ id, name: clean, dir }, wsHooks());
    workspaces.set(id, ws);
    persistWorkspaces();
    safeSend('topics', { workspaceId: id });
    return { workspace: workspaceView(ws) };
  },
  renameProject(workspaceId, name) {
    const ws = getWs(workspaceId);
    const clean = String(name || '').trim().slice(0, 80);
    if (!clean) throw new Error('A project needs a name');
    ws.name = clean;
    if (ws.id === PERSONAL_ID) saveSettings({ personalName: clean });
    persistWorkspaces();
    safeSend('topics', { workspaceId });
    return clean;
  },
  duplicateTopic(workspaceId, topic) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    return ws.duplicateTopic(topic);
  },
  addWorkspacePath(folder) {
    return { workspace: workspaceView(addWorkspaceFolder(folder)) };
  },
  removeWorkspace(id) {
    if (id === PERSONAL_ID) throw new Error('The Personal workspace cannot be removed');
    const ws = getWs(id);
    stopSpace(ws);
    ws.close();
    workspaces.delete(id);
    persistWorkspaces();
    return true; // files stay on disk
  },
  /** Image pasted or dropped in the UI: save under assets/ and add an image card. */
  addImage(workspaceId, topic, base64, ext, at = {}, size = {}) {
    const ws = getWs(workspaceId);
    const buf = Buffer.from(String(base64 || ''), 'base64');
    if (!buf.length) throw new Error('Empty image');
    if (buf.length > MAX_ASSET_BYTES) throw new Error('Images up to 25 MB');
    const rel = ws.saveAsset(topic, buf, ext);
    const w = Math.max(80, Math.min(560, Math.round(size.width || 360)));
    const h = Math.max(60, Math.round(size.height ? (size.height * w) / (size.width || w) : w * 0.6));
    const store = ws.store(topic);
    let pos;
    if (Number.isFinite(at.x) && Number.isFinite(at.y)) {
      // where it was pasted / dropped, nudged until it covers no card
      pos = { x: Math.round(at.x - w / 2), y: Math.round(at.y - h / 2) };
      const cards = store.nodes.filter((n) => n.type !== 'group');
      for (let i = 0; i < 40 && cards.some((n) => overlaps({ ...pos, width: w, height: h }, n, 0)); i++) {
        pos = { x: pos.x + 40, y: pos.y + 40 };
      }
    } else pos = place(store.nodes, { width: w, height: h });
    const r = store.apply([{ op: 'addNode', node: { type: 'file', file: rel, x: pos.x, y: pos.y, width: w, height: h } }], { kind: 'user' }, { label: 'Paste image' });
    return { id: r.results[0], file: rel };
  },
  /** data: URL of an image asset (the UI cannot read the disk). */
  asset(workspaceId, rel) {
    const abs = getWs(workspaceId).resolveAsset(rel);
    const st = fs.statSync(abs);
    if (st.size > MAX_ASSET_BYTES) throw new Error('Image too large to preview');
    const ext = path.extname(abs).slice(1).toLowerCase();
    return `data:${MIME[ext] || 'application/octet-stream'};base64,${fs.readFileSync(abs).toString('base64')}`;
  },
  showAsset(workspaceId, rel) {
    shell.showItemInFolder(getWs(workspaceId).resolveAsset(rel));
    return true;
  },
  openFolder(workspaceId) {
    const ws = getWs(workspaceId);
    fs.mkdirSync(ws.dir, { recursive: true });
    return shell.openPath(ws.dir);
  },
  openUrl(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('Only http(s) links can be opened');
    return shell.openExternal(String(url));
  },
  /** Undo every change agents made on this board (all sessions), newest first. */
  undoAgents(workspaceId, topic) {
    const store = getWs(workspaceId).store(topic);
    let n = 0;
    while (store.undo({ kind: 'agent' })) n++;
    return n;
  },
  /** The board as Markdown for people (Discord, docs). Image links point at the files on disk. */
  markdown(workspaceId, topic) {
    const ws = getWs(workspaceId);
    const store = ws.store(topic);
    return toMarkdown(store, { title: topic, assetLink: (rel) => 'file:///' + ws.resolveAsset(rel).replace(/\\/g, '/').replace(/ /g, '%20') });
  },
  /**
   * Paste cards copied from this or another board: new ids, links between the copied cards kept,
   * images from another workspace copied into this one, centered on `at` when given.
   */
  pasteCards(workspaceId, topic, payload = {}, at = null) {
    const ws = getWs(workspaceId);
    const src = payload.workspaceId ? workspaces.get(payload.workspaceId) : null;
    const nodes = (Array.isArray(payload.nodes) ? payload.nodes : []).slice(0, 500);
    if (!nodes.length) throw new Error('Nothing to paste');
    const store = ws.store(topic);
    const ids = new Map(nodes.map((n) => [n.id, C.newId()]));
    const minX = Math.min(...nodes.map((n) => n.x));
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + n.width));
    const maxY = Math.max(...nodes.map((n) => n.y + n.height));
    const dx = at && Number.isFinite(at.x) ? Math.round(at.x - (minX + maxX) / 2) : 40;
    const dy = at && Number.isFinite(at.y) ? Math.round(at.y - (minY + maxY) / 2) : 40;
    const moveAsset = (rel) => {
      if (!rel || !src || src.id === ws.id) return rel;
      try {
        return ws.importAsset(topic, src.resolveAsset(rel));
      } catch {
        return rel;
      }
    };
    const ops = [];
    for (const n of nodes) {
      const copy = { ...n, id: ids.get(n.id), x: Math.round(n.x + dx), y: Math.round(n.y + dy) };
      if (copy.type === 'file') copy.file = moveAsset(copy.file);
      if (copy.vice) {
        copy.vice = { ...copy.vice };
        delete copy.vice.seen;
        delete copy.vice.createdAt;
        if (Array.isArray(copy.vice.images)) copy.vice.images = copy.vice.images.map(moveAsset);
      }
      ops.push({ op: 'addNode', node: copy });
    }
    for (const e of Array.isArray(payload.edges) ? payload.edges : []) {
      if (ids.has(e.fromNode) && ids.has(e.toNode)) ops.push({ op: 'addEdge', edge: { ...e, id: C.newId(), fromNode: ids.get(e.fromNode), toNode: ids.get(e.toNode) } });
    }
    store.apply(ops, { kind: 'user' }, { label: 'Paste' });
    return [...ids.values()];
  },
  setSettings(patch) {
    const s = saveSettings({ showActivity: patch && patch.showActivity !== false });
    return { showActivity: s.showActivity };
  },
};

ipcMain.handle('api', async (_event, method, ...args) => {
  const fn = api[method];
  if (typeof fn !== 'function') throw new Error(`Unknown method ${method}`);
  return fn(...args);
});

// ------------------------------------------------------------------------------ agent tools

function avail(id) {
  try {
    return !!(vice.modules && vice.modules.isAvailable(id));
  } catch {
    return false;
  }
}

function activityAvailable() {
  return !!(vice.activity && typeof vice.activity.show === 'function') && getSettings().showActivity !== false;
}

/** "Bugs", "Food Cart/Bugs", or { workspace, topic } -> { ws, topic | null }. */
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
    if (!candidates.length) throw new Error(`Unknown workspace "${wsName}". Workspaces: ${[...workspaces.values()].map((w2) => w2.name).join(', ')}.`);
  }
  if (!topic) throw new Error('Give a topic (board) name. Call board_topics to list them.');
  const hits = candidates.map((ws) => ({ ws, topic: ws.findTopic(topic) })).filter((h) => h.topic);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`"${topic}" exists in several workspaces (${hits.map((h) => h.ws.name).join(', ')}); pass "<workspace>/${topic}".`);
  if (mustExist) throw new Error(`No topic "${topic}". Call board_topics to list topics.`);
  if (candidates.length !== 1 && !wsName) {
    const projects = candidates.filter((w) => w.id !== PERSONAL_ID);
    if (projects.length === 1) return { ws: projects[0], topic: null, name: topic };
    throw new Error(`Topic "${topic}" does not exist yet; say which workspace to create it in ("<workspace>/${topic}"). Workspaces: ${candidates.map((w) => w.name).join(', ')}.`);
  }
  return { ws: candidates[0], topic: null, name: topic };
}

function agentActor(meta = {}) {
  return { kind: 'agent', agent: meta.agent || 'agent', sessionId: meta.sessionId || meta.callId || 'agent' };
}

function findGroup(store, ref) {
  if (!ref) return null;
  const r = String(ref).trim().toLowerCase();
  const groups = store.nodes.filter((n) => n.type === 'group');
  const g = groups.find((x) => x.id === ref) || groups.find((x) => (x.label || '').trim().toLowerCase() === r);
  if (!g) throw new Error(`No group "${ref}". Groups: ${groups.map((x) => `${x.label || '(untitled)'} (${x.id})`).join(', ') || 'none'}.`);
  return g;
}

function cardText(args) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('text is required');
  return text;
}

function viceFields(args, kind) {
  const v = {};
  if (kind === 'bug' || kind === 'task') v.kind = kind;
  if (args.status != null) {
    const allowed = C.STATUSES[kind];
    if (!allowed) throw new Error(`status applies to bugs and tasks, not ${kind}`);
    if (!allowed.includes(args.status)) throw new Error(`status for a ${kind} is one of: ${allowed.join(', ')}`);
    v.status = args.status;
  } else if (kind === 'bug') v.status = 'open';
  else if (kind === 'task') v.status = 'todo';
  if (args.severity != null) {
    if (kind !== 'bug') throw new Error('severity applies to bugs');
    if (!C.SEVERITIES.includes(args.severity)) throw new Error(`severity is one of: ${C.SEVERITIES.join(', ')}`);
    v.severity = args.severity;
  }
  if (args.assignee != null) v.assignee = String(args.assignee).slice(0, 60);
  if (args.due != null) v.due = String(args.due).slice(0, 30);
  return v;
}

// --- activity cards: one per (agent session, topic), listing what the agent changed, with Undo

const agentCards = new Map(); // cardId -> { ws, topic, sessionId, items: [] }

function cardIdFor(ws, topic, sessionId) {
  return 'agent-' + crypto.createHash('sha1').update(`${ws.id}\n${topic}\n${sessionId}`).digest('hex').slice(0, 16);
}

function noteAgentChange(ws, topic, meta, label, detail) {
  if (!activityAvailable()) return;
  const sessionId = (meta && meta.sessionId) || null;
  const id = cardIdFor(ws, topic, sessionId || (meta && meta.callId) || 'agent');
  let c = agentCards.get(id);
  const fresh = !c;
  if (!c) {
    c = { ws, topic, sessionId: agentActor(meta).sessionId, items: [] };
    agentCards.set(id, c);
  }
  c.items.push({ id: String(c.items.length + 1), label, detail: detail ? clip(detail, 90) : undefined, status: 'done' });
  const card = {
    title: 'Board',
    subtitle: `${ws.name} · ${topic}`,
    iconModuleId: vice.moduleId,
    status: 'done',
    items: c.items.slice(-12),
    actions: [
      { id: 'open', label: 'Open board', kind: 'primary' },
      { id: 'undo', label: 'Undo AI changes', kind: 'danger' },
    ],
    autoCollapseMs: 8000,
  };
  try {
    if (fresh) vice.activity.show({ id, ...(sessionId ? { sessionId } : {}), ...card });
    else vice.activity.update(id, card);
  } catch (err) {
    vice.log('activity failed:', err && err.message);
  }
}

const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

if (typeof vice.on === 'function') {
  vice.on('activity-action', ({ cardId, actionId }) => {
    const c = agentCards.get(cardId);
    if (!c) return;
    if (actionId === 'open') {
      saveSettings({ last: { workspaceId: c.ws.id, topic: c.topic } });
      safeSend('focus-topic', { workspaceId: c.ws.id, topic: c.topic });
      Promise.resolve(vice.ui.open()).catch(() => {});
    } else if (actionId === 'undo') {
      const n = c.ws.store(c.topic).undoAgentSession(c.sessionId);
      try {
        vice.activity.update(cardId, {
          status: 'stopped',
          items: [...c.items.slice(-11), { id: 'undo', label: n ? `Undid ${n} change${n === 1 ? '' : 's'}` : 'Nothing left to undo', status: 'stopped' }],
          actions: [{ id: 'open', label: 'Open board', kind: 'primary' }],
        });
      } catch {
        /* ignore */
      }
    } else if (actionId === 'vice:dismiss') {
      agentCards.delete(cardId);
    }
  });
}

/**
 * One card for board_add: validates, places it (after the cards already queued in `ops`) and
 * queues its ops. Returns { kind, node, group }.
 */
function buildCard(ws, topic, store, args, ops) {
  const kind = String(args.kind || 'note');
  if (!['note', 'bug', 'task', 'link'].includes(kind)) throw new Error('kind is one of: note, bug, task, link');
  const pendingNodes = () => store.nodes.concat(ops.filter((o) => o.op === 'addNode').map((o) => o.node));
  const pendingGroup = (g) => {
    if (!g) return g;
    const grown = ops.filter((o) => o.op === 'updateNode' && o.id === g.id).pop();
    return grown ? { ...g, ...grown.patch } : g;
  };
  const group = pendingGroup(findGroup(store, args.group));
  let node;
  if (kind === 'link') {
    const url = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
    node = { type: 'link', url, width: 300, height: 160 };
  } else {
    const text = cardText(args);
    const size = sizeForText(text, kind);
    node = { type: 'text', text, ...size, vice: viceFields(args, kind) };
  }
  if (args.image) {
    const rel = ws.importAsset(topic, args.image);
    if (kind === 'bug' || kind === 'task') {
      node.vice = { ...(node.vice || {}), images: [rel] };
      node.height = Math.max(node.height, 260);
    } else {
      const pos = place(pendingNodes(), { width: 360, height: 220, group });
      ops.push({ op: 'addNode', node: { id: C.newId(), type: 'file', file: rel, x: pos.x, y: pos.y, width: 360, height: 220 } });
      if (group && pos.groupHeight) ops.push({ op: 'updateNode', id: group.id, patch: { height: pos.groupHeight } });
    }
  }
  const g2 = pendingGroup(group);
  const pos = place(pendingNodes(), { width: node.width, height: node.height, group: g2 });
  node = { id: C.newId(), ...node, x: pos.x, y: pos.y };
  ops.push({ op: 'addNode', node });
  if (g2 && pos.groupHeight) ops.push({ op: 'updateNode', id: g2.id, patch: { height: pos.groupHeight } });
  return { kind, node, group: g2 };
}

const TOOLS = [
  {
    name: 'topics',
    description: 'List Board workspaces and topics (design boards, bug lists, task lists) with card / open bug / open task counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read',
    description:
      'Read one board as an outline: groups, cards (id, kind, status, text), links. Image cards and bug screenshots are listed as absolute file paths; open them with your file viewer to see them.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Topic name, or "<workspace>/<topic>".' },
        kinds: { type: 'array', items: { type: 'string', enum: ['note', 'image', 'file', 'link', 'bug', 'task'] } },
        status: { type: 'array', items: { type: 'string', enum: ['open', 'fixed', 'wontfix', 'todo', 'doing', 'done'] } },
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
      properties: {
        query: { type: 'string' },
        kind: { type: 'string', enum: ['note', 'link', 'bug', 'task', 'image'] },
        status: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'add',
    description:
      'Add cards to a board (created if missing): note, bug or task (Markdown, first line = title) or link, placed automatically, optionally in a group, with an image file. Several at once: cards[].',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string' },
        cards: { type: 'array', maxItems: 50, items: { type: 'object' }, description: 'Several cards, each with the fields below (kind, text, group, ...).' },
        kind: { type: 'string', enum: ['note', 'bug', 'task', 'link'] },
        text: { type: 'string', description: 'Markdown. For a link: an optional caption.' },
        url: { type: 'string', description: 'For kind=link.' },
        group: { type: 'string', description: 'Group label or id.' },
        status: { type: 'string' },
        severity: { type: 'string', enum: ['low', 'normal', 'high', 'critical'] },
        assignee: { type: 'string' },
        due: { type: 'string' },
        image: { type: 'string', description: 'Absolute path of an image to attach (copied into the board).' },
      },
      required: ['topic'],
    },
  },
  {
    name: 'update',
    description: 'Change a card: text (replace or append), status, severity, assignee, due, or move it into a group. Never deletes.',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string' },
        id: { type: 'string', description: 'Card id from board_read.' },
        text: { type: 'string', description: 'New full text.' },
        append: { type: 'string', description: 'Text added below the current text.' },
        status: { type: 'string' },
        severity: { type: 'string', enum: ['low', 'normal', 'high', 'critical'] },
        assignee: { type: 'string' },
        due: { type: 'string' },
        group: { type: 'string', description: 'Move into this group (label or id).' },
      },
      required: ['topic', 'id'],
    },
  },
  {
    name: 'link',
    description: 'Draw an arrow between two cards on the same board, with an optional label.',
    inputSchema: {
      type: 'object',
      properties: { topic: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, label: { type: 'string' } },
      required: ['topic', 'from', 'to'],
    },
  },
];

const tools = {
  topics() {
    const lines = [];
    for (const ws of workspaces.values()) {
      const topics = ws.topics();
      lines.push(`${ws.name}${ws.projectPath ? ` (${ws.projectPath})` : ''}: ${topics.length ? '' : 'no topics yet'}`);
      for (const t of topics) lines.push(`- ${t.name}: ${t.text}${t.error ? ` (unreadable: ${t.error})` : ''}`);
    }
    return lines.join('\n');
  },

  read(args = {}) {
    const { ws, topic } = resolveTopic(args);
    const store = ws.store(topic);
    const text = outline(store, {
      dir: ws.dir,
      name: `${ws.name} / ${topic}`,
      file: path.join(ws.dir, `${topic}.canvas`),
      full: !!args.full,
      kinds: Array.isArray(args.kinds) && args.kinds.length ? args.kinds : null,
      statuses: Array.isArray(args.status) && args.status.length ? args.status : null,
    });
    if (!args.images) return text;
    // screenshots of the cards the outline shows, inline, so any agent can see them
    const kinds = Array.isArray(args.kinds) && args.kinds.length ? args.kinds : null;
    const statuses = Array.isArray(args.status) && args.status.length ? args.status : null;
    const rels = [];
    for (const n of [...store.nodes].sort((a, b) => a.y - b.y || a.x - b.x)) {
      const k = C.kindOf(n);
      if (kinds && !kinds.includes(k) && !(k === 'image' && kinds.includes('image'))) continue;
      if (statuses && !statuses.includes((n.vice || {}).status)) continue;
      if (k === 'image') rels.push(n.file);
      for (const p of (n.vice && Array.isArray(n.vice.images) ? n.vice.images : [])) rels.push(p);
    }
    const content = [{ type: 'text', text }];
    let skipped = 0;
    for (const rel of rels) {
      if (content.length > MAX_INLINE_IMAGES) {
        skipped++;
        continue;
      }
      try {
        const abs = ws.resolveAsset(rel);
        const ext = path.extname(abs).slice(1).toLowerCase();
        if (!MIME[ext] || ext === 'svg' || fs.statSync(abs).size > MAX_INLINE_IMAGE_BYTES) {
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
          if (n.type === 'group') continue;
          const k = C.kindOf(n);
          if (args.kind && k !== args.kind) continue;
          if (args.status && (n.vice || {}).status !== args.status) continue;
          const hay = `${n.text || ''} ${n.url || ''} ${n.file || ''}`.toLowerCase();
          if (!hay.includes(q)) continue;
          out.push(`- ${ws.name}/${t} ${n.id} [${k}${(n.vice || {}).status ? ' ' + n.vice.status : ''}]: ${clip(oneLine(n.text || n.url || n.file), 160)}`);
          if (out.length >= 50) break;
        }
      }
    }
    return out.length ? out.join('\n') : 'No matches.';
  },

  add(args = {}, meta = {}) {
    const list = Array.isArray(args.cards) ? args.cards : [args];
    if (!list.length) throw new Error('cards is empty');
    if (list.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} cards per call`);
    if (!Array.isArray(args.cards) && !args.kind) throw new Error('kind is required (note, bug, task or link)');
    const r = resolveTopic(args, { mustExist: false });
    const ws = r.ws;
    let topic = r.topic;
    let created = false;
    if (!topic) {
      topic = ws.createTopic(r.name, 'blank');
      created = true;
    }
    assertWritable(ws);
    const store = ws.store(topic);
    const ops = [];
    const added = [];
    for (const card of list) {
      const one = buildCard(ws, topic, store, { ...card, topic: undefined }, ops);
      added.push(one);
    }
    store.apply(ops, agentActor(meta), { label: added.length > 1 ? `Add ${added.length} cards` : `Add ${added[0].kind}` });
    for (const a of added) noteAgentChange(ws, topic, meta, `Added ${a.kind}`, C.titleOf(a.node));
    if (added.length === 1) {
      const a = added[0];
      return `Added ${a.kind} ${a.node.id} to ${ws.name}/${topic}${a.group ? ` in "${a.group.label}"` : ''}${created ? ' (new topic)' : ''}.`;
    }
    return `Added ${added.length} cards to ${ws.name}/${topic}${created ? ' (new topic)' : ''}:\n` + added.map((a) => `- ${a.kind} ${a.node.id}: ${clip(C.titleOf(a.node), 80)}`).join('\n');
  },

  update(args = {}, meta = {}) {
    const { ws, topic } = resolveTopic(args);
    assertWritable(ws);
    const store = ws.store(topic);
    const n = store.node(String(args.id || ''));
    if (!n) throw new Error(`No card ${args.id} in ${topic}`);
    const kind = C.kindOf(n);
    const patch = {};
    const changes = [];
    if (args.text != null || args.append != null) {
      if (n.type !== 'text') throw new Error(`A ${kind} card has no text`);
      patch.text = args.text != null ? String(args.text) : `${n.text || ''}\n\n${String(args.append)}`.trim();
      changes.push('text');
    }
    const vf = {};
    for (const k of ['status', 'severity', 'assignee', 'due']) if (args[k] != null) vf[k] = args[k];
    if (Object.keys(vf).length) {
      const fields = viceFields(vf, kind);
      delete fields.kind;
      if (args.status == null) delete fields.status;
      patch.vice = fields;
      changes.push(...Object.keys(vf).map((k) => `${k} ${vf[k]}`));
    }
    const ops = [];
    if (args.group) {
      const g = findGroup(store, args.group);
      const others = store.nodes.filter((x) => x.id !== n.id);
      const pos = place(others, { width: n.width, height: n.height, group: g });
      patch.x = pos.x;
      patch.y = pos.y;
      if (pos.groupHeight) ops.push({ op: 'updateNode', id: g.id, patch: { height: pos.groupHeight } });
      changes.push(`moved to ${g.label}`);
    }
    if (!changes.length) throw new Error('Nothing to change');
    ops.unshift({ op: 'updateNode', id: n.id, patch });
    store.apply(ops, agentActor(meta), { label: 'Update card' });
    noteAgentChange(ws, topic, meta, `Updated ${kind}`, `${C.titleOf(store.node(n.id))}: ${changes.join(', ')}`);
    return `Updated ${n.id}: ${changes.join(', ')}.`;
  },

  link(args = {}, meta = {}) {
    const { ws, topic } = resolveTopic(args);
    assertWritable(ws);
    const store = ws.store(topic);
    for (const id of [args.from, args.to]) if (!store.node(String(id || ''))) throw new Error(`No card ${id} in ${topic}`);
    const edge = { fromNode: String(args.from), toNode: String(args.to) };
    if (args.label) edge.label = String(args.label).slice(0, 80);
    const r = store.apply([{ op: 'addEdge', edge }], agentActor(meta), { label: 'Link cards' });
    noteAgentChange(ws, topic, meta, 'Linked cards', `${C.titleOf(store.node(edge.fromNode))} → ${C.titleOf(store.node(edge.toNode))}`);
    return `Linked ${args.from} -> ${args.to} (${r.results[0]}).`;
  },
};

for (const t of TOOLS) {
  vice.exports.handle(`tool:${t.name}`, async (_ctx, args = {}, meta = {}) => tools[t.name](args || {}, meta || {}));
}

async function registerTools() {
  try {
    if (!avail('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}

// ------------------------------------------------------------------------------ lifecycle

loadWorkspaces();
registerTools();
startAllSpaces();

// The Sync module tells us when the user signs in or out: reconnect or pause the live links.
vice.exports.handle('sync:session-changed', (ctx) => {
  if (!ctx || ctx.from !== 'sync') return false;
  for (const ws of workspaces.values()) if (shareOf(ws.id)) startSpace(ws);
  safeSend('features', { agentTools: avail('agent-tools'), activity: activityAvailable(), sync: avail('sync') });
  return true;
});
if (typeof vice.on === 'function') {
  vice.on('modules-change', () => {
    registerTools();
    safeSend('features', { agentTools: avail('agent-tools'), activity: activityAvailable(), sync: avail('sync') });
    if (avail('sync')) for (const ws of workspaces.values()) if (shareOf(ws.id) && !spaces.has(ws.id)) startSpace(ws);
  });
}
if (app && typeof app.on === 'function') {
  app.on('before-quit', () => {
    for (const sp of spaces.values()) sp.close();
    for (const ws of workspaces.values()) ws.flushAll();
  });
}

module.exports = { api, tools, TOOLS, workspaces, spaces }; // for tests
