// Small, safe Markdown -> HTML for card text: everything is escaped first, then a few inline and
// block forms are recognised. Links only for http(s); they are opened by the backend on click.

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s) {
  let t = esc(s);
  t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" data-ext="1">$1</a>');
  t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" data-ext="1">$2</a>');
  return t;
}

const SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const isRow = (l) => /^\s*\|.*\|\s*$/.test(l) || (/\|/.test(l) && /^\s*[^|]+\|/.test(l) && !/^\s*[-*+>#]/.test(l));
/** Cells of a "| a | b |" row ("\|" stays a literal pipe). */
function cells(l) {
  const t = l.trim().replace(/^\|/, '').replace(/\|$/, '');
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

export function renderMarkdown(src) {
  const lines = String(src || '').split(/\r?\n/);
  const out = [];
  let list = null; // 'ul' | 'ol'
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    // fenced code: kept as is (no wrapping), until the closing fence
    if (/^\s*```/.test(line)) {
      close();
      const code = [];
      let j = i + 1;
      while (j < lines.length && !/^\s*```/.test(lines[j])) code.push(lines[j++]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      i = j;
      continue;
    }
    // table: a | row followed by a |---|---| separator
    if (isRow(line) && i + 1 < lines.length && SEP.test(lines[i + 1])) {
      close();
      const align = cells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : ''));
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c)}</${tag}>`;
      const head = cells(line);
      const rows = [];
      let j = i + 2;
      while (j < lines.length && isRow(lines[j])) rows.push(cells(lines[j++]));
      out.push(
        `<div class="md-table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows
          .map((r) => `<tr>${head.map((_h, k) => td('td', r[k] || '', k)).join('')}</tr>`)
          .join('')}</tbody></table></div>`
      );
      i = j - 1;
      continue;
    }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      close();
      const lvl = Math.min(m[1].length, 4);
      out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`);
    } else if ((m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line))) {
      if (list !== 'ul') {
        close();
        out.push('<ul class="checks">');
        list = 'ul';
      }
      const done = m[1] !== ' ';
      out.push(`<li class="${done ? 'done' : ''}" data-line="${i}"><span class="box">${done ? '✓' : ''}</span>${inline(m[2])}</li>`);
    } else if ((m = /^\s*[-*+]\s+(.*)$/.exec(line))) {
      if (list !== 'ul') {
        close();
        out.push('<ul>');
        list = 'ul';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      if (list !== 'ol') {
        close();
        out.push('<ol>');
        list = 'ol';
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if (/^\s*>\s?/.test(line)) {
      close();
      out.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`);
    } else if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      close();
      out.push('<hr>');
    } else if (!line.trim()) {
      close();
    } else {
      close();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  close();
  return out.join('');
}

/** Toggle the Markdown checkbox on a given line ("- [ ]" <-> "- [x]"). */
export function toggleCheck(src, lineNo) {
  const lines = String(src || '').split(/\r?\n/);
  const l = lines[lineNo];
  if (l == null) return src;
  lines[lineNo] = /\[[xX]\]/.test(l) ? l.replace(/\[[xX]\]/, '[ ]') : l.replace(/\[ \]/, '[x]');
  return lines.join('\n');
}
