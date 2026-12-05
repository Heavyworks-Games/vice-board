import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlow, Background, BackgroundVariant, Controls, MiniMap, ConnectionMode, MarkerType, SelectionMode, useReactFlow, useViewport } from '@xyflow/react';
import { BoardCtx, nodeTypes, kindOf, colorCss, AssetImg, STATUSES, KIND_LABEL, titleOf } from './nodes.jsx';
import { api, readImage, toast } from './api.js';

const CLIP_PREFIX = 'vice-board-cards:';
let lastCopy = null; // cards copied in this tab (also put on the system clipboard as text)

const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

// a card belongs to a group when it is inside it, or its top-left corner is (it grew past the border)
const inside = (n, g) =>
  (n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height) ||
  (!(n.type === 'group' && n.width * n.height >= g.width * g.height) && n.x >= g.x && n.y >= g.y && n.x < g.x + g.width && n.y < g.y + g.height);

function childrenOf(nodes, group) {
  return nodes.filter((n) => n.id !== group.id && inside(n, group));
}

const archived = (n) => !!(n && n.vice && n.vice.archived);

function toRFNodes(all, selected) {
  const nodes = all.filter((n) => !archived(n)); // archived cards live in the page menu's Archived panel
  const groups = nodes.filter((n) => n.type === 'group');
  const counts = new Map(groups.map((g) => [g.id, childrenOf(nodes, g).filter((n) => n.type !== 'group').length]));
  return nodes.map((n) => ({
    id: n.id,
    type: n.type,
    position: { x: n.x, y: n.y },
    width: n.width,
    height: n.height,
    data: { node: n, count: counts.get(n.id) },
    selected: selected.has(n.id),
    zIndex: n.type === 'group' ? 0 : 10,
  }));
}

/** Sides facing each other, for links saved without fromSide / toSide. */
function facingSides(a, b) {
  if (!a || !b) return [null, null];
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  if (Math.abs(dx) * 0.8 > Math.abs(dy)) return dx > 0 ? ['right', 'left'] : ['left', 'right'];
  return dy > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
}

/**
 * Keeps link dots and resize handles the same size on screen at any zoom: writes 1/zoom to
 * --hz on the board (CSS multiplies sizes by it). Sets a style only when the zoom changes; the
 * board itself never re-renders for it.
 */
function HandleScale({ target }) {
  const { zoom } = useViewport();
  useEffect(() => {
    const el = target.current;
    // capped: zoomed far out, the dots shrink a little instead of covering whole cards
    if (el) el.style.setProperty('--hz', Math.min(2.2, Math.max(0.4, 1 / (zoom || 1))).toFixed(3));
  }, [zoom, target]);
  return null;
}

function toRFEdges(all, selected, nodes = []) {
  const byId = new Map(nodes.filter((n) => !archived(n)).map((n) => [n.id, n]));
  const edges = nodes.length ? all.filter((e) => byId.has(e.fromNode) && byId.has(e.toNode)) : all;
  return edges.map((e) => {
    const [fs, ts] = facingSides(byId.get(e.fromNode), byId.get(e.toNode));
    const color = colorCss(e.color);
    // the arrowhead takes the line's colour (a theme variable unless the link has its own)
    const marker = (on) => (on ? { type: MarkerType.ArrowClosed, width: 16, height: 16, color: color || 'var(--edge-stroke)' } : undefined);
    return {
      id: e.id,
      source: e.fromNode,
      target: e.toNode,
      sourceHandle: e.fromSide || fs,
      targetHandle: e.toSide || ts,
      label: e.label || undefined,
      markerEnd: marker(e.toEnd !== 'none'),
      markerStart: marker(e.fromEnd === 'arrow'),
      selected: selected.has(e.id),
      style: color ? { stroke: color } : undefined,
      data: { edge: e },
    };
  });
}

export function Board({ ws, topic, data, ask, focusId, onFocused, readOnly = false, touched = null }) {
  const rf = useReactFlow();
  const wrap = useRef(null);
  const pointerRef = useRef(null); // last pointer position over the board (client px): pastes land there
  const [nodes, setNodes] = useState(() => toRFNodes(data.nodes, new Set()));
  const [edges, setEdges] = useState(() => toRFEdges(data.edges, new Set(), data.nodes));
  const [editingId, setEditingId] = useState(null);
  const [lightbox, setLightbox] = useState(null); // asset path
  const [search, setSearch] = useState(null); // { q, i } while the find bar is open
  const [ctxMenu, setCtxMenu] = useState(null); // { x, y, at: flow position, kind: 'pane'|'node'|'selection', ids }
  const [commentsFor, setCommentsFor] = useState(null); // card id
  const [flash, setFlash] = useState(() => new Set()); // cards an agent just changed
  const fileInput = useRef(null);
  const fileAt = useRef(null);
  const searchRef = useRef(null);
  const [colorMode, setColorMode] = useState(() => (document.documentElement.getAttribute('data-vice-theme') === 'light' ? 'light' : 'dark'));
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const dataRef = useRef(data);
  dataRef.current = data;
  const dragRef = useRef(null); // { start: Map(id -> {x,y}), groups: [{ id, kids: [] }] }
  const pending = useRef(null);
  const typing = useRef(new Map()); // id -> { timer, text }
  const createdEmpty = useRef(new Set()); // notes created by "add" that are still empty

  // follow the Vice theme
  useEffect(() => {
    const mo = new MutationObserver(() => setColorMode(document.documentElement.getAttribute('data-vice-theme') === 'light' ? 'light' : 'dark'));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-vice-theme'] });
    return () => mo.disconnect();
  }, []);

  // server snapshots (our own ops echo back too); never yank nodes out from under a drag
  const applySnapshot = useCallback((d) => {
    const selN = new Set(nodesRef.current.filter((n) => n.selected).map((n) => n.id));
    const selE = new Set(edgesRef.current.filter((e) => e.selected).map((e) => e.id));
    setNodes(toRFNodes(d.nodes, selN));
    setEdges(toRFEdges(d.edges, selE, d.nodes));
  }, []);
  useEffect(() => {
    if (dragRef.current) pending.current = data;
    else applySnapshot(data);
  }, [data, applySnapshot]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const esc = (e) => e.key === 'Escape' && close();
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    window.addEventListener('wheel', close, { passive: true });
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
      window.removeEventListener('wheel', close);
    };
  }, [ctxMenu]);

  useEffect(() => {
    if (!touched || !touched.ids || !touched.ids.length) return undefined;
    setFlash((f) => new Set([...f, ...touched.ids]));
    const t = setTimeout(() => setFlash((f) => {
      const n = new Set(f);
      for (const id of touched.ids) n.delete(id);
      return n;
    }), 1800);
    return () => clearTimeout(t);
  }, [touched]);

  // reveal a card (from the list view or "show on board")
  useEffect(() => {
    if (!focusId) return;
    const n = data.nodes.find((x) => x.id === focusId);
    if (n) {
      rf.setCenter(n.x + n.width / 2, n.y + n.height / 2, { zoom: Math.max(rf.getZoom(), 0.9), duration: 400 });
      setNodes((nds) => nds.map((x) => ({ ...x, selected: x.id === focusId })));
    }
    onFocused();
  }, [focusId]); // eslint-disable-line react-hooks/exhaustive-deps

  const roRef = useRef(readOnly);
  roRef.current = readOnly;
  const send = useCallback(
    (ops, opts = {}) => {
      if (roRef.current) {
        toast('This shared board is view-only for you.');
        applySnapshot(dataRef.current);
        return Promise.resolve(null);
      }
      return api('apply', ws.id, topic, ops, opts).catch(() => applySnapshot(dataRef.current));
    },
    [ws.id, topic, applySnapshot]
  );

  const nodeById = (id) => dataRef.current.nodes.find((n) => n.id === id);

  const flushTyping = (id) => {
    const t = typing.current.get(id);
    if (!t) return;
    clearTimeout(t.timer);
    typing.current.delete(id);
    send([{ op: 'updateNode', id, patch: { text: t.text } }], { mergeKey: 'text:' + id, label: 'Edit text' });
  };

  const ctx = useMemo(
    () => ({
      workspaceId: ws.id,
      editingId,
      toolbarFor: null,
      startEditing: (id) => {
        if (roRef.current) return;
        const n = nodeById(id);
        if (n && n.type === 'text') setEditingId(id);
      },
      stopEditing: (id) => {
        flushTyping(id);
        setEditingId((cur) => (cur === id ? null : cur));
        const n = nodeById(id);
        const t = typing.current.get(id);
        const text = t ? t.text : n && n.text;
        if (createdEmpty.current.has(id) && n && kindOf(n) === 'note' && !String(text || '').trim()) {
          createdEmpty.current.delete(id);
          send([{ op: 'removeNodes', ids: [id] }], { label: 'Remove empty note' });
        }
      },
      typeText: (id, text) => {
        createdEmpty.current.delete(id);
        const t = typing.current.get(id) || {};
        clearTimeout(t.timer);
        typing.current.set(id, { text, timer: setTimeout(() => flushTyping(id), 300) });
      },
      setText: (id, text) => send([{ op: 'updateNode', id, patch: { text } }], { label: 'Edit text' }),
      patch: (id, patch) => send([{ op: 'updateNode', id, patch }], { label: 'Edit card' }),
      patchVice: (id, vice) => send([{ op: 'updateNode', id, patch: { vice } }], { label: 'Edit card' }),
      setKind: (id, kind) => {
        const vice = kind === 'note' ? { kind: null, status: null, severity: null } : { kind, status: STATUSES[kind][0], ...(kind === 'bug' ? {} : { severity: null }) };
        send([{ op: 'updateNode', id, patch: { vice } }], { label: 'Change kind' });
      },
      remove: (ids) => send([{ op: 'removeNodes', ids }], { label: 'Delete' }),
      resize: (id, p) => send([{ op: 'updateNode', id, patch: { x: Math.round(p.x), y: Math.round(p.y), width: Math.round(p.width), height: Math.round(p.height) } }], { label: 'Resize' }),
      markSeen: (ids) => api('markSeen', ws.id, topic, ids).catch(() => {}),
      openUrl: (url) => api('openUrl', url).catch(() => {}),
      showAsset: (rel) => api('showAsset', ws.id, rel).catch(() => {}),
      openImage: (rel) => setLightbox(rel),
      openFile: (file, line) => api('openFile', ws.id, file, line).catch(() => {}),
      showFile: (file) => api('showFile', ws.id, file).catch(() => {}),
      refreshSources: (ids) => api('refreshSources', ws.id, topic, ids).then((n) => n && toast('Marked as up to date.')).catch(() => {}),
      openComments: (id) => setCommentsFor(id),
      archive: (ids) => send(ids.map((id) => ({ op: 'updateNode', id, patch: { vice: { archived: true, archivedAt: Date.now() } } })), { label: 'Archive' }),
    }),
    [ws.id, topic, editingId, send] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const selectedNodes = nodes.filter((n) => n.selected);
  const toolbarFor = !readOnly && !ctxMenu && !editingId && !dragRef.current && selectedNodes.length === 1 ? selectedNodes[0].id : null;
  const workingMap = useMemo(() => {
    const m = new Map();
    for (const w of data.working || []) for (const id of w.ids || []) m.set(id, w);
    return m;
  }, [data.working]);
  const ctxValue = useMemo(() => ({ ...ctx, toolbarFor, stale: data.stale || {}, working: workingMap }), [ctx, toolbarFor, data.stale, workingMap]);

  // ------------------------------------------------------------------ creation helpers

  /** Where new things go: the pointer when it is over the board, else the middle of the view. */
  const viewCenter = () => {
    const r = wrap.current.getBoundingClientRect();
    const p = pointerRef.current;
    if (p && p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom) return rf.screenToFlowPosition(p);
    return rf.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  };

  /** The part of the board on screen, in board coordinates (a little inset from the edges). */
  const visibleBounds = () => {
    const r = wrap.current.getBoundingClientRect();
    const a = rf.screenToFlowPosition({ x: r.left + 16, y: r.top + 16 });
    const b = rf.screenToFlowPosition({ x: r.right - 16, y: r.bottom - 16 });
    return { x: a.x, y: a.y, width: Math.max(0, b.x - a.x), height: Math.max(0, b.y - a.y) };
  };

  /**
   * Top-left for a w x h card as near (x, y) as possible without covering a card, inside the
   * visible part of the board (growing rings); no room there: right at (x, y). Same as the
   * backend's nearFree, so new cards never land off screen.
   */
  const freeSpot = (x, y, w, h) => {
    const cards = dataRef.current.nodes.filter((n) => n.type !== 'group');
    const vb = visibleBounds();
    const step = 40;
    const base = { x: Math.round(x - w / 2), y: Math.round(y - h / 2) };
    const fits = (p) => w > vb.width || h > vb.height || (p.x >= vb.x && p.y >= vb.y && p.x + w <= vb.x + vb.width && p.y + h <= vb.y + vb.height);
    const free = (p) => !cards.some((n) => p.x < n.x + n.width + 8 && p.x + w + 8 > n.x && p.y < n.y + n.height + 8 && p.y + h + 8 > n.y);
    const reach = Math.ceil(Math.max(vb.width, vb.height) / step);
    for (let r = 0; r <= reach; r++) {
      const ring = [];
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) if (Math.max(Math.abs(dx), Math.abs(dy)) === r) ring.push({ x: base.x + dx * step, y: base.y + dy * step, d: dx * dx + dy * dy });
      ring.sort((p, q) => p.d - q.d);
      const hit = ring.find((p) => fits(p) && free(p));
      if (hit) return { x: hit.x, y: hit.y };
    }
    return base;
  };

  const addCard = useCallback(
    (kind, at, extra = {}) => {
      const id = rid();
      const c = at || viewCenter();
      // placed by the user (right-click, double-click): exactly where they pointed; from the
      // toolbar: a free spot near the middle of the view
      const spot = (w, h) => (at ? { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2) } : freeSpot(c.x, c.y, w, h));
      let node;
      if (kind === 'group') {
        const p = spot(420, 320);
        node = { id, type: 'group', label: 'New group', ...p, width: 420, height: 320 };
      } else if (kind === 'link') {
        const p = spot(300, 150);
        node = { id, type: 'link', url: extra.url, ...p, width: 300, height: 150 };
      } else {
        const h = kind === 'note' ? 110 : 150;
        const p = spot(260, h);
        node = { id, type: 'text', text: extra.text || '', ...p, width: 260, height: h };
        if (STATUSES[kind]) node.vice = { kind, status: STATUSES[kind][0] };
      }
      setNodes((nds) => [...nds.map((n) => ({ ...n, selected: false })), ...toRFNodes([node], new Set([id]))]);
      send([{ op: 'addNode', node }], { label: `Add ${kind}` });
      if (node.type === 'text' && !extra.text) {
        if (kind === 'note') createdEmpty.current.add(id);
        setEditingId(id);
      }
      return id;
    },
    [send] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const addFileCard = async (at) => {
    const p = await ask({ title: 'Add a file card', placeholder: 'Path of a file (absolute, or relative to the project), e.g. Assets/Scripts/Order.cs:42', okLabel: 'Add' });
    if (!p || !p.trim()) return;
    const m = /^(.*?)(?::(\d+))?$/.exec(p.trim().replace(/^"|"$/g, ''));
    const id = rid();
    const c = at || viewCenter();
    const node = { id, type: 'file', file: m[1].replace(/\\/g, '/'), x: Math.round(c.x - 160), y: Math.round(c.y - 40), width: 320, height: 80 };
    if (m[2]) node.vice = { line: Number(m[2]) };
    send([{ op: 'addNode', node }], { label: 'Add file' });
  };

  const addImages = useCallback(
    async (files, at) => {
      let i = 0;
      for (const f of files) {
        if (!f.type.startsWith('image/')) continue;
        try {
          const img = await readImage(f);
          const c = at || viewCenter();
          // bounds: the backend keeps it on screen (the nearest free spot the user can see)
          await api('addImage', ws.id, topic, img.base64, img.ext, { x: c.x + i * 40, y: c.y + i * 40, bounds: visibleBounds() }, { width: img.width, height: img.height });
          i++;
        } catch {
          /* toast already shown */
        }
      }
      if (!i && files.length) toast('Only images can be dropped here for now.', true);
    },
    [ws.id, topic] // eslint-disable-line react-hooks/exhaustive-deps
  );

  // expose to the header buttons
  useEffect(() => {
    window.__board = { addCard, addImages };
    return () => {
      if (window.__board && window.__board.addCard === addCard) window.__board = null;
    };
  }, [addCard, addImages]);

  // ------------------------------------------------------------------ copy / paste / duplicate

  const selectionPayload = () => {
    const ids = new Set(nodesRef.current.filter((n) => n.selected).map((n) => n.id));
    if (!ids.size) return null;
    const all = dataRef.current.nodes;
    // a selected group takes the cards inside it along
    for (const g of all.filter((n) => ids.has(n.id) && n.type === 'group')) for (const k of childrenOf(all, g)) ids.add(k.id);
    const nodes = all.filter((n) => ids.has(n.id));
    const edges = dataRef.current.edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode));
    return { workspaceId: ws.id, nodes, edges };
  };

  const pasteCards = useCallback(
    async (payload, at) => {
      try {
        const ids = await api('pasteCards', ws.id, topic, payload, at);
        const sel = new Set(ids);
        setTimeout(() => setNodes((nds) => nds.map((n) => ({ ...n, selected: sel.has(n.id) }))), 120);
      } catch {
        /* toast shown */
      }
    },
    [ws.id, topic]
  );

  // ------------------------------------------------------------------ find (Ctrl+F)

  const matches = useMemo(() => {
    const q = search && search.q.trim().toLowerCase();
    if (!q) return [];
    return data.nodes
      .filter((n) => `${n.text || ''} ${n.label || ''} ${n.url || ''} ${n.file || ''}`.toLowerCase().includes(q))
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .map((n) => n.id);
  }, [search, data.nodes]);
  const current = search && matches.length ? matches[((search.i % matches.length) + matches.length) % matches.length] : null;
  useEffect(() => {
    if (!current) return;
    const n = dataRef.current.nodes.find((x) => x.id === current);
    if (n) rf.setCenter(n.x + n.width / 2, n.y + n.height / 2, { zoom: Math.max(rf.getZoom(), 0.8), duration: 250 });
  }, [current]); // eslint-disable-line react-hooks/exhaustive-deps

  const shownNodes = useMemo(() => {
    if (!matches.length && !flash.size) return nodes;
    const hit = new Set(matches);
    return nodes.map((n) => {
      const cls = [hit.has(n.id) ? (n.id === current ? 'match current' : 'match') : '', flash.has(n.id) ? 'flash' : ''].filter(Boolean).join(' ');
      return cls ? { ...n, className: cls } : n;
    });
  }, [nodes, matches, current, flash]);

  // ------------------------------------------------------------------ keyboard, paste, drop

  useEffect(() => {
    const isField = (t) => t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.isContentEditable);
    const onKey = (e) => {
      if (isField(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (roRef.current && !(mod && (k === 'f' || k === 'a' || k === 'c'))) return; // view only: find, select, copy
      if (mod && k === 'f') {
        e.preventDefault();
        setSearch((s) => s || { q: '', i: 0 });
        setTimeout(() => searchRef.current && searchRef.current.select(), 0);
        return;
      }
      if (mod && k === 'a') {
        e.preventDefault();
        setNodes((nds) => nds.map((n) => ({ ...n, selected: true })));
        return;
      }
      if (mod && (k === 'c' || k === 'd')) {
        const payload = selectionPayload();
        if (!payload) return;
        e.preventDefault();
        if (k === 'd') {
          pasteCards(payload, null);
          return;
        }
        lastCopy = payload;
        const text = CLIP_PREFIX + JSON.stringify(payload);
        if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
        toast(`Copied ${payload.nodes.length} card${payload.nodes.length === 1 ? '' : 's'}.`);
        return;
      }
      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        api('undo', ws.id, topic).catch(() => {});
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        e.preventDefault();
        api('redo', ws.id, topic).catch(() => {});
      } else if (e.key === 'Enter' && !mod) {
        const sel = nodesRef.current.filter((n) => n.selected);
        if (sel.length === 1 && sel[0].type === 'text') {
          e.preventDefault();
          setEditingId(sel[0].id);
        }
      } else if (!mod && !e.altKey && e.key.length === 1 && /[nbt]/i.test(e.key)) {
        // N / B / T: new note / bug / task at the center
        e.preventDefault();
        addCard({ n: 'note', b: 'bug', t: 'task' }[e.key.toLowerCase()]);
      }
    };
    const onPaste = (e) => {
      if (isField(e.target) || roRef.current) return;
      const clipText = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
      if (clipText.startsWith(CLIP_PREFIX) || (lastCopy && !clipText && !(e.clipboardData && e.clipboardData.files.length))) {
        e.preventDefault();
        let payload = lastCopy;
        try {
          if (clipText.startsWith(CLIP_PREFIX)) payload = JSON.parse(clipText.slice(CLIP_PREFIX.length));
        } catch {
          /* fall back to the in-tab copy */
        }
        if (payload) pasteCards(payload, viewCenter());
        return;
      }
      const files = Array.from(e.clipboardData ? e.clipboardData.files : []);
      if (files.some((f) => f.type.startsWith('image/'))) {
        e.preventDefault();
        addImages(files);
        return;
      }
      const text = e.clipboardData && e.clipboardData.getData('text/plain');
      if (text && text.trim()) {
        e.preventDefault();
        const t = text.trim();
        if (/^https?:\/\/\S+$/i.test(t)) addCard('link', null, { url: t });
        else addCard('note', null, { text: t });
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste);
    };
  }, [ws.id, topic, addCard, addImages, pasteCards]);

  // ------------------------------------------------------------------ React Flow handlers

  // React Flow 13 hands over a Changeset. Removals go through onDelete (one undo step on the
  // backend); everything else (drag positions, selection, dimensions) is local view state.
  const dropRemovals = (cs) => {
    for (const c of [...cs]) if (c.type === 'remove') cs.remove(c);
    return cs;
  };
  const onNodesChange = useCallback((cs) => {
    const changes = dropRemovals(cs);
    setNodes((nds) => changes.applyTo(nds));
  }, []);
  const onEdgesChange = useCallback((cs) => {
    const changes = dropRemovals(cs);
    setEdges((eds) => changes.applyTo(eds));
  }, []);

  const onDelete = useCallback(
    ({ nodes: dn, edges: de }) => {
      const ids = dn.map((n) => n.id);
      const gone = new Set(ids);
      const edgeIds = de.filter((e) => !gone.has(e.source) && !gone.has(e.target)).map((e) => e.id);
      const ops = [];
      if (ids.length) ops.push({ op: 'removeNodes', ids });
      if (edgeIds.length) ops.push({ op: 'removeEdges', ids: edgeIds });
      if (ops.length) send(ops, { label: 'Delete' });
    },
    [send]
  );

  const onConnect = useCallback(
    (c) => {
      if (!c.source || !c.target || c.source === c.target) return;
      send([{ op: 'addEdge', edge: { fromNode: c.source, toNode: c.target, fromSide: c.sourceHandle || undefined, toSide: c.targetHandle || undefined, toEnd: 'arrow' } }], { label: 'Link' });
    },
    [send]
  );

  // A link dropped anywhere on a card, not only on one of its four small dots, joins that card at
  // the side nearest the pointer. Dropped on empty canvas: a menu there makes a new card, linked.
  const onConnectEnd = useCallback(
    (e, cs) => {
      if (cs.isValid || !cs.fromNode) return;
      const pt = 'changedTouches' in e && e.changedTouches.length ? e.changedTouches[0] : e;
      const el = document.elementFromPoint(pt.clientX, pt.clientY);
      const target = el && el.closest('.react-flow__node');
      const id = target && target.getAttribute('data-id');
      if (!target && !readOnly && el && el.closest('.react-flow__pane') && wrap.current) {
        const r = wrap.current.getBoundingClientRect();
        setCtxMenu({
          kind: 'connect',
          ids: [],
          x: pt.clientX - r.left,
          y: pt.clientY - r.top,
          at: rf.screenToFlowPosition({ x: pt.clientX, y: pt.clientY }),
          from: { id: cs.fromNode.id, side: (cs.fromHandle && cs.fromHandle.id) || undefined, at: cs.from },
        });
        return;
      }
      if (!id || id === cs.fromNode.id) return;
      const r = target.getBoundingClientRect();
      const d = { top: pt.clientY - r.top, bottom: r.bottom - pt.clientY, left: pt.clientX - r.left, right: r.right - pt.clientX };
      const toSide = Object.keys(d).reduce((a, b) => (d[b] < d[a] ? b : a));
      send([{ op: 'addEdge', edge: { fromNode: cs.fromNode.id, toNode: id, fromSide: (cs.fromHandle && cs.fromHandle.id) || undefined, toSide, toEnd: 'arrow' } }], { label: 'Link' });
    },
    [send, readOnly, rf]
  );

  const onNodeDragStart = useCallback((_e, _node, dragged) => {
    const all = dataRef.current.nodes;
    const ids = new Set(dragged.map((n) => n.id));
    const start = new Map(nodesRef.current.map((n) => [n.id, { ...n.position }]));
    const groups = [];
    for (const d of dragged) {
      const g = all.find((n) => n.id === d.id);
      if (g && g.type === 'group') groups.push({ id: g.id, kids: childrenOf(all, g).map((k) => k.id).filter((k) => !ids.has(k)) });
    }
    dragRef.current = { start, groups, dragged: ids };
  }, []);

  const onNodeDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d || !d.groups.length) return;
    setNodes((nds) => {
      const pos = new Map(nds.map((n) => [n.id, n.position]));
      const moves = new Map();
      for (const g of d.groups) {
        const now = pos.get(g.id);
        const s = d.start.get(g.id);
        if (!now || !s) continue;
        const dx = now.x - s.x;
        const dy = now.y - s.y;
        for (const k of g.kids) {
          const ks = d.start.get(k);
          if (ks) moves.set(k, { x: ks.x + dx, y: ks.y + dy });
        }
      }
      return moves.size ? nds.map((n) => (moves.has(n.id) ? { ...n, position: moves.get(n.id) } : n)) : nds;
    });
  }, []);

  const onNodeDragStop = useCallback(() => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    const ops = [];
    const moved = new Set([...d.dragged, ...d.groups.flatMap((g) => g.kids)]);
    for (const n of nodesRef.current) {
      if (!moved.has(n.id)) continue;
      const s = d.start.get(n.id);
      const x = Math.round(n.position.x);
      const y = Math.round(n.position.y);
      if (!s || Math.round(s.x) !== x || Math.round(s.y) !== y) ops.push({ op: 'updateNode', id: n.id, patch: { x, y } });
    }
    if (ops.length) send(ops, { label: 'Move' });
    if (pending.current) {
      const p = pending.current;
      pending.current = null;
      applySnapshot(p);
    }
  }, [send, applySnapshot]);

  const onSelectionChange = useCallback(
    ({ nodes: sel }) => {
      const unseen = sel.filter((n) => n.data && n.data.node && n.data.node.vice && n.data.node.vice.seen === false).map((n) => n.id);
      if (unseen.length) api('markSeen', ws.id, topic, unseen).catch(() => {});
    },
    [ws.id, topic]
  );

  const onEdgeDoubleClick = useCallback(
    async (_e, edge) => {
      const label = await ask({ title: 'Link label', value: edge.label || '', placeholder: 'e.g. causes, blocks, part of' });
      if (label == null) return;
      send([{ op: 'updateEdge', id: edge.id, patch: { label: label.trim() || null } }], { label: 'Edit link' });
    },
    [ask, send]
  );

  const openMenu = (e, kind, ids = []) => {
    e.preventDefault();
    const r = wrap.current.getBoundingClientRect();
    setCtxMenu({ x: e.clientX - r.left, y: e.clientY - r.top, at: rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }), kind, ids });
  };
  const onPaneContextMenu = (e) => {
    if (readOnly) return e.preventDefault();
    openMenu(e, 'pane');
  };
  const onNodeContextMenu = (e, node) => {
    const selected = nodesRef.current.filter((n) => n.selected).map((n) => n.id);
    if (selected.length > 1 && selected.includes(node.id)) return openMenu(e, 'selection', selected);
    setNodes((nds) => nds.map((n) => ({ ...n, selected: n.id === node.id })));
    openMenu(e, 'node', [node.id]);
  };
  const onSelectionContextMenu = (e, nodes) => openMenu(e, 'selection', nodes.map((n) => n.id));

  const menuAction = async (fn) => {
    const m = ctxMenu;
    setCtxMenu(null);
    await fn(m);
  };

  const duplicate = (ids) => {
    const all = dataRef.current.nodes;
    const set = new Set(ids);
    for (const g of all.filter((n) => set.has(n.id) && n.type === 'group')) for (const k of childrenOf(all, g)) set.add(k.id);
    pasteCards({ workspaceId: ws.id, nodes: all.filter((n) => set.has(n.id)), edges: dataRef.current.edges.filter((ed) => set.has(ed.fromNode) && set.has(ed.toNode)) }, null);
  };

  const renderMenu = () => {
    if (!ctxMenu) return null;
    const m = ctxMenu;
    const node = m.ids.length === 1 ? dataRef.current.nodes.find((n) => n.id === m.ids[0]) : null;
    const k = node ? kindOf(node) : null;
    const item = (label, fn, cls = '') => (
      <button key={label} className={cls} role="menuitem" onClick={() => menuAction(fn)}>
        {label}
      </button>
    );
    const items = [];
    const addHere = () => [
      <div key="h" className="menu-title">
        Add here
      </div>,
      item('Note', () => addCard('note', m.at)),
      item('Bug', () => addCard('bug', m.at)),
      item('Task', () => addCard('task', m.at)),
      item('Decision', () => addCard('decision', m.at)),
      item('Spec', () => addCard('spec', m.at)),
      item('Image…', () => {
        fileAt.current = m.at;
        fileInput.current && fileInput.current.click();
      }),
      item('File…', () => addFileCard(m.at)),
      item('Link…', async () => {
        const url = await ask({ title: 'Add a link', placeholder: 'https://…', okLabel: 'Add' });
        if (url && /^https?:\/\//i.test(url.trim())) addCard('link', m.at, { url: url.trim() });
      }),
    ];
    if (m.kind === 'node' && node && node.type === 'group' && !readOnly) {
      // inside a column: add cards there, then the group's own actions
      items.push(...addHere(), <div key="sg" className="menu-sep" />, <div key="hg" className="menu-title">{node.label || 'Group'}</div>);
    }
    if (m.kind === 'connect' && m.from) {
      // an arrow let go on empty canvas: the new card goes there, linked from where it started
      const linkTo = (id) => {
        if (!id) return;
        send([{ op: 'addEdge', edge: { fromNode: m.from.id, toNode: id, fromSide: m.from.side, toEnd: 'arrow' } }], { label: 'Link' });
      };
      items.push(
        <div key="h" className="menu-title">
          New linked card
        </div>,
        item('Note', () => linkTo(addCard('note', m.at))),
        item('Task', () => linkTo(addCard('task', m.at))),
        item('Bug', () => linkTo(addCard('bug', m.at))),
        item('Decision', () => linkTo(addCard('decision', m.at))),
        item('Spec', () => linkTo(addCard('spec', m.at))),
        item('Link…', async () => {
          const url = await ask({ title: 'Add a link', placeholder: 'https://…', okLabel: 'Add' });
          if (url && /^https?:\/\//i.test(url.trim())) linkTo(addCard('link', m.at, { url: url.trim() }));
        })
      );
    } else if (m.kind === 'pane') {
      items.push(
        <div key="h" className="menu-title">
          Add here
        </div>,
        item('Note', () => addCard('note', m.at)),
        item('Bug', () => addCard('bug', m.at)),
        item('Task', () => addCard('task', m.at)),
        item('Decision', () => addCard('decision', m.at)),
        item('Spec', () => addCard('spec', m.at)),
        item('Group', () => addCard('group', m.at)),
        item('Image…', () => {
          fileAt.current = m.at;
          fileInput.current && fileInput.current.click();
        }),
        item('File…', () => addFileCard(m.at)),
        item('Link…', async () => {
          const url = await ask({ title: 'Add a link', placeholder: 'https://…', okLabel: 'Add' });
          if (url && /^https?:\/\//i.test(url.trim())) addCard('link', m.at, { url: url.trim() });
        })
      );
      if (lastCopy) items.push(<div key="s" className="menu-sep" />, item(`Paste ${lastCopy.nodes.length} card${lastCopy.nodes.length === 1 ? '' : 's'}`, () => pasteCards(lastCopy, m.at)));
    } else if (m.kind === 'node' && node) {
      if (node.type === 'text' && !readOnly) items.push(item('Edit text', () => setEditingId(node.id)));
      if (k === 'image') items.push(item('Open image', () => setLightbox(node.file)), item('Show in folder', () => ctx.showAsset(node.file)));
      if (k === 'link') items.push(item('Open link', () => ctx.openUrl(node.url)));
      if (k === 'file') items.push(item('Open file', () => ctx.openFile(node.file, node.vice && node.vice.line)), item('Show in folder', () => ctx.showFile(node.file)));
      if (node.type !== 'group') items.push(item(`Comments${node.vice && node.vice.comments && node.vice.comments.length ? ` (${node.vice.comments.length})` : ''}…`, () => setCommentsFor(node.id)));
      if (data.stale && data.stale[node.id] && !readOnly) items.push(item('Mark as up to date', () => ctx.refreshSources([node.id])));
      if (node.type === 'text' && !readOnly) {
        items.push(<div key="s1" className="menu-sep" />);
        for (const kk of ['note', 'bug', 'task', 'decision', 'spec']) if (kk !== k) items.push(item(`Turn into ${KIND_LABEL[kk].toLowerCase()}`, () => ctx.setKind(node.id, kk)));
      }
      if (!readOnly) {
        items.push(
          <div key="s2" className="menu-sep" />,
          item('Duplicate', () => duplicate([node.id])),
          item('Bring to front', () => send([{ op: 'toFront', ids: [node.id] }], { label: 'Bring to front' })),
          item('Archive', () => ctx.archive([node.id])),
          item('Delete', () => send([{ op: 'removeNodes', ids: [node.id] }], { label: 'Delete' }), 'danger')
        );
      }
      if (readOnly) items.push(item('Copy', () => (lastCopy = { workspaceId: ws.id, nodes: [node], edges: [] })));
    } else if (m.kind === 'selection') {
      items.push(<div key="h" className="menu-title">{m.ids.length} cards</div>);
      if (!readOnly) {
        items.push(
          item('Duplicate', () => duplicate(m.ids)),
          item('Bring to front', () => send([{ op: 'toFront', ids: m.ids }], { label: 'Bring to front' })),
          item('Archive', () => ctx.archive(m.ids)),
          item('Delete', () => send([{ op: 'removeNodes', ids: m.ids }], { label: 'Delete' }), 'danger')
        );
      }
    }
    if (!items.length) return null;
    const maxY = wrap.current ? wrap.current.clientHeight - 20 : 600;
    // while the "new linked card" menu is open, the arrow stays drawn from its card to the drop point
    let pending = null;
    if (m.kind === 'connect' && m.from && m.from.at && wrap.current) {
      const r = wrap.current.getBoundingClientRect();
      const s = rf.flowToScreenPosition(m.from.at);
      pending = (
        <svg className="pending-link" aria-hidden>
          <line x1={s.x - r.left} y1={s.y - r.top} x2={m.x} y2={m.y} />
          <circle cx={m.x} cy={m.y} r="4" />
        </svg>
      );
    }
    return (
      <>
        {pending}
        <div className="menu canvas-menu" role="menu" style={{ left: m.x, top: Math.min(m.y, maxY - items.length * 32) }} onMouseDown={(e) => e.stopPropagation()}>
          {items}
        </div>
      </>
    );
  };

  const onPaneDoubleClick = (e) => {
    if (readOnly) return;
    if (!(e.target instanceof Element) || !e.target.classList.contains('react-flow__pane')) return;
    addCard('note', rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };

  return (
    <BoardCtx.Provider value={ctxValue}>
      <div
        className="board-wrap"
        ref={wrap}
        onPointerMove={(e) => {
          pointerRef.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerLeave={() => {
          pointerRef.current = null;
        }}
        onDoubleClick={onPaneDoubleClick}
        onDragOver={(e) => {
          if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={(e) => {
          if (readOnly) return;
          const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
          if (!files.length) return;
          e.preventDefault();
          addImages(files, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
        }}
      >
        {renderMenu()}
        {commentsFor && (
          <Comments
            node={data.nodes.find((n) => n.id === commentsFor)}
            readOnly={readOnly}
            onClose={() => setCommentsFor(null)}
            onAdd={(text) => {
              const n = dataRef.current.nodes.find((x) => x.id === commentsFor);
              if (!n) return;
              const list = n.vice && Array.isArray(n.vice.comments) ? n.vice.comments : [];
              send([{ op: 'updateNode', id: n.id, patch: { vice: { comments: [...list, { id: rid().slice(0, 8), by: { kind: 'user' }, text, at: Date.now() }].slice(-50) } } }], { label: 'Comment' });
            }}
          />
        )}
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = '';
            if (files.length) addImages(files, fileAt.current);
          }}
        />
        {search && (
          <div className="find-bar nodrag" onKeyDown={(e) => e.stopPropagation()}>
            <input
              ref={searchRef}
              autoFocus
              value={search.q}
              placeholder="Find on this board"
              onChange={(e) => setSearch({ q: e.target.value, i: 0 })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') setSearch((s) => ({ ...s, i: s.i + (e.shiftKey ? -1 : 1) }));
                if (e.key === 'Escape') setSearch(null);
              }}
            />
            <span className="find-count">{search.q.trim() ? (matches.length ? `${((search.i % matches.length) + matches.length) % matches.length + 1} / ${matches.length}` : 'No match') : ''}</span>
            <button className="find-close" title="Close (Esc)" onClick={() => setSearch(null)}>
              ×
            </button>
          </div>
        )}
        {lightbox && (
          <div className="lightbox" onClick={() => setLightbox(null)} onKeyDown={(e) => e.key === 'Escape' && setLightbox(null)} tabIndex={-1} ref={(el) => el && el.focus()}>
            <AssetImg rel={lightbox} className="lightbox-img" />
            <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
              <span className="lightbox-name">{lightbox.split('/').pop()}</span>
              <button className="btn" onClick={() => ctx.showAsset(lightbox)}>
                Show in folder
              </button>
              <button className="btn" onClick={() => setLightbox(null)}>
                Close
              </button>
            </div>
          </div>
        )}
        <ReactFlow
          nodes={shownNodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onDelete={onDelete}
          onConnect={onConnect}
          onConnectEnd={onConnectEnd}
          connectionRadius={60}
          onNodeDragStart={onNodeDragStart}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          onSelectionChange={onSelectionChange}
          onEdgeDoubleClick={onEdgeDoubleClick}
          onPaneContextMenu={onPaneContextMenu}
          onNodeContextMenu={onNodeContextMenu}
          onSelectionContextMenu={onSelectionContextMenu}
          connectionMode={ConnectionMode.Loose}
          colorMode={colorMode}
          fitView
          fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
          minZoom={0.1}
          maxZoom={2.5}
          zoomOnDoubleClick={false}
          panOnScroll
          selectionOnDrag
          panOnDrag={[1, 2]}
          selectionMode={SelectionMode.Partial}
          deleteKeyCode={readOnly ? null : ['Delete', 'Backspace']}
          nodesDraggable={!readOnly}
          nodesConnectable={!readOnly}
          multiSelectionKeyCode={['Shift', 'Control', 'Meta']}
          elevateNodesOnSelect={false}
          snapToGrid
          snapGrid={[10, 10]}
          attributionPosition="top-right"
        >
          <HandleScale target={wrap} />
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
          <Controls showInteractive={false} position="bottom-left" />
          <MiniMap pannable zoomable position="bottom-right" nodeColor={(n) => (n.type === 'group' ? 'transparent' : colorCss(n.data.node.color) || 'var(--mm-node)')} nodeStrokeColor={(n) => (n.type === 'group' ? 'var(--mm-group)' : 'transparent')} />
        </ReactFlow>
      </div>
    </BoardCtx.Provider>
  );
}

function Comments({ node, readOnly, onClose, onAdd }) {
  const [text, setText] = useState('');
  if (!node) return null;
  const list = node.vice && Array.isArray(node.vice.comments) ? node.vice.comments : [];
  const who = (c) => (c.by && c.by.kind === 'agent' ? (c.by.agent === 'claude' ? 'Claude' : c.by.agent === 'codex' ? 'Codex' : c.by.agent || 'AI') : 'You');
  const send = () => {
    const t = text.trim();
    if (!t) return;
    onAdd(t);
    setText('');
  };
  return (
    <aside className="comments-panel nodrag" onKeyDown={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
      <header>
        <span className="cp-title" title={titleOf(node)}>
          {titleOf(node) || 'Card'}
        </span>
        <button className="find-close" title="Close" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="cp-list">
        {list.length === 0 && <p className="cp-empty">No comments yet. Comments are visible to AI agents (board_read) and they can reply.</p>}
        {list.map((c) => (
          <div key={c.id || c.at} className={`cp-item ${c.by && c.by.kind === 'agent' ? 'agent' : ''}`}>
            <div className="cp-meta">
              <b>{who(c)}</b> · {new Date(c.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </div>
            <div className="cp-text">{c.text}</div>
          </div>
        ))}
      </div>
      {!readOnly && (
        <div className="cp-new">
          <textarea
            autoFocus
            value={text}
            placeholder="Write a comment… (Ctrl+Enter)"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send();
              if (e.key === 'Escape') onClose();
            }}
          />
          <button className="btn primary" disabled={!text.trim()} onClick={send}>
            Comment
          </button>
        </div>
      )}
    </aside>
  );
}
