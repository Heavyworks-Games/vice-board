'use strict';
// A PNG "snapshot" of a board, rendered on the server so an agent can SEE the layout: overlapping
// cards, text that does not fit its card, tangled arrows, unreadable tables. The live UI is a React
// Flow webview the backend cannot capture, so this builds an SVG from the document geometry
// (mirroring the UI's card metrics from ui-src/styles.css) and rasterizes it with resvg (wasm).
// It is a faithful layout preview, not a pixel-exact copy of the UI.
//
// buildSvg(doc, opts)            -> { svg, width, height, scale, warnings }   (sync, no wasm)
// renderSnapshot(doc, opts)      -> Promise<{ png: Buffer, width, height, scale, warnings }>
//
// opts: { dir, groupId?, ids?, maxWidth = 2000, maxHeight = 4000, theme: 'dark' | 'light' }

const fs = require('fs');
const path = require('path');

const PRESETS = { 1: '#e5484d', 2: '#f76b15', 3: '#e2a336', 4: '#30a46c', 5: '#0b9bb5', 6: '#8e4ec6' };
const TRACKED = ['bug', 'task', 'decision', 'spec'];
const KIND_LABEL = { bug: 'Bug', task: 'Task', decision: 'Decision', spec: 'Spec' };
const STATUS_LABEL = { open: 'Open', fixed: 'Fixed', wontfix: "Won't fix", todo: 'To do', doing: 'Doing', done: 'Done' };
const DONE_STATUSES = ['fixed', 'done', 'wontfix'];
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MARGIN = 40;
const MAX_SCALE = 1.5;
const GROUP_LABEL_SPACE = 26; // the group label sits above the box
const MAX_WARNINGS = 60;

// Card metrics (ui-src/styles.css: .card, .card-head, .md, .thumbs)
const BORDER = 1;
const HEAD_H = 9 + 19; // .card-head padding-top + status pill height
const MD_PAD_X = 12;
const MD_PAD_TOP = 10;
const MD_PAD_TOP_AFTER_HEAD = 6;
const MD_PAD_BOTTOM = 12;
const THUMB_H = 96;
const THUMB_STRIP = THUMB_H + 10; // .thumbs padding-bottom
const BODY = 13;

// ------------------------------------------------------------------------------------------ colors

function hexRgb(h) {
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(String(h == null ? '' : h).trim());
  if (!m) return null;
  let s = m[1];
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
}
const toHex = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** t of color a over color b, as an opaque hex color. */
function mix(a, b, t) {
  const x = hexRgb(a);
  const y = hexRgb(b);
  return toHex(x.map((v, i) => v * t + y[i] * (1 - t)));
}

/** JSON Canvas color ('1'..'6' or '#rrggbb') -> '#rrggbb' or null. */
function colorOf(c) {
  if (c == null || c === '') return null;
  const s = String(c).trim();
  if (PRESETS[s]) return PRESETS[s];
  const rgb = hexRgb(s);
  return rgb ? toHex(rgb) : null;
}

function makeTheme(name) {
  const t =
    name === 'light'
      ? { bg: '#f3f4f7', card: '#ffffff', text: '#1b1f27', text2: '#434b5c', muted: '#6b7385', accent: '#3d63dd', danger: '#dc3e42', success: '#2b9a66', ink: '#0f172a' }
      : { bg: '#111317', card: '#1c2028', text: '#eef1f7', text2: '#bcc3d2', muted: '#8a93a6', accent: '#5e81f4', danger: '#e5484d', success: '#30a46c', ink: '#ffffff' };
  t.name = name === 'light' ? 'light' : 'dark';
  t.borderStrong = mix(t.ink, t.card, 0.16);
  t.border = mix(t.ink, t.card, 0.08);
  t.soft = mix(t.text, t.card, 0.09);
  t.tableHead = mix(t.text, t.card, 0.06);
  t.imageBg = mix(t.bg, t.card, 0.7);
  t.edge = name === 'light' ? '#8a93a6' : '#6f7789';
  t.overflow = name === 'light' ? '#d92d33' : '#ff5a5f';
  return t;
}

// --------------------------------------------------------------------------------------- svg bits

const r2 = (n) => Math.round(n * 100) / 100;

/** Escape text for XML; drops characters XML 1.0 cannot hold. */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g, '$1')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function el(tag, attrs, inner) {
  let s = '<' + tag;
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    s += ` ${k}="${typeof v === 'number' ? r2(v) : esc(v)}"`;
  }
  return inner == null ? s + '/>' : s + '>' + inner + '</' + tag + '>';
}

const rect = (x, y, w, h, a = {}) => el('rect', { x, y, width: Math.max(0, w), height: Math.max(0, h), ...a });

// ---------------------------------------------------------------------------------------- fonts
// resvg-wasm has no system fonts, so font files are loaded by hand. The same files are parsed
// (cmap + hmtx) to measure text, so wrapping and the overflow check match what resvg draws.

function parseFont(buf) {
  try {
    let base = 0;
    if (buf.toString('latin1', 0, 4) === 'ttcf') base = buf.readUInt32BE(12);
    const num = buf.readUInt16BE(base + 4);
    const t = {};
    for (let i = 0; i < num; i++) {
      const r = base + 12 + i * 16;
      t[buf.toString('latin1', r, r + 4)] = buf.readUInt32BE(r + 8);
    }
    if (t.head == null || t.hhea == null || t.hmtx == null || t.cmap == null) return null;
    const upm = buf.readUInt16BE(t.head + 18) || 1000;
    const asc = buf.readInt16BE(t.hhea + 4);
    const desc = buf.readInt16BE(t.hhea + 6);
    const nH = buf.readUInt16BE(t.hhea + 34);
    const glyph = cmapLookup(buf, t.cmap);
    if (!glyph || !nH) return null;
    const cache = new Map();
    const adv = (cp) => {
      let a = cache.get(cp);
      if (a !== undefined) return a;
      const g = glyph(cp);
      a = g ? buf.readUInt16BE(t.hmtx + Math.min(g, nH - 1) * 4) / upm : null;
      cache.set(cp, a);
      return a;
    };
    return { family: fontFamilyName(buf, t.name), asc: asc / upm, desc: -desc / upm, adv };
  } catch {
    return null;
  }
}

function cmapLookup(buf, cmap) {
  const n = buf.readUInt16BE(cmap + 2);
  let best = null;
  let bestRank = 0;
  for (let i = 0; i < n; i++) {
    const r = cmap + 4 + i * 8;
    const pid = buf.readUInt16BE(r);
    const eid = buf.readUInt16BE(r + 2);
    const off = cmap + buf.readUInt32BE(r + 4);
    const fmt = buf.readUInt16BE(off);
    const uni = pid === 0 || (pid === 3 && (eid === 1 || eid === 10 || eid === 0));
    const rank = !uni ? 0 : fmt === 12 ? 3 : fmt === 4 ? 2 : 0;
    if (rank > bestRank) {
      best = { off, fmt };
      bestRank = rank;
    }
  }
  if (!best) return null;
  const o = best.off;
  if (best.fmt === 12) {
    const groups = buf.readUInt32BE(o + 12);
    return (cp) => {
      let lo = 0;
      let hi = groups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = o + 16 + mid * 12;
        const start = buf.readUInt32BE(g);
        const end = buf.readUInt32BE(g + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return buf.readUInt32BE(g + 8) + (cp - start);
      }
      return 0;
    };
  }
  const segX2 = buf.readUInt16BE(o + 6);
  const segs = segX2 / 2;
  const endO = o + 14;
  const startO = endO + segX2 + 2;
  const deltaO = startO + segX2;
  const rangeO = deltaO + segX2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    let lo = 0;
    let hi = segs - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (buf.readUInt16BE(endO + mid * 2) < cp) lo = mid + 1;
      else hi = mid;
    }
    const start = buf.readUInt16BE(startO + lo * 2);
    if (cp < start || cp > buf.readUInt16BE(endO + lo * 2)) return 0;
    const delta = buf.readUInt16BE(deltaO + lo * 2);
    const ro = buf.readUInt16BE(rangeO + lo * 2);
    if (!ro) return (cp + delta) & 0xffff;
    const g = buf.readUInt16BE(rangeO + lo * 2 + ro + (cp - start) * 2);
    return g ? (g + delta) & 0xffff : 0;
  };
}

function fontFamilyName(buf, nameOff) {
  if (nameOff == null) return null;
  const count = buf.readUInt16BE(nameOff + 2);
  const strOff = nameOff + buf.readUInt16BE(nameOff + 4);
  let best = null;
  let bestRank = -1;
  for (let i = 0; i < count; i++) {
    const r = nameOff + 6 + i * 12;
    const pid = buf.readUInt16BE(r);
    const eid = buf.readUInt16BE(r + 2);
    const lid = buf.readUInt16BE(r + 4);
    const nid = buf.readUInt16BE(r + 6);
    if (nid !== 1 && nid !== 16) continue;
    const len = buf.readUInt16BE(r + 8);
    const start = strOff + buf.readUInt16BE(r + 10);
    let s = null;
    if (pid === 3 || pid === 0) s = Buffer.from(buf.subarray(start, start + len)).swap16().toString('utf16le');
    else if (pid === 1 && eid === 0) s = buf.toString('latin1', start, start + len);
    if (!s) continue;
    const rank = (nid === 16 ? 4 : 0) + (pid === 3 && lid === 0x409 ? 2 : 0) + (pid === 3 ? 1 : 0);
    if (rank > bestRank) {
      best = s;
      bestRank = rank;
    }
  }
  return best ? best.replace(/['"]/g, '').trim() : null;
}

function fontCandidates() {
  const win = path.join(process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows', 'Fonts');
  const lin = ['/usr/share/fonts/truetype', '/usr/share/fonts', '/usr/share/fonts/TTF', '/usr/local/share/fonts'];
  const linux = (sub, file) => lin.map((d) => path.join(d, sub, file)).concat(lin.map((d) => path.join(d, file)));
  const macSup = '/System/Library/Fonts/Supplemental';
  // Each set keeps regular + bold of one family together (bold text uses the bold face's family).
  const sets = [
    { sans: [path.join(win, 'segoeui.ttf')], bold: [path.join(win, 'segoeuib.ttf')] },
    { sans: [path.join(win, 'arial.ttf')], bold: [path.join(win, 'arialbd.ttf')] },
    { sans: linux('dejavu', 'DejaVuSans.ttf'), bold: linux('dejavu', 'DejaVuSans-Bold.ttf') },
    {
      sans: linux('liberation', 'LiberationSans-Regular.ttf').concat(linux('liberation-sans', 'LiberationSans-Regular.ttf')),
      bold: linux('liberation', 'LiberationSans-Bold.ttf').concat(linux('liberation-sans', 'LiberationSans-Bold.ttf')),
    },
    { sans: linux('noto', 'NotoSans-Regular.ttf'), bold: linux('noto', 'NotoSans-Bold.ttf') },
    { sans: [path.join(macSup, 'Arial.ttf'), '/Library/Fonts/Arial.ttf'], bold: [path.join(macSup, 'Arial Bold.ttf'), '/Library/Fonts/Arial Bold.ttf'] },
  ];
  const mono = [
    path.join(win, 'consola.ttf'),
    path.join(win, 'cour.ttf'),
    ...linux('dejavu', 'DejaVuSansMono.ttf'),
    ...linux('liberation', 'LiberationMono-Regular.ttf'),
    ...linux('liberation-mono', 'LiberationMono-Regular.ttf'),
    ...linux('noto', 'NotoSansMono-Regular.ttf'),
    path.join(macSup, 'Courier New.ttf'),
    '/System/Library/Fonts/Menlo.ttc',
  ];
  const symbol = [path.join(win, 'seguisym.ttf'), '/System/Library/Fonts/Apple Symbols.ttf', ...linux('dejavu', 'DejaVuSans.ttf')];
  const emoji = [path.join(win, 'seguiemj.ttf')];
  return { sets, mono, symbol, emoji };
}

let fontCache = null;

function readFont(file) {
  try {
    if (!fs.statSync(file).isFile()) return null;
    const buf = fs.readFileSync(file);
    const info = parseFont(buf);
    if (!info || !info.family) return null;
    return { file, buf, ...info };
  } catch {
    return null;
  }
}
const firstFont = (files, skip) => {
  for (const f of files) {
    if (skip && skip.has(f)) continue;
    const font = readFont(f);
    if (font) return font;
  }
  return null;
};

/** Font buffers + metrics, loaded once per process. */
function loadFonts() {
  if (fontCache) return fontCache;
  const c = fontCandidates();
  let sans = null;
  let bold = null;
  for (const set of c.sets) {
    sans = firstFont(set.sans);
    if (sans) {
      bold = firstFont(set.bold);
      break;
    }
  }
  const used = new Set([sans, bold].filter(Boolean).map((f) => f.file));
  const mono = firstFont(c.mono, used);
  if (mono) used.add(mono.file);
  const symbol = firstFont(c.symbol, used);
  if (symbol) used.add(symbol.file);
  const emoji = firstFont(c.emoji, used);
  const all = [sans, bold, mono, symbol, emoji].filter(Boolean);
  fontCache = { sans, bold, mono, symbol, emoji, buffers: all.map((f) => f.buf), any: all.length > 0 };
  return fontCache;
}

function quoteFamily(f) {
  return f ? `'${f}'` : null;
}

function makeText(fonts) {
  const fallbacks = [fonts.symbol, fonts.emoji].filter(Boolean);
  const order = {
    regular: [fonts.sans, ...fallbacks, fonts.mono].filter(Boolean),
    bold: [fonts.bold, fonts.sans, ...fallbacks].filter(Boolean),
    mono: [fonts.mono, fonts.sans, ...fallbacks].filter(Boolean),
  };
  const fam = (list) => [...new Set(list.filter(Boolean).map((f) => f.family))].map(quoteFamily);
  const famSans = fam([fonts.sans, ...fallbacks]).concat('sans-serif').join(', ');
  const famBold = fam([fonts.bold || fonts.sans, ...fallbacks]).concat('sans-serif').join(', ');
  const famMono = fam([fonts.mono, fonts.sans, ...fallbacks]).concat('monospace').join(', ');
  const asc = fonts.sans ? fonts.sans.asc : 0.92;
  const desc = fonts.sans ? fonts.sans.desc : 0.24;

  // Without any font file: rough per-character widths for a sans-serif face.
  const guess = (ch, st) => {
    if (st.mono) return 0.55;
    let w;
    if (ch === ' ') w = 0.27;
    else if (/[iljI.,:;'|!`]/.test(ch)) w = 0.27;
    else if (/[mwMW@]/.test(ch)) w = 0.85;
    else if (/[A-Z]/.test(ch)) w = 0.63;
    else if (/[0-9]/.test(ch)) w = 0.55;
    else if (ch.codePointAt(0) > 0x2e80) w = 1;
    else w = 0.5;
    return st.bold ? w * 1.06 : w;
  };

  const width = (str, st) => {
    const list = st.mono ? order.mono : st.bold ? order.bold : order.regular;
    let w = 0;
    let n = 0;
    for (const ch of String(str)) {
      n++;
      const cp = ch.codePointAt(0);
      let a = null;
      for (const f of list) {
        a = f.adv(cp);
        if (a != null) break;
      }
      if (a == null) a = list.length ? (cp > 0x2e80 ? 1 : 0.55) : guess(ch, st);
      w += a * st.size;
    }
    return w + (st.ls ? st.ls * n : 0);
  };

  /** One run of text; y is the baseline. */
  const draw = (x, y, str, st, extra = {}) =>
    el(
      'text',
      {
        x,
        y,
        'font-family': st.mono ? famMono : st.bold ? famBold : famSans,
        'font-size': st.size,
        'font-weight': st.bold ? 700 : null,
        'font-style': st.italic ? 'italic' : null,
        'text-decoration': st.strike ? 'line-through' : null,
        'letter-spacing': st.ls || null,
        fill: st.color,
        'xml:space': 'preserve',
        ...extra,
      },
      esc(str),
    );

  /** Baseline for text of a given size centred in a line box (CSS half-leading). */
  const baseline = (top, lh, size) => top + (lh - (asc + desc) * size) / 2 + asc * size;

  return { width, draw, baseline, famSans, famMono };
}

// ------------------------------------------------------------------------------- inline markdown

const INLINE = new RegExp(
  [
    '(`+)([^`]*?)\\1', // 1,2 code
    '\\*\\*([^*]+?)\\*\\*', // 3 bold
    '__([^_]+?)__', // 4 bold
    '~~([^~]+?)~~', // 5 strike
    '!\\[\\[([^\\]]+)\\]\\]', // 6 wiki embed
    '!\\[([^\\]]*)\\]\\(([^)\\s]*)[^)]*\\)', // 7,8 image
    '\\[\\[([^\\]]+)\\]\\]', // 9 wiki link
    '\\[([^\\]]+)\\]\\(([^)\\s]+)[^)]*\\)', // 10,11 link
    '(https?:\\/\\/[^\\s<>)]+)', // 12 bare url
    '\\*([^*\\s][^*]*?)\\*', // 13 em
    '(?<![A-Za-z0-9])_([^_\\s][^_]*?)_(?![A-Za-z0-9])', // 14 em
  ].join('|'),
  'g',
);

function inlineSegs(src, st, ctx) {
  const out = [];
  let last = 0;
  const s = String(src);
  for (const m of s.matchAll(INLINE)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index), st });
    last = m.index + m[0].length;
    if (m[1] != null) out.push({ text: m[2].trim() || m[2], st: { ...st, mono: true, code: true, bold: false, size: r2(st.size * (12 / 13)) } });
    else if (m[3] != null || m[4] != null) out.push(...inlineSegs(m[3] != null ? m[3] : m[4], { ...st, bold: true }, ctx));
    else if (m[5] != null) out.push(...inlineSegs(m[5], { ...st, strike: true }, ctx));
    else if (m[6] != null) out.push({ text: `[image: ${m[6].split('|')[0].split('/').pop()}]`, st: { ...st, italic: true, color: ctx.th.muted } });
    else if (m[8] != null) out.push({ text: `[image: ${m[7] || m[8].split('/').pop()}]`, st: { ...st, italic: true, color: ctx.th.muted } });
    else if (m[9] != null) {
      const [target, alias] = m[9].split('|');
      out.push({ text: alias || target, st: { ...st, color: ctx.th.accent } });
    } else if (m[10] != null) out.push(...inlineSegs(m[10], { ...st, color: ctx.th.accent }, ctx));
    else if (m[12] != null) out.push({ text: m[12], st: { ...st, color: ctx.th.accent } });
    else if (m[13] != null || m[14] != null) out.push(...inlineSegs(m[13] != null ? m[13] : m[14], { ...st, italic: true }, ctx));
  }
  if (last < s.length) out.push({ text: s.slice(last), st });
  return out.filter((x) => x.text !== '');
}

/** Segments -> measured tokens (words, spaces, inline-code chunks). */
function tokenize(segs, ctx) {
  const out = [];
  for (const seg of segs) {
    if (seg.st.code) {
      out.push({ text: seg.text, st: seg.st, w: ctx.T.width(seg.text, seg.st) + 8, pad: 4 });
      continue;
    }
    for (const part of seg.text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) out.push({ space: true, st: seg.st, w: ctx.T.width(' ', seg.st) });
      else out.push({ text: part, st: seg.st, w: ctx.T.width(part, seg.st) });
    }
  }
  return out;
}

/** Break a word wider than the line into pieces (CSS overflow-wrap: anywhere). */
function splitWord(tok, width, ctx) {
  const pad = (tok.pad || 0) * 2;
  const pieces = [];
  let cur = '';
  let curW = pad;
  for (const ch of tok.text) {
    const cw = ctx.T.width(ch, tok.st);
    if (cur && curW + cw > width) {
      pieces.push({ ...tok, text: cur, w: curW });
      cur = '';
      curW = pad;
    }
    cur += ch;
    curW += cw;
  }
  if (cur) pieces.push({ ...tok, text: cur, w: curW });
  return pieces;
}

/** Greedy word wrap. Returns lines of positioned items: { items: [{ text, st, x, w, pad }], w }. */
function wrap(tokens, width, ctx) {
  const lines = [];
  let cur = [];
  let curW = 0;
  let space = null;
  const flush = () => {
    lines.push({ items: cur, w: curW });
    cur = [];
    curW = 0;
    space = null;
  };
  const place = (tok) => {
    if (space && cur.length) curW += space.w;
    cur.push({ ...tok, x: curW });
    curW += tok.w;
    space = null;
  };
  for (const tok of tokens) {
    if (tok.space) {
      if (cur.length) space = tok;
      continue;
    }
    const sw = space && cur.length ? space.w : 0;
    if (cur.length && curW + sw + tok.w > width) flush();
    if (!cur.length && tok.w > width) {
      const pieces = splitWord(tok, width, ctx);
      pieces.forEach((p, i) => {
        place(p);
        if (i < pieces.length - 1) flush();
      });
    } else place(tok);
  }
  if (cur.length || !lines.length) flush();
  return lines;
}

/** Draw wrapped lines; returns the height used. */
function drawLines(lines, x, y, lhFactor, ctx, out, align = 'left', boxW = 0) {
  let top = y;
  for (const line of lines) {
    const size = Math.max(BODY * 0.5, ...line.items.map((it) => (it.st.code ? it.st.size / (12 / 13) : it.st.size)));
    const lh = size * lhFactor;
    const base = ctx.T.baseline(top, lh, size);
    const dx = align === 'right' ? boxW - line.w : align === 'center' ? (boxW - line.w) / 2 : 0;
    for (const it of line.items) {
      const ix = x + dx + it.x;
      if (it.st.code) {
        const h = it.st.size * 1.45;
        out.push(rect(ix, base - it.st.size * 1.05, it.w, h, { rx: 4, fill: ctx.th.soft }));
        out.push(ctx.T.draw(ix + it.pad, base, it.text, it.st));
      } else out.push(ctx.T.draw(ix, base, it.text, it.st));
    }
    top += lh;
  }
  return top - y;
}

// -------------------------------------------------------------------------------- block markdown

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function tableCells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function parseBlocks(src) {
  const lines = String(src == null ? '' : src)
    .replace(/\t/g, '    ')
    .split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^\s*(```+|~~~+)(.*)$/.exec(line))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence.slice(0, 3))) body.push(lines[i++]);
      blocks.push({ type: 'code', lines: body });
    } else if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = tableCells(line);
      const align = tableCells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : 'left'));
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(tableCells(lines[i++]));
      i--;
      blocks.push({ type: 'table', head, align, rows });
    } else if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) blocks.push({ type: 'heading', level: m[1].length, text: m[2].replace(/\s+#+\s*$/, '') });
    else if ((m = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line))) blocks.push({ type: 'item', list: 'check', level: lvl(m[1]), done: m[2] !== ' ', text: m[3] });
    else if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(line))) blocks.push({ type: 'item', list: 'ul', level: lvl(m[1]), text: m[2] });
    else if ((m = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line))) blocks.push({ type: 'item', list: 'ol', level: lvl(m[1]), num: m[2], text: m[3] });
    else if (/^\s*>\s?/.test(line)) blocks.push({ type: 'quote', text: line.replace(/^\s*>\s?/, '') });
    else if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) blocks.push({ type: 'hr' });
    else if (!line.trim()) blocks.push({ type: 'blank' });
    else blocks.push({ type: 'p', text: line });
  }
  return blocks;
}
const lvl = (indent) => Math.min(4, Math.floor(indent.replace(/\t/g, '    ').length / 2));

/**
 * Lay out and draw card Markdown at (x, y) within width. Returns { height, needWidth } where
 * needWidth > width means something (a table) is wider than the card.
 */
function renderMarkdown(src, x, y, width, ctx, out, baseSt) {
  const th = ctx.th;
  const blocks = parseBlocks(src);
  let cy = y;
  let prev = null;
  let needWidth = 0;
  for (const b of blocks) {
    if (b.type === 'blank') {
      if (prev && prev.type === 'item') prev = { type: 'p' }; // a blank line ends the list
      continue;
    }
    if (prev) cy += prev.type === 'item' && b.type === 'item' && prev.list === b.list ? 0 : b.type === 'hr' || prev.type === 'hr' ? 0 : 6;
    prev = b;
    if (b.type === 'p' || b.type === 'heading' || b.type === 'quote') {
      const size = b.type === 'heading' ? [17, 17, 15, 13.5, 13.5, 13, 13][b.level] : BODY;
      const st = { ...baseSt, size, bold: b.type === 'heading' || baseSt.bold, color: b.type === 'quote' ? th.text2 : baseSt.color };
      const ix = b.type === 'quote' ? 12 : 0;
      const lines = wrap(tokenize(inlineSegs(b.text, st, ctx), ctx), width - ix, ctx);
      const h = drawLines(lines, x + ix, cy, b.type === 'heading' ? 1.3 : 1.5, ctx, out);
      if (b.type === 'quote') out.push(rect(x, cy, 3, h, { fill: th.borderStrong }));
      cy += h;
    } else if (b.type === 'item') {
      const indent = b.list === 'check' ? b.level * 18 + 21 : (b.level + 1) * 18;
      const st = b.done ? { ...baseSt, color: th.muted, strike: true } : baseSt;
      const lines = wrap(tokenize(inlineSegs(b.text, st, ctx), ctx), width - indent, ctx);
      const firstLh = Math.max(BODY, ...lines[0].items.map((i) => (i.st.code ? BODY : i.st.size))) * 1.5;
      const base = ctx.T.baseline(cy, firstLh, BODY);
      if (b.list === 'check') {
        const bx = x + b.level * 18;
        const by = cy + (firstLh - 14) / 2;
        out.push(
          rect(bx + 0.75, by + 0.75, 12.5, 12.5, {
            rx: 3.5,
            fill: b.done ? th.success : 'none',
            stroke: b.done ? th.success : th.muted,
            'stroke-width': 1.5,
          }),
        );
        if (b.done) out.push(el('path', { d: `M${r2(bx + 3.5)} ${r2(by + 7.2)} l2.6 2.6 l4.6 -5.4`, fill: 'none', stroke: '#ffffff', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      } else if (b.list === 'ul') {
        out.push(el('circle', { cx: x + indent - 10, cy: base - BODY * 0.33, r: b.level ? 2 : 2.4, fill: b.level ? 'none' : baseSt.color, stroke: b.level ? baseSt.color : null, 'stroke-width': b.level ? 1 : null }));
      } else out.push(ctx.T.draw(x + indent - 5, base, b.num + '.', { ...baseSt, color: th.text2 }, { 'text-anchor': 'end' }));
      cy += drawLines(lines, x + indent, cy, 1.5, ctx, out);
    } else if (b.type === 'hr') {
      cy += 7;
      out.push(rect(x, cy, width, 1, { fill: th.border }));
      cy += 8;
    } else if (b.type === 'code') {
      const st = { size: 12, mono: true, color: th.text };
      const lh = 12 * 1.45;
      const inner = width - 16;
      const rows = [];
      for (const l of b.lines.length ? b.lines : ['']) {
        if (!l) rows.push('');
        else for (const p of splitWord({ text: l, st, w: ctx.T.width(l, st) }, inner, ctx)) rows.push(p.text);
      }
      const h = rows.length * lh + 12;
      out.push(rect(x, cy, width, h, { rx: 6, fill: th.soft }));
      rows.forEach((r, i) => {
        if (r) out.push(ctx.T.draw(x + 8, ctx.T.baseline(cy + 6 + i * lh, lh, 12), r, st));
      });
      cy += h;
    } else if (b.type === 'table') {
      const r = renderTable(b, x, cy, width, ctx, out, baseSt);
      cy += r.height;
      needWidth = Math.max(needWidth, r.needWidth);
    }
  }
  return { height: cy - y, needWidth };
}

function renderTable(b, x, y, width, ctx, out, baseSt) {
  const th = ctx.th;
  const cols = Math.max(b.head.length, ...b.rows.map((r) => r.length));
  const size = 12;
  const lh = size * 1.45;
  const PX = 6;
  const PY = 4;
  const MIN = 28;
  const all = [b.head, ...b.rows].map((r) => Array.from({ length: cols }, (_, i) => r[i] || ''));
  const segs = all.map((r, ri) => r.map((c) => inlineSegs(c, { ...baseSt, size, bold: ri === 0 }, ctx)));
  const toks = segs.map((r) => r.map((s) => tokenize(s, ctx)));
  // natural width per column (no wrapping), and the widest single word (the least it can shrink to)
  const natural = [];
  const minW = [];
  for (let c = 0; c < cols; c++) {
    let nat = MIN;
    let mw = MIN;
    for (const r of toks) {
      const t = r[c];
      nat = Math.max(nat, t.reduce((s, k) => s + k.w, 0) + PX * 2);
      const widest = Math.max(0, ...t.filter((k) => !k.space).map((k) => k.w + PX * 2));
      mw = Math.max(mw, Math.min(140, widest));
    }
    natural.push(nat);
    minW.push(Math.min(mw, nat));
  }
  let widths = natural.slice();
  const total = (ws) => ws.reduce((s, w) => s + w, 0);
  if (total(widths) > width) {
    // shrink columns toward their minimum, proportionally to how much they can give
    const slack = widths.map((w, i) => w - minW[i]);
    const over = total(widths) - width;
    const can = total(slack);
    widths = widths.map((w, i) => (can > 0 ? w - slack[i] * Math.min(1, over / can) : w));
  }
  const tableW = total(widths);
  const cells = toks.map((r) => r.map((t, c) => wrap(t, widths[c] - PX * 2, ctx)));
  const rowH = cells.map((r) => Math.max(...r.map((lines) => lines.length)) * lh + PY * 2);
  const h = total(rowH);
  out.push(rect(x, y, tableW, rowH[0], { fill: th.tableHead }));
  let cy = y;
  cells.forEach((r, ri) => {
    let cx = x;
    r.forEach((lines, c) => {
      drawLines(lines, cx + PX, cy + PY, 1.45, ctx, out, b.align[c] || 'left', widths[c] - PX * 2);
      cx += widths[c];
    });
    cy += rowH[ri];
    if (ri < cells.length - 1) out.push(rect(x, cy - 0.5, tableW, 1, { fill: ri === 0 ? th.borderStrong : th.border }));
  });
  let cx = x;
  for (let c = 0; c < cols - 1; c++) {
    cx += widths[c];
    out.push(rect(cx - 0.5, y, 1, h, { fill: th.border }));
  }
  out.push(rect(x + 0.5, y + 0.5, tableW - 1, h - 1, { rx: 3, fill: 'none', stroke: th.borderStrong, 'stroke-width': 1 }));
  return { height: h, needWidth: tableW };
}

// ---------------------------------------------------------------------------------------- images

function imageSize(buf) {
  try {
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf.toString('latin1', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    if (buf.toString('latin1', 0, 2) === 'BM') return { w: buf.readInt32LE(18), h: Math.abs(buf.readInt32LE(22)) };
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
      const f = buf.toString('latin1', 12, 16);
      if (f === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (f === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (f === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
      }
    }
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i++;
          continue;
        }
        const mk = buf[i + 1];
        if (mk === 0xff) {
          i++;
          continue;
        }
        if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) {
          i += 2;
          continue;
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch {
    /* unknown size */
  }
  return null;
}

/** Image file -> { uri, w, h } or { error }. Relative paths resolve against opts.dir. */
function loadImage(rel, ctx) {
  if (ctx.images.has(rel)) return ctx.images.get(rel);
  let res;
  const ext = (/\.([a-z0-9]+)$/i.exec(rel || '') || [])[1];
  if (!rel || !IMAGE_RE.test(rel)) res = { error: 'not an image' };
  else if (!ctx.dir && !path.isAbsolute(rel)) res = { error: 'no folder to resolve it' };
  else {
    const file = path.resolve(ctx.dir || '', rel);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) res = { error: 'missing' };
      else if (stat.size > MAX_IMAGE_BYTES) res = { error: `too large (${Math.round(stat.size / 1048576)} MB)` };
      else {
        const buf = fs.readFileSync(file);
        const size = imageSize(buf) || {};
        res = { uri: `data:${MIME[ext.toLowerCase()]};base64,${buf.toString('base64')}`, w: size.w, h: size.h };
      }
    } catch {
      res = { error: 'missing' };
    }
  }
  if (res.error && res.error !== 'not an image') ctx.warn(`Image ${rel}: ${res.error}, drawn as a placeholder`);
  ctx.images.set(rel, res);
  return res;
}

function imagePlaceholder(x, y, w, h, name, why, ctx, out) {
  const th = ctx.th;
  out.push(rect(x, y, w, h, { fill: th.soft }));
  const cx = x + w / 2;
  const cy = y + h / 2;
  if (h >= 40 && w >= 40) {
    // a tiny "picture" glyph: frame, sun, mountain
    out.push(rect(cx - 12, cy - 22, 24, 18, { rx: 3, fill: 'none', stroke: th.muted, 'stroke-width': 1.5 }));
    out.push(el('circle', { cx: cx - 5, cy: cy - 16, r: 2, fill: th.muted }));
    out.push(el('path', { d: `M${r2(cx - 11)} ${r2(cy - 6)} l7 -7 l5 5 l3 -3 l7 5`, fill: 'none', stroke: th.muted, 'stroke-width': 1.5 }));
  }
  if (h >= 30) {
    const st = { size: 11, color: th.muted };
    const label = fitText(`${name}${why ? ' (' + why + ')' : ''}`, w - 12, st, ctx);
    out.push(ctx.T.draw(cx, cy + (h >= 40 ? 12 : 4), label, st, { 'text-anchor': 'middle' }));
  }
}

/** Shorten text with an ellipsis to fit a width. */
function fitText(s, width, st, ctx) {
  s = String(s);
  if (ctx.T.width(s, st) <= width) return s;
  const chars = Array.from(s);
  while (chars.length > 1 && ctx.T.width(chars.join('') + '…', st) > width) chars.pop();
  return chars.join('') + '…';
}

// ----------------------------------------------------------------------------------------- nodes

const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function kindOf(n) {
  if (n.type === 'group') return 'group';
  if (n.type === 'link') return 'link';
  if (n.type === 'file') return IMAGE_RE.test(n.file || '') ? 'image' : 'file';
  const k = n.vice && n.vice.kind;
  return TRACKED.includes(k) ? k : 'note';
}

function titleOf(n) {
  let t;
  if (n.type === 'group') t = n.label || 'Group';
  else if (n.type === 'link') t = n.url || '';
  else if (n.type === 'file') t = n.file || '';
  else {
    const line = String(n.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    t = (line || '')
      .replace(/^(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+|>\s*)/, '')
      .replace(/\*\*|__|~~|`/g, '')
      .trim();
  }
  t = t.replace(/\s+/g, ' ');
  return t.length > 48 ? t.slice(0, 47) + '…' : t;
}

function cardColor(n, kind, th) {
  const c = colorOf(n.color);
  if (c) return c;
  if (kind === 'bug') return th.danger;
  if (kind === 'task') return th.accent;
  if (kind === 'decision') return PRESETS[6];
  if (kind === 'spec') return PRESETS[5];
  return null;
}

function statusColors(status, th) {
  if (status === 'open' || status === 'rejected' || status === 'blocked') return [th.danger, mix(th.danger, th.card, 0.14)];
  if (status === 'doing' || status === 'in-progress' || status === 'review' || status === 'proposed') return [th.accent, mix(th.accent, th.card, 0.15)];
  if (status === 'fixed' || status === 'done' || status === 'accepted' || status === 'approved') return [th.success, mix(th.success, th.card, 0.15)];
  return [th.text2, th.soft];
}

function drawHeader(n, kind, color, x, y, w, ctx, out) {
  const th = ctx.th;
  const v = n.vice || {};
  let cx = x + 10;
  const top = y + 9;
  const mid = top + 9.5;
  const tagSt = { size: 10, bold: true, color, ls: 0.6 };
  const tag = KIND_LABEL[kind].toUpperCase();
  out.push(ctx.T.draw(cx, mid + 3.6, tag, tagSt));
  cx += ctx.T.width(tag, tagSt) + 6;
  if (v.status) {
    const label = STATUS_LABEL[v.status] || String(v.status).replace(/^\w/, (c) => c.toUpperCase());
    const [fg, bg] = statusColors(v.status, th);
    const st = { size: 10.5, bold: true, color: fg };
    const pw = ctx.T.width(label, st) + 16;
    out.push(rect(cx, top, pw, 19, { rx: 9.5, fill: bg }));
    out.push(ctx.T.draw(cx + 8, mid + 3.8, label, st));
    cx += pw + 6;
  }
  const extra = [];
  if (v.severity && v.severity !== 'normal') {
    const sev = String(v.severity);
    extra.push([sev.replace(/^\w/, (c) => c.toUpperCase()), { size: 10.5, bold: true, color: sev === 'critical' ? th.danger : sev === 'high' ? mix(th.danger, th.text2, 0.7) : th.muted }]);
  }
  if (v.assignee) extra.push(['@' + v.assignee, { size: 11, color: th.muted }]);
  if (v.due) extra.push([String(v.due), { size: 11, color: th.muted }]);
  for (const [text, st] of extra) {
    if (cx > x + w - 20) break;
    const t = fitText(text, x + w - 10 - cx, st, ctx);
    out.push(ctx.T.draw(cx, mid + 3.8, t, st));
    cx += ctx.T.width(t, st) + 6;
  }
}

function drawThumbs(images, x, y, w, ctx, out) {
  const th = ctx.th;
  let cx = x + 10;
  const right = x + w - 10;
  let shown = 0;
  for (const rel of images) {
    const img = loadImage(rel, ctx);
    const tw = img.w && img.h ? Math.max(40, Math.min(220, (THUMB_H * img.w) / img.h)) : 128;
    if (cx + tw > right && shown > 0) break;
    const id = ctx.clip(cx, y, tw, THUMB_H, 7);
    const parts = [];
    if (img.uri) parts.push(el('image', { x: cx, y, width: tw, height: THUMB_H, preserveAspectRatio: 'xMidYMid slice', 'xlink:href': img.uri }));
    else imagePlaceholder(cx, y, tw, THUMB_H, rel.split('/').pop(), img.error, ctx, parts);
    out.push(el('g', { 'clip-path': `url(#${id})` }, parts.join('')));
    out.push(rect(cx + 0.5, y + 0.5, tw - 1, THUMB_H - 1, { rx: 7, fill: 'none', stroke: th.border }));
    cx += tw + 6;
    shown++;
  }
  if (shown < images.length) {
    const label = `+${images.length - shown}`;
    const st = { size: 11, bold: true, color: '#ffffff' };
    const pw = ctx.T.width(label, st) + 12;
    const px = Math.min(cx - 6, right) - pw - 4;
    out.push(rect(px, y + THUMB_H - 24, pw, 20, { rx: 10, fill: '#000000', 'fill-opacity': 0.6 }));
    out.push(ctx.T.draw(px + 6, y + THUMB_H - 10, label, st));
  }
}

function drawCard(n, ctx) {
  const th = ctx.th;
  const { x, y, width: w, height: h } = n;
  const kind = kindOf(n);
  const v = n.vice || {};
  const color = cardColor(n, kind, th);
  const out = [];
  const inner = [];
  const clipId = ctx.clip(x, y, w, h, 10);
  let overflow = null;

  if (kind === 'image') {
    out.push(rect(x, y, w, h, { rx: 10, fill: th.imageBg }));
    const img = loadImage(n.file, ctx);
    if (img.uri) inner.push(el('image', { x: x + BORDER, y: y + BORDER, width: w - 2, height: h - 2, preserveAspectRatio: 'xMidYMid meet', 'xlink:href': img.uri }));
    else imagePlaceholder(x, y, w, h, String(n.file).split('/').pop(), img.error, ctx, inner);
  } else {
    out.push(rect(x, y, w, h, { rx: 10, fill: th.card }));
    if (color) inner.push(rect(x, y, w, 3, { fill: color }));
    if (kind === 'link') drawLink(n, ctx, inner);
    else if (kind === 'file') drawFile(n, ctx, inner);
    else {
      const head = TRACKED.includes(kind);
      if (head) drawHeader(n, kind, color, x + BORDER, y + BORDER, w - 2, ctx, inner);
      const mdTop = y + BORDER + (head ? HEAD_H + MD_PAD_TOP_AFTER_HEAD : MD_PAD_TOP);
      const textW = w - 2 * BORDER - 2 * MD_PAD_X;
      const images = Array.isArray(v.images) ? v.images.filter((p) => typeof p === 'string' && p) : [];
      let thumbs = 0;
      if (images.length) {
        if (y + h - BORDER - THUMB_STRIP - MD_PAD_BOTTOM - mdTop >= BODY * 1.5) thumbs = THUMB_STRIP;
        else ctx.warn(`Card ${n.id} "${titleOf(n)}": ${images.length} screenshot(s) not shown, card is too short`);
      }
            const md = renderMarkdown(n.text || '', x + BORDER + MD_PAD_X, mdTop, textW, ctx, inner, { size: BODY, color: th.text, strike: v.status === 'fixed' || v.status === 'done' });
      if (!String(n.text || '').trim()) inner.push(ctx.T.draw(x + BORDER + MD_PAD_X, ctx.T.baseline(mdTop, BODY * 1.5, BODY), 'Empty', { size: BODY, italic: true, color: th.muted }));
      if (thumbs) drawThumbs(images, x + BORDER, y + h - BORDER - THUMB_STRIP, w - 2, ctx, inner);
      const need = mdTop - y + md.height + MD_PAD_BOTTOM + thumbs + BORDER;
      // flag text that is actually cut off, not text that only eats into the bottom padding
      const tall = need - MD_PAD_BOTTOM + 4 > h;
      const wide = md.needWidth > textW + 1;
      if (tall) ctx.warn(`Card ${n.id} "${titleOf(n)}": text needs ~${Math.ceil(need / 10) * 10}px, card is ${Math.round(h)}px tall`);
      if (wide) ctx.warn(`Card ${n.id} "${titleOf(n)}": table needs ~${Math.ceil((md.needWidth + 2 * MD_PAD_X + 2) / 10) * 10}px width, card is ${Math.round(w)}px wide`);
      if (tall || wide) overflow = true;
    }
  }
  out.push(el('g', { 'clip-path': `url(#${clipId})` }, inner.join('')));
  out.push(rect(x + 0.5, y + 0.5, w - 1, h - 1, { rx: 9.5, fill: 'none', stroke: th.borderStrong, 'stroke-width': 1 }));
  if (overflow) {
    out.push(rect(x - 1, y - 1, w + 2, h + 2, { rx: 11, fill: 'none', stroke: th.overflow, 'stroke-width': 2, 'stroke-dasharray': '7 4' }));
    const st = { size: 10.5, bold: true, color: '#ffffff' };
    const label = 'overflows';
    const pw = ctx.T.width(label, st) + 14;
    const px = x + w - pw - 8;
    const py = y + h - 11;
    out.push(rect(px, py, pw, 20, { rx: 10, fill: th.overflow }));
    out.push(ctx.T.draw(px + 7, py + 14, label, st));
  }
  const dim = DONE_STATUSES.includes(v.status) && TRACKED.includes(kind);
  return el('g', { opacity: dim ? 0.72 : null }, out.join(''));
}

function drawLink(n, ctx, out) {
  const th = ctx.th;
  const url = String(n.url || '');
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    /* not a URL */
  }
  const w = n.width - 28 - 2;
  const hostSt = { size: 14, bold: true, color: th.text };
  const urlSt = { size: 12, color: th.accent };
  const urlLines = wrap(tokenize([{ text: url, st: urlSt }], ctx), w, ctx).slice(0, 2);
  if (urlLines.length === 2) {
    const all = wrap(tokenize([{ text: url, st: urlSt }], ctx), w, ctx);
    if (all.length > 2) {
      const last = urlLines[1].items.map((i) => i.text).join(' ');
      urlLines[1] = { items: [{ text: fitText(last + '…', w, urlSt, ctx), st: urlSt, x: 0, w }], w };
    }
  }
  const hostH = 14 * 1.45;
  const total = hostH + 4 + urlLines.length * 12 * 1.45;
  let top = n.y + Math.max(13, (n.height - total) / 2);
  const x = n.x + 15;
  out.push(ctx.T.draw(x, ctx.T.baseline(top, hostH, 14), fitText(host, w, hostSt, ctx), hostSt));
  top += hostH + 4;
  drawLines(urlLines, x, top, 1.45, ctx, out);
}

function drawFile(n, ctx, out) {
  const th = ctx.th;
  const file = String(n.file || '');
  const name = file.split('/').pop() || file;
  const w = n.width - 24 - 2;
  const st = { size: 13, color: th.text2 };
  const lines = wrap(tokenize([{ text: name, st }], ctx), w, ctx).slice(0, 3);
  const lh = 13 * 1.45;
  const iconH = 26;
  const total = iconH + 8 + lines.length * lh;
  let top = n.y + Math.max(12, (n.height - total) / 2);
  const cx = n.x + n.width / 2;
  // page with a folded corner
  out.push(el('path', { d: `M${r2(cx - 10)} ${r2(top)} h13 l7 7 v19 h-20 z`, fill: 'none', stroke: th.muted, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }));
  out.push(el('path', { d: `M${r2(cx + 3)} ${r2(top)} v7 h7`, fill: 'none', stroke: th.muted, 'stroke-width': 1.5, 'stroke-linejoin': 'round' }));
  top += iconH + 8;
  for (const line of lines) {
    const x = cx - line.w / 2;
    for (const it of line.items) out.push(ctx.T.draw(x + it.x, ctx.T.baseline(top, lh, 13), it.text, st));
    top += lh;
  }
  if (file.includes('/') && top + 16 < n.y + n.height) {
    const dirSt = { size: 11, color: th.muted };
    out.push(ctx.T.draw(cx, ctx.T.baseline(top, 16, 11), fitText(file.slice(0, file.lastIndexOf('/')), w, dirSt, ctx), dirSt, { 'text-anchor': 'middle' }));
  }
}

function drawGroup(g, ctx) {
  const th = ctx.th;
  const c = colorOf(g.color) || th.text;
  const out = [];
  out.push(rect(g.x + 0.75, g.y + 0.75, g.width - 1.5, g.height - 1.5, { rx: 14, fill: c, 'fill-opacity': 0.04, stroke: c, 'stroke-opacity': 0.22, 'stroke-width': 1.5 }));
  const st = { size: 13, bold: true, color: colorOf(g.color) ? mix(c, th.text, 0.7) : th.text };
  out.push(ctx.T.draw(g.x + 2, g.y - 10, fitText(g.label || 'Group', Math.max(80, g.width + 200), st, ctx), st));
  return out.join('');
}

// ----------------------------------------------------------------------------------------- edges

const SIDES = ['top', 'right', 'bottom', 'left'];

function facingSides(a, b) {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2);
  const dy = b.y + b.height / 2 - (a.y + a.height / 2);
  if (Math.abs(dx) * 0.8 > Math.abs(dy)) return dx > 0 ? ['right', 'left'] : ['left', 'right'];
  return dy > 0 ? ['bottom', 'top'] : ['top', 'bottom'];
}

function anchor(n, side) {
  if (side === 'top') return [n.x + n.width / 2, n.y];
  if (side === 'bottom') return [n.x + n.width / 2, n.y + n.height];
  if (side === 'left') return [n.x, n.y + n.height / 2];
  return [n.x + n.width, n.y + n.height / 2];
}

// React Flow's bezier: handles pull along the side's normal
const ctrlOffset = (d) => (d >= 0 ? 0.5 * d : 0.25 * 25 * Math.sqrt(-d));
function control(side, x1, y1, x2, y2) {
  if (side === 'left') return [x1 - ctrlOffset(x1 - x2), y1];
  if (side === 'right') return [x1 + ctrlOffset(x2 - x1), y1];
  if (side === 'top') return [x1, y1 - ctrlOffset(y1 - y2)];
  return [x1, y1 + ctrlOffset(y2 - y1)];
}

const NORMAL = { top: [0, -1], bottom: [0, 1], left: [-1, 0], right: [1, 0] };

function arrowHead(tip, from, side, color) {
  let dx = tip[0] - from[0];
  let dy = tip[1] - from[1];
  let len = Math.hypot(dx, dy);
  if (len < 0.01) {
    [dx, dy] = NORMAL[side].map((v) => -v);
    len = 1;
  }
  dx /= len;
  dy /= len;
  const L = 10;
  const W = 5;
  const bx = tip[0] - dx * L;
  const by = tip[1] - dy * L;
  return el('path', { d: `M${r2(tip[0])} ${r2(tip[1])} L${r2(bx - dy * W)} ${r2(by + dx * W)} L${r2(bx + dy * W)} ${r2(by - dx * W)} Z`, fill: color });
}

function drawEdge(e, from, to, ctx) {
  const th = ctx.th;
  const [fs0, ts0] = facingSides(from, to);
  const fs = SIDES.includes(e.fromSide) ? e.fromSide : fs0;
  const ts = SIDES.includes(e.toSide) ? e.toSide : ts0;
  const s = anchor(from, fs);
  const t = anchor(to, ts);
  const c1 = control(fs, s[0], s[1], t[0], t[1]);
  const c2 = control(ts, t[0], t[1], s[0], s[1]);
  const color = colorOf(e.color) || th.edge;
  const out = [];
  out.push(
    el('path', {
      d: `M${r2(s[0])} ${r2(s[1])} C${r2(c1[0])} ${r2(c1[1])} ${r2(c2[0])} ${r2(c2[1])} ${r2(t[0])} ${r2(t[1])}`,
      fill: 'none',
      stroke: color,
      'stroke-width': 1.75,
    }),
  );
  if (e.toEnd !== 'none') out.push(arrowHead(t, c2, ts, color));
  if (e.fromEnd === 'arrow') out.push(arrowHead(s, c1, fs, color));
  if (e.label) {
    const mx = (s[0] + 3 * c1[0] + 3 * c2[0] + t[0]) / 8;
    const my = (s[1] + 3 * c1[1] + 3 * c2[1] + t[1]) / 8;
    const st = { size: 11, color: th.text2 };
    const label = fitText(String(e.label).replace(/\s+/g, ' '), 260, st, ctx);
    const lw = ctx.T.width(label, st) + 12;
    const lh = 20;
    out.push(rect(mx - lw / 2, my - lh / 2, lw, lh, { rx: 5, fill: th.bg, stroke: colorOf(e.color) || th.borderStrong, 'stroke-width': 1 }));
    out.push(ctx.T.draw(mx, ctx.T.baseline(my - lh / 2, lh, 11), label, st, { 'text-anchor': 'middle' }));
  }
  return out.join('');
}

// ------------------------------------------------------------------------------------- the board

function normalize(doc) {
  if (typeof doc === 'string') doc = JSON.parse(doc);
  doc = doc || {};
  const nodes = [];
  const seen = new Set();
  for (const raw of Array.isArray(doc.nodes) ? doc.nodes : []) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || seen.has(raw.id)) continue;
    if (!['text', 'file', 'link', 'group'].includes(raw.type)) continue;
    if (raw.vice && raw.vice.archived === true) continue;
    seen.add(raw.id);
    const group = raw.type === 'group';
    nodes.push({
      ...raw,
      x: num(raw.x, 0),
      y: num(raw.y, 0),
      width: Math.max(20, num(raw.width, group ? 400 : 260)),
      height: Math.max(20, num(raw.height, group ? 300 : 120)),
    });
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = (Array.isArray(doc.edges) ? doc.edges : []).filter((e) => e && byId.has(e.fromNode) && byId.has(e.toNode));
  return { nodes, edges, byId };
}

const area = (n) => n.width * n.height;
function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? { w, h } : null;
}
const contains = (g, n) => n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height;

function boundsOf(list) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const n of list) {
    x0 = Math.min(x0, n.x);
    y0 = Math.min(y0, n.y - (n.type === 'group' ? GROUP_LABEL_SPACE : 0));
    x1 = Math.max(x1, n.x + n.width);
    y1 = Math.max(y1, n.y + n.height);
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Build the snapshot SVG. Sync and wasm-free; renderSnapshot rasterizes its output.
 * @returns {{ svg: string, width: number, height: number, scale: number, warnings: string[] }}
 */
function buildSvg(doc, opts = {}) {
  const { nodes, edges, byId } = normalize(doc);
  const th = makeTheme(opts.theme);
  const fonts = loadFonts();
  const warnings = [];
  let dropped = 0;
  const warn = (msg) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(msg);
    else dropped++;
  };
  let clipN = 0;
  const defs = [];
  const ctx = {
    th,
    T: makeText(fonts),
    dir: opts.dir || null,
    images: new Map(),
    warn,
    clip(x, y, w, h, rx) {
      const id = 'c' + clipN++;
      defs.push(el('clipPath', { id }, rect(x, y, w, h, { rx })));
      return id;
    },
  };
  if (!fonts.any) warn('No font files found on this machine: shapes are drawn but text is not');

  // area to show
  let area0;
  if (opts.groupId != null) {
    const g = byId.get(opts.groupId);
    if (!g || g.type !== 'group') throw new Error(`No group "${opts.groupId}" on this board`);
    area0 = boundsOf([g]);
  } else if (Array.isArray(opts.ids) && opts.ids.length) {
    const sel = opts.ids.map((id) => byId.get(id)).filter(Boolean);
    if (!sel.length) throw new Error('None of the given ids are on this board');
    area0 = boundsOf(sel);
  } else if (nodes.length) area0 = boundsOf(nodes);
  else {
    area0 = { x: 0, y: 0, width: 320, height: 200 };
    warn('The board is empty');
  }
  const view = { x: area0.x - MARGIN, y: area0.y - MARGIN, width: area0.width + 2 * MARGIN, height: area0.height + 2 * MARGIN };
  const maxW = Math.max(64, num(opts.maxWidth, 2000));
  const maxH = Math.max(64, num(opts.maxHeight, 4000));
  const scale = Math.min(MAX_SCALE, maxW / view.width, maxH / view.height);
  const width = Math.max(1, Math.min(maxW, Math.round(view.width * scale)));
  const height = Math.max(1, Math.min(maxH, Math.round(view.height * scale)));
  if (scale < 0.5) warn(`Scale ${r2(scale)}: small text may be unreadable; pass groupId or ids to zoom in`);

  const visible = (n) => overlap(n.type === 'group' ? { ...n, y: n.y - GROUP_LABEL_SPACE, height: n.height + GROUP_LABEL_SPACE } : n, view);
  const shown = nodes.filter(visible);
  const groups = shown.filter((n) => n.type === 'group').sort((a, b) => area(b) - area(a));
  const cards = shown.filter((n) => n.type !== 'group');

  const body = [];
  body.push(rect(view.x, view.y, view.width, view.height, { fill: th.bg }));
  for (const g of groups) body.push(drawGroup(g, ctx));
  for (const e of edges) body.push(drawEdge(e, byId.get(e.fromNode), byId.get(e.toNode), ctx));
  for (const n of cards) body.push(drawCard(n, ctx));

  // layout problems among what is shown
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const o = overlap(cards[i], cards[j]);
      if (o && o.w > 1 && o.h > 1) {
        warn(`Cards ${cards[i].id} "${titleOf(cards[i])}" and ${cards[j].id} "${titleOf(cards[j])}" overlap by ${Math.round(o.w)}x${Math.round(o.h)}px`);
      }
    }
  }
  for (const n of cards) {
    for (const g of groups) {
      const o = overlap(n, g);
      if (o && !contains(g, n)) warn(`Card ${n.id} "${titleOf(n)}" crosses the border of group ${g.id} "${titleOf(g)}" (partly inside)`);
    }
  }
  if (dropped) warnings.push(`...and ${dropped} more warnings`);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" ` +
    `viewBox="${r2(view.x)} ${r2(view.y)} ${r2(view.width)} ${r2(view.height)}">` +
    (defs.length ? `<defs>${defs.join('')}</defs>` : '') +
    body.join('') +
    '</svg>';
  return { svg, width, height, scale: Math.round(scale * 1000) / 1000, warnings };
}

// ----------------------------------------------------------------------------------------- resvg

let wasmReady = null;
let resvg = null;

function ensureWasm() {
  if (!wasmReady) {
    resvg = require('@resvg/resvg-wasm');
    const wasm = fs.readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm'));
    wasmReady = resvg.initWasm(wasm).catch((err) => {
      if (/already initiali[sz]ed/i.test(String(err && err.message))) return; // someone else did it
      wasmReady = null;
      throw err;
    });
  }
  return wasmReady;
}

/**
 * Render the board (or a group / some cards) to a PNG.
 * @returns {Promise<{ png: Buffer, width: number, height: number, scale: number, warnings: string[] }>}
 */
async function renderSnapshot(doc, opts = {}) {
  const built = buildSvg(doc, opts);
  await ensureWasm();
  const fonts = loadFonts();
  const sans = fonts.sans ? fonts.sans.family : 'sans-serif';
  const r = new resvg.Resvg(built.svg, {
    fitTo: { mode: 'original' },
    font: {
      fontBuffers: fonts.buffers,
      loadSystemFonts: false,
      defaultFontFamily: sans,
      sansSerifFamily: sans,
      monospaceFamily: fonts.mono ? fonts.mono.family : sans,
    },
  });
  try {
    const img = r.render();
    const png = Buffer.from(img.asPng());
    const out = { png, width: img.width, height: img.height, scale: built.scale, warnings: built.warnings };
    img.free();
    return out;
  } finally {
    r.free();
  }
}

/**
 * Height a text card needs at `width` (and the width its tables / code need), measured exactly
 * like the snapshot draws it — so sizing a card and checking it agree. null when no fonts load.
 */
let measureCtx;
function measureCard(node, width) {
  if (measureCtx === undefined) {
    const fonts = loadFonts();
    measureCtx = fonts.any ? { th: makeTheme('dark'), T: makeText(fonts), dir: null, images: new Map(), warn() {}, clip: () => 'm' } : null;
  }
  if (!measureCtx || !node) return null;
  const w = width || node.width || 260;
  const kind = kindOf(node);
  const head = TRACKED.includes(kind);
  const mdTop = BORDER + (head ? HEAD_H + MD_PAD_TOP_AFTER_HEAD : MD_PAD_TOP);
  const textW = w - 2 * BORDER - 2 * MD_PAD_X;
  const md = renderMarkdown(String(node.text || ''), 0, mdTop, textW, measureCtx, [], { size: BODY, color: '#000' });
  const images = node.vice && Array.isArray(node.vice.images) && node.vice.images.length ? THUMB_STRIP : 0;
  return {
    height: Math.ceil(mdTop + md.height + MD_PAD_BOTTOM + images + BORDER),
    minWidth: md.needWidth > textW + 1 ? Math.ceil(md.needWidth + 2 * MD_PAD_X + 2 * BORDER) : 0,
  };
}

module.exports = { renderSnapshot, buildSvg, measureCard };
