'use strict';
// Board - a Vice module: design boards, bug collection and task lists for people and AI agents.
// Boards are JSON Canvas files in a workspace folder (usually <project>/vice-board/).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vice = require('vice');
const { ipcMain, dialog, shell, app } = require('electron');

const C = require('./lib/canvas');
const { summary } = require('./lib/outline');
const { place, nearFree, overlaps } = require('./lib/layout');
const { createTools } = require('./lib/tools');
const { ChangeLog } = require('./lib/changes');
const { staleMap, record: recordSources } = require('./lib/sources');
const { Workspace, BOARD_DIR } = require('./lib/workspace');
const { TEMPLATES } = require('./lib/templates');
const { toMarkdown } = require('./lib/export');
const { SharedSpace } = require('./lib/shared');

const PERSONAL_ID = 'personal';
const WRITE_ROLES = new Set(['owner', 'editor']);
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif' };
const MAX_ASSET_BYTES = 25 * 1024 * 1024;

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
const changeLog = new ChangeLog(); // people's changes, for board_changes
/** "AI working" badges: workspaceId/topic -> Map(sessionKey -> { ids, agent, note, until, timer }) */
const workingNow = new Map();
const WORKING_MS = 120_000;

function wsHooks() {
  return {
    onTopicChange: (ws, topic, store, info) => {
      const sp = spaces.get(ws.id);
      if (sp && !(info && (info.remote || info.meta || info.saveError))) sp.onLocalChange(topic);
      broadcastTopic(ws, topic, store, info);
      noteChange(ws, topic, info || {});
    },
    onTopicsChange: (ws) => {
      const sp = spaces.get(ws.id);
      if (sp) sp.onLocalTopics();
      safeSend('topics', { workspaceId: ws.id });
    },
  };
}

/** People's changes go to the change log (board_changes); agents' changes flash on the board. */
function noteChange(ws, topic, info) {
  if (info.saveError || info.seen || info.meta) return;
  const actor = info.actor || null;
  if (actor && actor.kind === 'agent') {
    if (Array.isArray(info.ids) && info.ids.length) safeSend('agent-touch', { workspaceId: ws.id, topic, ids: info.ids.slice(0, 100), agent: actor.agent || 'agent' });
    return;
  }
  let label = info.label || 'Edit';
  if (info.remote) label = 'Changed by a teammate';
  else if (info.external) label = 'File changed outside Board';
  changeLog.record({ workspaceId: ws.id, workspace: ws.name, topic, label, ids: info.ids || [] });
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
    stale: staleOf(ws, store),
    working: workingPayload(ws, topic).items,
    view: store.meta().view || null, // the page's default view ('cards' for task boards)
    ...extra,
  };
}

/** { cardId: "Assets/Order.cs changed" } for cards whose source files changed. */
function staleOf(ws, store) {
  try {
    return Object.fromEntries(staleMap(store.nodes, ws.projectPath || ws.dir));
  } catch {
    return {};
  }
}

/** An editor CLI on PATH that can open file:line (VS Code, Cursor), or null. */
let editorCli;
function findEditorCli() {
  if (editorCli !== undefined) return editorCli;
  editorCli = null;
  const names = process.platform === 'win32' ? ['code.cmd', 'cursor.cmd'] : ['code', 'cursor'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if (dir && fs.statSync(p).isFile()) return (editorCli = p);
      } catch {
        /* next */
      }
    }
  }
  return editorCli;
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
  /**
   * A project that lives in Vice (no game folder): <module data>/projects/<name>. It starts with
   * a "Tasks" page (To do / Doing / Done lists) unless opts.starter is false.
   */
  createProject(name, opts = {}) {
    const clean = String(name || '').trim().slice(0, 80);
    if (!clean) throw new Error('A project needs a name');
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'project';
    const id = `p-${slug}-${crypto.randomBytes(3).toString('hex')}`;
    const dir = path.join(vice.dataDir, 'projects', id);
    fs.mkdirSync(dir, { recursive: true });
    const ws = new Workspace({ id, name: clean, dir }, wsHooks());
    const topic = opts && opts.starter === false ? null : ws.createTopic('Tasks', 'tasks');
    workspaces.set(id, ws);
    persistWorkspaces();
    safeSend('topics', { workspaceId: id });
    return { workspace: workspaceView(ws), topic };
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
    const b = at.bounds;
    if (Number.isFinite(at.x) && Number.isFinite(at.y) && b && [b.x, b.y, b.width, b.height].every(Number.isFinite)) {
      // pasted / dropped from the board: the free spot nearest that point that the user can see
      // (it never lands off screen; a full view puts it right there, on top)
      pos = nearFree(store.nodes, at.x, at.y, w, h, b);
    } else if (Number.isFinite(at.x) && Number.isFinite(at.y)) {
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
  /** A file card: open the file in VS Code / Cursor at its line when available, else with its default app. */
  openFile(workspaceId, file, line) {
    const ws = getWs(workspaceId);
    const abs = path.isAbsolute(String(file)) ? path.normalize(String(file)) : path.resolve(ws.dir, String(file));
    if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
    const cli = findEditorCli();
    if (cli) {
      const { spawn } = require('child_process');
      const target = line ? `${abs}:${Math.max(1, Number(line) || 1)}` : abs;
      const p = spawn(cli, ['-g', target], { detached: true, stdio: 'ignore', shell: process.platform === 'win32', windowsHide: true });
      p.on('error', () => shell.openPath(abs));
      p.unref();
      return true;
    }
    return shell.openPath(abs);
  },
  showFile(workspaceId, file) {
    const ws = getWs(workspaceId);
    shell.showItemInFolder(path.isAbsolute(String(file)) ? path.normalize(String(file)) : path.resolve(ws.dir, String(file)));
    return true;
  },
  /** Archived cards of a page, for the "Archived" panel. */
  archived(workspaceId, topic) {
    const store = getWs(workspaceId).store(topic);
    return store.nodes.filter((n) => n.vice && n.vice.archived).map((n) => ({ id: n.id, kind: C.kindOf(n), title: C.titleOf(n) || n.label || '', archivedAt: n.vice.archivedAt || null, by: n.vice.by || null }));
  },
  /** Delete archived cards for good (people only). */
  deleteArchived(workspaceId, topic, ids) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    const store = ws.store(topic);
    const list = (Array.isArray(ids) ? ids : []).filter((id) => {
      const n = store.node(id);
      return n && n.vice && n.vice.archived;
    });
    if (!list.length) return 0;
    store.apply([{ op: 'removeNodes', ids: list }], { kind: 'user' }, { label: 'Delete archived cards' });
    return list.length;
  },
  /** Mark cards up to date with their source files again. */
  refreshSources(workspaceId, topic, ids) {
    const ws = getWs(workspaceId);
    assertWritable(ws);
    const store = ws.store(topic);
    const root = ws.projectPath || ws.dir;
    const ops = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const n = store.node(id);
      if (!n || !n.vice || !Array.isArray(n.vice.sources)) continue;
      const fresh = [];
      for (const s of n.vice.sources) {
        try {
          fresh.push(...recordSources([s.path], root));
        } catch {
          /* deleted: drop it */
        }
      }
      ops.push({ op: 'updateNode', id, patch: { vice: { sources: fresh.length ? fresh : null } } });
    }
    if (ops.length) store.apply(ops, { kind: 'user' }, { label: 'Mark up to date' });
    return ops.length;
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

// --- activity cards: one per (agent session, topic), listing what the agent changed, with Undo

const agentCards = new Map(); // cardId -> { ws, topic, sessionId, items: [], closeTimer }
const CARD_FADE_MS = 30_000;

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
    c = { ws, topic, sessionId: (meta && (meta.sessionId || meta.callId)) || 'agent', items: [] };
    agentCards.set(id, c);
  }
  c.items.push({ id: String(c.items.length + 1), label, detail: detail ? clip(detail, 90) : undefined, status: 'done' });
  // fades away 30 s after the agent's last change (Open board / Undo AI changes stay in the page header)
  clearTimeout(c.closeTimer);
  c.closeTimer = setTimeout(() => {
    agentCards.delete(id);
    try {
      vice.activity.close(id);
    } catch {
      /* ignore */
    }
  }, CARD_FADE_MS);
  if (c.closeTimer.unref) c.closeTimer.unref();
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
      clearTimeout(c.closeTimer);
      agentCards.delete(cardId);
    }
  });
}

// ------------------------------------------------------------------------------ agent tools



function workingPayload(ws, topic) {
  const m = workingNow.get(`${ws.id}/${topic}`);
  const now = Date.now();
  const items = m ? [...m.values()].filter((w) => w.until > now).map(({ timer, ...w }) => w) : []; // eslint-disable-line no-unused-vars
  return { workspaceId: ws.id, topic, items };
}

function setWorking(ws, topic, ids, on, meta = {}, text = '') {
  const key = `${ws.id}/${topic}`;
  const who = meta.sessionId || meta.callId || 'agent';
  let m = workingNow.get(key);
  if (!m) workingNow.set(key, (m = new Map()));
  const prev = m.get(who);
  if (prev) clearTimeout(prev.timer);
  if (on) {
    const w = { ids, agent: meta.agent || 'agent', note: text, until: Date.now() + WORKING_MS };
    w.timer = setTimeout(() => {
      m.delete(who);
      safeSend('working', workingPayload(ws, topic));
    }, WORKING_MS);
    if (w.timer.unref) w.timer.unref();
    m.set(who, w);
  } else m.delete(who);
  safeSend('working', workingPayload(ws, topic));
}

let snapshotLib = null;
function renderSnapshot(doc, opts) {
  if (!snapshotLib) snapshotLib = require('./lib/snapshot');
  return snapshotLib.renderSnapshot(doc, opts);
}

const { TOOLS, tools, resolveTopic } = createTools({
  workspaces,
  personalId: PERSONAL_ID,
  assertWritable: (ws) => assertWritable(ws),
  note: (...a) => noteAgentChange(...a),
  working: setWorking,
  changes: changeLog,
  snapshot: renderSnapshot,
});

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
