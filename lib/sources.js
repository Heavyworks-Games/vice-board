'use strict';
// Staleness of documentation cards: a card can record the source files it was written from
// (vice.sources = [{ path, sha }], plus an optional vice.commit). When one of those files changes
// or disappears, the card is stale ("needs an update").

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_SOURCES = 20;
const cache = new Map(); // abs path -> { mtimeMs, size, sha }

function hashOf(abs) {
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`Not a file: ${abs}`);
  const hit = cache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.sha;
  const sha = st.size > MAX_BYTES ? `size:${st.size}:${Math.round(st.mtimeMs)}` : crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
  cache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, sha });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return sha;
}

function absOf(p, root) {
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(root, p);
}

/** Paths as the agent gave them (absolute or relative to `root`) -> [{ path, sha }]. Missing files throw. */
function record(paths, root) {
  const list = (Array.isArray(paths) ? paths : [paths]).map((p) => String(p || '').trim()).filter(Boolean);
  if (list.length > MAX_SOURCES) throw new Error(`At most ${MAX_SOURCES} source files per card`);
  return list.map((p) => {
    const abs = absOf(p, root);
    let sha;
    try {
      sha = hashOf(abs);
    } catch {
      throw new Error(`Source file not found: ${abs}`);
    }
    const rel = path.relative(root, abs);
    const shown = !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs;
    return { path: shown, sha };
  });
}

/** Why a card is stale ("Assets/Order.cs changed", "Docs/Plan.md was deleted"), or null. */
function staleReason(node, root) {
  const src = node && node.vice && Array.isArray(node.vice.sources) ? node.vice.sources : null;
  if (!src || !src.length) return null;
  const reasons = [];
  for (const s of src) {
    if (!s || !s.path) continue;
    let now = null;
    try {
      now = hashOf(absOf(s.path, root));
    } catch {
      reasons.push(`${s.path} was deleted or moved`);
      continue;
    }
    if (s.sha && now !== s.sha) reasons.push(`${s.path} changed`);
  }
  if (!reasons.length) return null;
  const since = node.vice.commit ? ` since commit ${String(node.vice.commit).slice(0, 10)}` : '';
  return reasons.join(', ') + since;
}

/** Map(id -> reason) of the stale cards of a board. */
function staleMap(nodes, root) {
  const out = new Map();
  for (const n of nodes) {
    const r = staleReason(n, root);
    if (r) out.set(n.id, r);
  }
  return out;
}

module.exports = { record, staleReason, staleMap, hashOf };
