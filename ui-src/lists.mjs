// Cards view (Trello-style lists) on top of the canvas data: a list is a top-level group, its
// cards are the cards inside it, top to bottom. Every change is a normal canvas op, so the board
// and the lists always show the same page. Pure functions (tested in test/lists.test.mjs).

export const PAD = 20; // inside a list, like lib/layout.js
export const GAP = 16; // between stacked cards
export const COL_W = 320;
export const COL_GAP = 40;

const TRACKED = ['bug', 'task', 'decision', 'spec'];
const FIRST_STATUS = { bug: 'open', task: 'todo', decision: 'proposed', spec: 'draft' };

export const archived = (n) => !!(n && n.vice && n.vice.archived);

export function kindOf(n) {
  if (!n) return 'note';
  if (n.type === 'group') return 'group';
  if (n.type === 'link') return 'link';
  if (n.type === 'file') return /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(n.file || '') ? 'image' : 'file';
  const k = n.vice && n.vice.kind;
  return TRACKED.includes(k) ? k : 'note';
}

/** Same rule as lib/canvas.js: inside, or the top-left corner is (a card that grew past the border). */
export function belongs(n, g) {
  if (n.id === g.id) return false;
  if (n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height) return true;
  if (n.type === 'group' && n.width * n.height >= g.width * g.height) return false;
  return n.x >= g.x && n.y >= g.y && n.x < g.x + g.width && n.y < g.y + g.height;
}

const area = (g) => g.width * g.height;
const byPos = (a, b) => a.y - b.y || a.x - b.x;

/** { lists: [{ group, cards }], loose: [cards in no list] }; lists left to right. */
export function buildLists(nodes) {
  const live = nodes.filter((n) => !archived(n));
  const groups = live.filter((n) => n.type === 'group');
  const tops = groups.filter((g) => !groups.some((o) => o.id !== g.id && belongs(g, o))).sort((a, b) => a.x - b.x || a.y - b.y);
  const lists = tops.map((group) => ({ group, cards: [] }));
  const loose = [];
  for (const n of live) {
    if (n.type === 'group') continue;
    let best = null;
    for (const l of lists) if (belongs(n, l.group) && (!best || area(l.group) < area(best.group))) best = l;
    (best ? best.cards : loose).push(n);
  }
  for (const l of lists) l.cards.sort(byPos);
  loose.sort(byPos);
  return { lists, loose };
}

// ------------------------------------------------------------------ status from the list's name

const TODO = /^(to ?-?do|todo|do|backlog|planned|next( up)?|open|new|ideas?)$/;
const DOING = /^(doing|in ?progress|wip|working|active|started|in review|review|testing|confirmed)$/;
const DONE = /^(done|finished|complete|completed|shipped|closed|fixed|resolved)$/;
const WONTFIX = /^(won'?t ?fix|wontfix|rejected|dropped|cancell?ed)$/;

const norm = (label) =>
  String(label || '')
    .toLowerCase()
    .replace(/[^a-z' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The status a card of `kind` gets in a list called `label`, or null when the name says nothing. */
export function statusForList(label, kind) {
  const l = norm(label);
  if (!l) return null;
  if (kind === 'task') {
    if (TODO.test(l)) return 'todo';
    if (DOING.test(l)) return 'doing';
    if (DONE.test(l)) return 'done';
    return null;
  }
  if (kind === 'bug') {
    if (WONTFIX.test(l)) return 'wontfix';
    if (DONE.test(l)) return 'fixed';
    if (TODO.test(l) || DOING.test(l) || /^bugs?$/.test(l)) return 'open';
    return null;
  }
  return null;
}

/** Kind of a card added at the bottom of a list: like its neighbours, else what the board holds. */
export function kindForNewCard(list, allCards) {
  const last = [...list.cards].reverse().find((c) => TRACKED.includes(kindOf(c)));
  if (last) return kindOf(last);
  const count = {};
  for (const c of allCards) {
    const k = kindOf(c);
    if (TRACKED.includes(k)) count[k] = (count[k] || 0) + 1;
  }
  const top = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
  if (top) return top[0];
  const l = norm(list.group.label);
  if (/^bugs?$/.test(l) || WONTFIX.test(l)) return 'bug';
  if (statusForList(l, 'task')) return 'task';
  return 'note';
}

/** The first list (left to right) whose name maps to `status` for a card of `kind`. */
export function listForStatus(lists, kind, status) {
  return lists.find((l) => statusForList(l.group.label, kind) === status) || null;
}

// ------------------------------------------------------------------ sizes and ops

/** Rough card height for a text at a width (lib/layout.js measureText, simplified). */
export function cardHeight(text, width, kind = 'note') {
  const perLine = Math.max(8, Math.floor((width - 24) / 7.1));
  let h = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^(#{1,6})\s+/.exec(raw);
    const scale = m ? [0, 1.45, 1.3, 1.15, 1.05, 1, 1][m[1].length] : 1;
    const body = raw.replace(/^(#{1,6}\s+|\s*[-*+]\s+(\[[ xX]\]\s+)?|\s*\d+[.)]\s+|>\s?)/, '');
    h += Math.max(1, Math.ceil((body.length * scale) / perLine)) * 19.5 * scale + (m ? 6 : 0);
  }
  const head = TRACKED.includes(kind) ? 34 : 0;
  const min = TRACKED.includes(kind) ? 90 : 60;
  return Math.min(2400, Math.max(min, Math.ceil((h + 22 + head) / 10) * 10));
}

/**
 * Ops that stack `cards` top to bottom in `group` (one column at the list's left padding) and
 * grow the group to fit. `over` (id -> { width?, height? }) changes cards on the way. Lists never
 * shrink: a column someone made tall on the board stays tall.
 */
export function stackOps(group, cards, over = new Map()) {
  const ops = [];
  const x = group.x + PAD;
  let y = group.y + PAD;
  for (const c of cards) {
    const o = over.get(c.id) || {};
    const patch = {};
    if (c.x !== x) patch.x = x;
    if (c.y !== y) patch.y = y;
    for (const k of ['width', 'height']) if (o[k] != null && o[k] !== c[k]) patch[k] = o[k];
    if (Object.keys(patch).length) ops.push({ op: 'updateNode', id: c.id, patch });
    y += (o.height != null ? o.height : c.height) + GAP;
  }
  const need = cards.length ? y - GAP + PAD - group.y : 0;
  if (need > group.height) ops.push({ op: 'updateNode', id: group.id, patch: { height: Math.ceil(need / 10) * 10 } });
  return ops;
}

const cardWidth = (group) => Math.max(120, group.width - PAD * 2);

/** A new text card at the bottom of `list`; returns { id, ops }. */
export function addCardOps(list, { id, text, kind, status }) {
  const g = list.group;
  const width = cardWidth(g);
  const height = cardHeight(text, width, kind);
  const bottom = list.cards.reduce((m, c) => Math.max(m, c.y + c.height + GAP), g.y + PAD);
  const node = { id, type: 'text', text, x: g.x + PAD, y: bottom, width, height };
  if (TRACKED.includes(kind)) node.vice = { kind, status: status || FIRST_STATUS[kind] };
  const ops = [{ op: 'addNode', node }];
  const need = bottom + height + PAD - g.y;
  if (need > g.height) ops.push({ op: 'updateNode', id: g.id, patch: { height: Math.ceil(need / 10) * 10 } });
  return { id, ops };
}

/**
 * Move card `id` to position `index` of list `toId` (index counted without the card itself).
 * Both lists are restacked; a tracked card takes the status its new list's name stands for.
 */
export function moveCardOps(model, id, toId, index) {
  const from = model.lists.find((l) => l.cards.some((c) => c.id === id)) || null;
  const card = (from ? from.cards : model.loose).find((c) => c.id === id);
  const to = model.lists.find((l) => l.group.id === toId);
  if (!card || !to) return [];
  const rest = to.cards.filter((c) => c.id !== id);
  const at = Math.max(0, Math.min(index, rest.length));
  const order = [...rest.slice(0, at), card, ...rest.slice(at)];
  if (from === to && order.every((c, i) => c.id === to.cards[i].id)) return [];
  const over = new Map();
  if (from !== to) over.set(id, { width: cardWidth(to.group) });
  const ops = stackOps(to.group, order, over);
  if (from && from !== to) ops.push(...stackOps(from.group, from.cards.filter((c) => c.id !== id)));
  const kind = kindOf(card);
  const status = from !== to ? statusForList(to.group.label, kind) : null;
  if (status && status !== ((card.vice && card.vice.status) || FIRST_STATUS[kind])) ops.push({ op: 'updateNode', id, patch: { vice: { status } } });
  return ops;
}

/**
 * Ops applied to a copy of `nodes` the way the store applies them (shallow merge, `vice` one level
 * deeper, null deletes). Used to show changes before the backend echoes them; idempotent, so ops
 * already in the snapshot can be applied again.
 */
export function applyOps(nodes, ops) {
  const out = nodes.slice();
  const at = new Map(out.map((n, i) => [n.id, i]));
  for (const o of ops) {
    if (o.op === 'addNode') {
      if (!at.has(o.node.id)) {
        at.set(o.node.id, out.length);
        out.push(o.node);
      }
    } else if (o.op === 'updateNode' && at.has(o.id)) {
      const i = at.get(o.id);
      const n = { ...out[i] };
      for (const [k, v] of Object.entries(o.patch || {})) {
        if (k === 'vice' && v && typeof v === 'object') {
          const vice = { ...(n.vice || {}) };
          for (const [vk, vv] of Object.entries(v)) {
            if (vv === null) delete vice[vk];
            else vice[vk] = vv;
          }
          n.vice = vice;
        } else if (v === null) delete n[k];
        else n[k] = v;
      }
      out[i] = n;
    }
  }
  return out;
}

/** A new empty list right of the others, as tall as the last one. */
export function addListOps(model, nodes, { id, label }) {
  const last = model.lists[model.lists.length - 1];
  let x = 0;
  let y = 0;
  if (last) {
    x = Math.max(...model.lists.map((l) => l.group.x + l.group.width)) + COL_GAP;
    y = last.group.y;
  } else {
    const live = nodes.filter((n) => !archived(n));
    if (live.length) {
      x = Math.max(...live.map((n) => n.x + n.width)) + COL_GAP * 2;
      y = Math.min(...live.map((n) => n.y));
    }
  }
  const width = last ? last.group.width : COL_W;
  const height = last ? Math.max(200, last.group.height) : 640;
  return [{ op: 'addNode', node: { id, type: 'group', label, x, y, width, height } }];
}
