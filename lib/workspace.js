'use strict';
// Workspaces (folders that hold boards) and their topics (.canvas files), with a watcher that
// picks up edits made outside Board (git pull, an agent editing the file, Obsidian).

const fs = require('fs');
const path = require('path');
const C = require('./canvas');
const { BoardStore, writeAtomic } = require('./store');
const { summary } = require('./outline');
const { TEMPLATES } = require('./templates');

const BOARD_DIR = 'vice-board';
const ASSETS = 'assets';
const BAD_NAME = /[<>:"/\\|?*\u0000-\u001f]/g;

/** A safe file name for a topic ("Bugs / Dec" -> "Bugs - Dec"). */
function topicFileName(name) {
  const clean = String(name || '')
    .replace(BAD_NAME, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 80);
  if (!clean) throw new Error('A topic needs a name');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean)) throw new Error(`"${clean}" is not allowed as a file name on Windows`);
  return clean;
}

function slug(s) {
  return String(s || 'board')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'board';
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

class Workspace {
  /** @param {{ id, name, dir, projectPath? }} def  dir = the folder holding the .canvas files */
  constructor(def, { onTopicChange = () => {}, onTopicsChange = () => {}, writeDelayMs } = {}) {
    this.id = def.id;
    this.name = def.name;
    this.dir = path.resolve(def.dir);
    this.projectPath = def.projectPath ? path.resolve(def.projectPath) : null;
    this.onTopicChange = onTopicChange;
    this.onTopicsChange = onTopicsChange;
    this.writeDelayMs = writeDelayMs;
    this.stores = new Map(); // topic name -> BoardStore
    this.watcher = null;
    this.watchTimer = null;
  }

  toJSON() {
    return { id: this.id, name: this.name, dir: this.dir, projectPath: this.projectPath };
  }

  exists() {
    try {
      return fs.statSync(this.dir).isDirectory();
    } catch {
      return false;
    }
  }

  fileOf(topic) {
    return path.join(this.dir, `${topicFileName(topic)}.canvas`);
  }

  /** Topic names (file names without .canvas), sorted. */
  topicNames() {
    let ents = [];
    try {
      ents = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return ents
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.canvas'))
      .map((e) => e.name.slice(0, -'.canvas'.length))
      .sort((a, b) => a.localeCompare(b));
  }

  /** Case-insensitive topic lookup ("bugs" -> "Bugs"). */
  findTopic(name) {
    const want = String(name || '').trim().toLowerCase().replace(/\.canvas$/, '');
    return this.topicNames().find((t) => t.toLowerCase() === want) || null;
  }

  store(topic) {
    const name = this.findTopic(topic) || topicFileName(topic);
    let s = this.stores.get(name);
    if (!s) {
      s = new BoardStore({
        file: this.fileOf(name),
        writeDelayMs: this.writeDelayMs,
        onChange: (st, info) => this.onTopicChange(this, name, st, info),
      });
      s.load();
      this.stores.set(name, s);
      this.watch();
    }
    return s;
  }

  topics() {
    return this.topicNames().map((name) => {
      let counts = { cards: 0, openBugs: 0, openTasks: 0, unseen: 0, text: '' };
      let error = null;
      try {
        const s = this.store(name);
        counts = summary(s);
        error = s.loadError;
      } catch (err) {
        error = err.message;
      }
      let mtime = 0;
      try {
        mtime = fs.statSync(this.fileOf(name)).mtimeMs;
      } catch {
        /* ignore */
      }
      return { name, file: path.join(this.dir, `${name}.canvas`), ...counts, mtime, error };
    });
  }

  createTopic(name, template = 'blank') {
    const clean = topicFileName(name);
    if (this.findTopic(clean)) throw new Error(`A topic named "${clean}" already exists`);
    const t = TEMPLATES[template] || TEMPLATES.blank;
    fs.mkdirSync(this.dir, { recursive: true });
    const now = Date.now();
    const nodes = t.nodes().map((n) => ({ ...n, id: C.newId(), vice: { createdAt: now, updatedAt: now, by: { kind: 'user' } } }));
    const extra = t.view ? { vice: { view: t.view } } : {};
    writeAtomic(this.fileOf(clean), C.serialize({ nodes, edges: [], extra }));
    this.onTopicsChange(this);
    return clean;
  }

  renameTopic(from, to) {
    const src = this.findTopic(from);
    if (!src) throw new Error(`No topic "${from}"`);
    const dst = topicFileName(to);
    if (src === dst) return dst;
    if (this.findTopic(dst) && dst.toLowerCase() !== src.toLowerCase()) throw new Error(`A topic named "${dst}" already exists`);
    const s = this.stores.get(src);
    if (s) s.flush();
    fs.renameSync(this.fileOf(src), this.fileOf(dst));
    this.stores.delete(src);
    this.onTopicsChange(this);
    return dst;
  }

  /** Copy a board as "<name> copy" (same cards and images; no share or topic id). */
  duplicateTopic(name) {
    const src = this.findTopic(name);
    if (!src) throw new Error(`No topic "${name}"`);
    const store = this.store(src);
    let dst = `${src} copy`;
    for (let i = 2; this.findTopic(dst); i++) dst = `${src} copy ${i}`;
    const now = Date.now();
    const nodes = store.nodes.map((n) => ({ ...n, vice: n.vice ? { ...n.vice, createdAt: now, updatedAt: now, by: { kind: 'user' }, seen: undefined } : undefined }));
    writeAtomic(this.fileOf(dst), C.serialize({ nodes: JSON.parse(JSON.stringify(nodes)), edges: store.edges, extra: {} }));
    this.onTopicsChange(this);
    return dst;
  }

  /** Moves the .canvas file into <dir>/.trash (never deletes). */
  trashTopic(name) {
    const src = this.findTopic(name);
    if (!src) throw new Error(`No topic "${name}"`);
    const s = this.stores.get(src);
    if (s) s.flush();
    const trash = path.join(this.dir, '.trash');
    fs.mkdirSync(trash, { recursive: true });
    const dst = path.join(trash, `${src} ${stamp()}.canvas`);
    fs.renameSync(this.fileOf(src), dst);
    this.stores.delete(src);
    this.onTopicsChange(this);
    return dst;
  }

  /** Save a pasted / dropped image; returns its path relative to the workspace (forward slashes). */
  saveAsset(topic, buffer, ext = 'png', hint = '') {
    const e = String(ext || 'png').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'png';
    const dir = path.join(this.dir, ASSETS, slug(topic));
    fs.mkdirSync(dir, { recursive: true });
    const base = `${stamp()}${hint ? '-' + slug(hint) : ''}`;
    let file = path.join(dir, `${base}.${e}`);
    for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${base}-${i}.${e}`);
    fs.writeFileSync(file, buffer);
    return path.relative(this.dir, file).split(path.sep).join('/');
  }

  /** Copy an existing file (an agent's screenshot path) into the assets folder. */
  importAsset(topic, srcPath) {
    const src = path.resolve(String(srcPath || ''));
    if (!fs.statSync(src).isFile()) throw new Error(`Not a file: ${src}`);
    const rel = path.relative(this.dir, src);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/'); // already inside
    const ext = path.extname(src).slice(1) || 'png';
    return this.saveAsset(topic, fs.readFileSync(src), ext, path.basename(src, path.extname(src)));
  }

  /** Absolute path of a workspace-relative asset; refuses paths outside the workspace. */
  resolveAsset(rel) {
    const abs = path.resolve(this.dir, String(rel || ''));
    const back = path.relative(this.dir, abs);
    if (back.startsWith('..') || path.isAbsolute(back)) throw new Error('Path is outside the workspace');
    return abs;
  }

  watch() {
    if (this.watcher || !this.exists()) return;
    try {
      this.watcher = fs.watch(this.dir, { persistent: false }, (_ev, file) => {
        if (file && !String(file).toLowerCase().endsWith('.canvas')) return;
        clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => this.rescan(), 150);
      });
      this.watcher.on('error', () => this.unwatch());
    } catch {
      this.watcher = null;
    }
  }

  rescan() {
    const names = new Set(this.topicNames());
    let listChanged = false;
    for (const [name, s] of this.stores) {
      if (!names.has(name)) {
        this.stores.delete(name);
        listChanged = true;
        continue;
      }
      try {
        s.reloadIfChanged();
      } catch {
        /* unreadable for a moment */
      }
    }
    if (listChanged || [...names].some((n) => !this.stores.has(n))) listChanged = true;
    if (listChanged) this.onTopicsChange(this);
  }

  unwatch() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        /* ignore */
      }
    }
    this.watcher = null;
    clearTimeout(this.watchTimer);
  }

  flushAll() {
    for (const s of this.stores.values()) {
      try {
        s.flush();
      } catch {
        /* best effort on quit */
      }
    }
  }

  close() {
    this.flushAll();
    this.unwatch();
    this.stores.clear();
  }
}

module.exports = { Workspace, topicFileName, slug, BOARD_DIR, ASSETS };
