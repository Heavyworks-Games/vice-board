'use strict';
// One topic (= one .canvas file) in memory. The backend is the only writer: the UI and the agent
// tools both send operations, which are applied in order, logged for undo / redo per actor, and
// written to disk atomically (debounced).

const fs = require('fs');
const path = require('path');
const C = require('./canvas');

const MAX_UNDO = 200;

/** Deep copy of plain JSON data. */
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/** Shallow merge where `null` deletes a key; `vice` is merged one level deeper the same way. */
function mergePatch(target, patch) {
  const out = { ...target };
  for (const [k, v] of Object.entries(patch || {})) {
    if (k === 'id' || k === 'type') continue;
    if (k === 'vice' && v && typeof v === 'object' && !Array.isArray(v)) {
      const vice = { ...(out.vice || {}) };
      for (const [vk, vv] of Object.entries(v)) {
        if (vv === null) delete vice[vk];
        else vice[vk] = clone(vv);
      }
      if (Object.keys(vice).length) out.vice = vice;
      else delete out.vice;
    } else if (v === null) {
      delete out[k];
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

function sameActor(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'agent') return !b.sessionId || a.sessionId === b.sessionId;
  return true;
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  let lastErr;
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      // another program (Obsidian, an editor, antivirus) may hold the file for a moment
      const until = Date.now() + 40 * (i + 1);
      while (Date.now() < until) {
        /* short spin; this only happens on contention */
      }
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    /* ignore */
  }
  throw lastErr;
}

class BoardStore {
  /**
   * @param {{ file: string, writeDelayMs?: number, onChange?: (store, info) => void, now?: () => number }} opts
   */
  constructor({ file, writeDelayMs = 300, onChange = () => {}, now = () => Date.now() }) {
    this.file = file;
    this.writeDelayMs = writeDelayMs;
    this.onChange = onChange;
    this.now = now;
    this.nodes = [];
    this.edges = [];
    this.extra = {};
    this.rev = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.lastText = null; // what we last read or wrote (to tell our writes from external edits)
    this.saveTimer = null;
    this.loadError = null;
    this.listeners = new Set();
  }

  /** Extra change listeners (the sync link); returns an unsubscribe function. */
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(info) {
    this.onChange(this, info);
    for (const fn of [...this.listeners]) {
      try {
        fn(this, info);
      } catch {
        /* a listener bug must not break saving */
      }
    }
  }

  /**
   * Changes that arrived from other people through sync: replace the content without an undo
   * entry (each person undoes their own changes) and save.
   */
  replaceFromRemote(nodes, edges) {
    this.nodes = clone(nodes);
    this.edges = clone(edges);
    this.rev++;
    this.scheduleSave();
    this._emit({ remote: true });
  }

  /** Board-level metadata kept in the file (e.g. its share link), outside nodes / edges. */
  setMeta(patch) {
    const vice = { ...((this.extra && this.extra.vice) || {}) };
    for (const [k, v] of Object.entries(patch || {})) {
      if (v === null) delete vice[k];
      else vice[k] = clone(v);
    }
    this.extra = { ...(this.extra || {}), vice };
    if (!Object.keys(vice).length) delete this.extra.vice;
    this.rev++;
    this.scheduleSave();
    this._emit({ meta: true });
  }

  meta() {
    return (this.extra && this.extra.vice) || {};
  }

  // ------------------------------------------------------------------ disk

  load() {
    let text = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (text == null) {
      this.nodes = [];
      this.edges = [];
      this.extra = {};
      this.lastText = null;
    } else {
      const doc = C.parse(text); // throws on a broken file: the caller keeps the old state
      this.nodes = doc.nodes;
      this.edges = doc.edges;
      this.extra = doc.extra;
      this.lastText = text;
    }
    this.loadError = null;
    this.rev++;
    return this;
  }

  /** Called by the watcher: reload if the file changed outside Board. Returns true if reloaded. */
  reloadIfChanged() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return false; // deleted / being replaced; keep what we have
      throw err;
    }
    if (text === this.lastText) return false;
    if (this.saveTimer) return false; // our own pending write wins; it will overwrite
    try {
      const doc = C.parse(text);
      this.nodes = doc.nodes;
      this.edges = doc.edges;
      this.extra = doc.extra;
      this.lastText = text;
      this.loadError = null;
    } catch (err) {
      this.loadError = err.message; // half-written by another app; keep the last good state
      return false;
    }
    // undo history no longer matches the file
    this.undoStack = [];
    this.redoStack = [];
    this.rev++;
    this._emit({ external: true });
    return true;
  }

  scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.flush();
      } catch (err) {
        this._emit({ saveError: err.message });
      }
    }, this.writeDelayMs);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const text = C.serialize({ nodes: this.nodes, edges: this.edges, extra: this.extra });
    if (text === this.lastText) return false;
    writeAtomic(this.file, text);
    this.lastText = text;
    return true;
  }

  // ------------------------------------------------------------------ read

  snapshot() {
    return { rev: this.rev, nodes: clone(this.nodes), edges: clone(this.edges) };
  }

  node(id) {
    return this.nodes.find((n) => n.id === id) || null;
  }

  edge(id) {
    return this.edges.find((e) => e.id === id) || null;
  }

  // ------------------------------------------------------------------ write

  /**
   * Apply operations atomically (all or none). Ops:
   *   { op: 'addNode', node }            node.id optional; returns the id
   *   { op: 'updateNode', id, patch }    shallow merge, null deletes, `vice` merged one level deeper
   *   { op: 'removeNodes', ids }         also removes their edges
   *   { op: 'toFront', ids }             z-order
   *   { op: 'addEdge', edge }            edge.id optional
   *   { op: 'updateEdge', id, patch }
   *   { op: 'removeEdges', ids }
   * actor = { kind: 'user' } | { kind: 'agent', agent, sessionId, callId }
   */
  apply(ops, actor = { kind: 'user' }, { label = '', mergeKey = null } = {}) {
    if (!Array.isArray(ops) || !ops.length) throw new Error('No operations');
    const nodes = clone(this.nodes);
    const edges = clone(this.edges);
    const touchedNodes = new Map(); // id -> { prev: node|null, index }
    const touchedEdges = new Map();
    const touchNode = (id) => {
      if (touchedNodes.has(id)) return;
      const i = nodes.findIndex((n) => n.id === id);
      touchedNodes.set(id, { prev: i >= 0 ? clone(nodes[i]) : null, index: i });
    };
    const touchEdge = (id) => {
      if (touchedEdges.has(id)) return;
      const i = edges.findIndex((e) => e.id === id);
      touchedEdges.set(id, { prev: i >= 0 ? clone(edges[i]) : null, index: i });
    };
    const stamp = (n) => {
      const vice = { ...(n.vice || {}), updatedAt: this.now(), by: actorTag(actor) };
      if (!vice.createdAt) vice.createdAt = vice.updatedAt;
      if (actor.kind === 'agent') vice.seen = false;
      return { ...n, vice };
    };
    const results = [];

    for (const o of ops) {
      switch (o && o.op) {
        case 'addNode': {
          const id = o.node && typeof o.node.id === 'string' && o.node.id ? o.node.id : C.newId();
          if (nodes.some((n) => n.id === id)) throw new Error(`Card ${id} already exists`);
          const n = C.normalizeNode({ ...o.node, id });
          if (!n) throw new Error('Invalid card');
          touchNode(id);
          nodes.push(stamp(n));
          results.push(id);
          break;
        }
        case 'updateNode': {
          const i = nodes.findIndex((n) => n.id === o.id);
          if (i < 0) throw new Error(`No card ${o.id}`);
          touchNode(o.id);
          const merged = C.normalizeNode(mergePatch(nodes[i], o.patch));
          if (!merged) throw new Error('Invalid card');
          // pure moves / resizes don't count as "edited" (no AI mark, no updatedAt churn)
          const keys = Object.keys(o.patch || {});
          const geometryOnly = keys.every((k) => ['x', 'y', 'width', 'height'].includes(k));
          nodes[i] = geometryOnly ? merged : stamp(merged);
          results.push(o.id);
          break;
        }
        case 'removeNodes': {
          const ids = new Set(o.ids || []);
          for (const id of ids) if (nodes.some((n) => n.id === id)) touchNode(id);
          for (const e of edges) if (ids.has(e.fromNode) || ids.has(e.toNode)) touchEdge(e.id);
          for (let i = nodes.length - 1; i >= 0; i--) if (ids.has(nodes[i].id)) nodes.splice(i, 1);
          for (let i = edges.length - 1; i >= 0; i--) if (ids.has(edges[i].fromNode) || ids.has(edges[i].toNode)) edges.splice(i, 1);
          results.push([...ids]);
          break;
        }
        case 'toFront': {
          const ids = new Set(o.ids || []);
          const moved = nodes.filter((n) => ids.has(n.id));
          for (const n of moved) touchNode(n.id);
          const rest = nodes.filter((n) => !ids.has(n.id));
          nodes.length = 0;
          nodes.push(...rest, ...moved);
          results.push([...ids]);
          break;
        }
        case 'addEdge': {
          const id = o.edge && typeof o.edge.id === 'string' && o.edge.id ? o.edge.id : C.newId();
          const e = { toEnd: 'arrow', ...o.edge, id };
          if (!nodes.some((n) => n.id === e.fromNode) || !nodes.some((n) => n.id === e.toNode)) throw new Error('A link needs two existing cards');
          if (edges.some((x) => x.id === id)) throw new Error(`Link ${id} already exists`);
          touchEdge(id);
          edges.push(e);
          results.push(id);
          break;
        }
        case 'updateEdge': {
          const i = edges.findIndex((e) => e.id === o.id);
          if (i < 0) throw new Error(`No link ${o.id}`);
          touchEdge(o.id);
          edges[i] = mergePatch(edges[i], o.patch);
          results.push(o.id);
          break;
        }
        case 'removeEdges': {
          const ids = new Set(o.ids || []);
          for (const e of edges) if (ids.has(e.id)) touchEdge(e.id);
          for (let i = edges.length - 1; i >= 0; i--) if (ids.has(edges[i].id)) edges.splice(i, 1);
          results.push([...ids]);
          break;
        }
        default:
          throw new Error(`Unknown operation ${o && o.op}`);
      }
    }

    // Record the undo entry; consecutive edits with the same mergeKey (typing in one card,
    // dragging) collapse into one step.
    const entry = { actor: actorTag(actor), label, at: this.now(), mergeKey, nodes: touchedNodes, edges: touchedEdges };
    const top = this.undoStack[this.undoStack.length - 1];
    if (mergeKey && top && top.mergeKey === mergeKey && sameActor(top.actor, entry.actor) && entry.at - top.at < 1500) {
      for (const [id, v] of touchedNodes) if (!top.nodes.has(id)) top.nodes.set(id, v);
      for (const [id, v] of touchedEdges) if (!top.edges.has(id)) top.edges.set(id, v);
      top.at = entry.at;
    } else {
      this.undoStack.push(entry);
      if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
    }
    this.redoStack = [];

    this.nodes = nodes;
    this.edges = edges;
    this.rev++;
    this.scheduleSave();
    this._emit({ actor: entry.actor, label, ids: [...touchedNodes.keys()] });
    return { rev: this.rev, results };
  }

  /** Put every entity of an undo entry back to its recorded state; returns the inverse entry. */
  _restore(entry) {
    const inverse = { actor: entry.actor, label: entry.label, at: this.now(), mergeKey: null, nodes: new Map(), edges: new Map() };
    const restore = (list, recorded, inv) => {
      // removals first, then re-inserts in ascending original index (keeps z-order)
      for (const [id] of recorded) {
        const i = list.findIndex((x) => x.id === id);
        inv.set(id, { prev: i >= 0 ? clone(list[i]) : null, index: i });
        if (i >= 0) list.splice(i, 1);
      }
      const back = [...recorded.entries()].filter(([, v]) => v.prev).sort((a, b) => a[1].index - b[1].index);
      for (const [, v] of back) list.splice(v.index >= 0 ? Math.min(v.index, list.length) : list.length, 0, clone(v.prev));
    };
    restore(this.nodes, entry.nodes, inverse.nodes);
    restore(this.edges, entry.edges, inverse.edges);
    // edges whose cards are gone
    const ids = new Set(this.nodes.map((n) => n.id));
    this.edges = this.edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode));
    return inverse;
  }

  /**
   * Undo the latest change by `actor` (default: the user). For an agent pass { kind: 'agent',
   * sessionId } to undo that session's latest change. Returns false when there is nothing to undo.
   */
  undo(actor = { kind: 'user' }) {
    for (let i = this.undoStack.length - 1; i >= 0; i--) {
      if (!sameActor(this.undoStack[i].actor, actor)) continue;
      const [entry] = this.undoStack.splice(i, 1);
      this.redoStack.push(this._restore(entry));
      this._changed(entry.actor, `Undo ${entry.label}`.trim());
      return true;
    }
    return false;
  }

  redo(actor = { kind: 'user' }) {
    for (let i = this.redoStack.length - 1; i >= 0; i--) {
      if (!sameActor(this.redoStack[i].actor, actor)) continue;
      const [entry] = this.redoStack.splice(i, 1);
      this.undoStack.push(this._restore(entry));
      this._changed(entry.actor, `Redo ${entry.label}`.trim());
      return true;
    }
    return false;
  }

  /** Undo every change an agent session made (newest first). Returns how many were undone. */
  undoAgentSession(sessionId) {
    let n = 0;
    while (this.undo({ kind: 'agent', sessionId })) n++;
    return n;
  }

  /** The user looked at agent-edited cards: clear their "edited by AI" mark (not an undo step). */
  markSeen(ids) {
    let changed = false;
    for (const n of this.nodes) {
      if ((!ids || ids.includes(n.id)) && n.vice && n.vice.seen === false) {
        n.vice = { ...n.vice };
        delete n.vice.seen;
        changed = true;
      }
    }
    if (changed) {
      this.rev++;
      this.scheduleSave();
      this._emit({ seen: true });
    }
    return changed;
  }

  canUndo(actor = { kind: 'user' }) {
    return this.undoStack.some((e) => sameActor(e.actor, actor));
  }

  canRedo(actor = { kind: 'user' }) {
    return this.redoStack.some((e) => sameActor(e.actor, actor));
  }

  _changed(actor, label) {
    this.rev++;
    this.scheduleSave();
    this._emit({ actor, label });
  }
}

function actorTag(actor) {
  if (!actor || actor.kind !== 'agent') return { kind: 'user' };
  const t = { kind: 'agent' };
  if (actor.agent) t.agent = String(actor.agent);
  if (actor.sessionId) t.sessionId = String(actor.sessionId);
  return t;
}

module.exports = { BoardStore, mergePatch, writeAtomic };
