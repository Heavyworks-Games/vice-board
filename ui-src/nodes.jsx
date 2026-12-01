import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Handle, NodeResizer, NodeToolbar, Position } from '@xyflow/react';
import { renderMarkdown, toggleCheck } from './markdown.js';
import { assetUrl } from './api.js';

export const BoardCtx = createContext(null);
export const useBoard = () => useContext(BoardCtx);

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
export const STATUSES = { bug: ['open', 'fixed', 'wontfix'], task: ['todo', 'doing', 'done'] };
export const STATUS_LABEL = { open: 'Open', fixed: 'Fixed', wontfix: "Won't fix", todo: 'To do', doing: 'Doing', done: 'Done' };
export const SEVERITIES = ['low', 'normal', 'high', 'critical'];
// JSON Canvas preset colors 1-6
export const COLORS = [
  { id: '1', name: 'Red', css: '#e5484d' },
  { id: '2', name: 'Orange', css: '#f76b15' },
  { id: '3', name: 'Yellow', css: '#e2a336' },
  { id: '4', name: 'Green', css: '#30a46c' },
  { id: '5', name: 'Cyan', css: '#0b9bb5' },
  { id: '6', name: 'Purple', css: '#8e4ec6' },
];

export function kindOf(n) {
  if (!n) return 'note';
  if (n.type === 'group') return 'group';
  if (n.type === 'link') return 'link';
  if (n.type === 'file') return IMAGE_EXT.test(n.file || '') ? 'image' : 'file';
  const k = n.vice && n.vice.kind;
  return k === 'bug' || k === 'task' ? k : 'note';
}

export function titleOf(n) {
  if (!n) return '';
  if (n.type === 'group') return n.label || 'Group';
  if (n.type === 'link') return n.url || '';
  if (n.type === 'file') return (n.file || '').split('/').pop();
  const line = String(n.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  return (line || 'Untitled').replace(/^(#{1,6}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '');
}

export function colorCss(c) {
  if (!c) return null;
  const preset = COLORS.find((x) => x.id === String(c));
  if (preset) return preset.css;
  return /^#[0-9a-f]{3,8}$/i.test(c) ? c : null;
}

function Handles() {
  return (
    <>
      <Handle type="source" position={Position.Top} id="top" />
      <Handle type="source" position={Position.Right} id="right" />
      <Handle type="source" position={Position.Bottom} id="bottom" />
      <Handle type="source" position={Position.Left} id="left" />
    </>
  );
}

function Resizer({ id, selected, min = [140, 60] }) {
  const ctx = useBoard();
  return (
    <NodeResizer
      isVisible={selected}
      minWidth={min[0]}
      minHeight={min[1]}
      lineClassName="rz-line"
      handleClassName="rz-handle"
      onResizeEnd={(_e, p) => ctx.resize(id, p)}
    />
  );
}

function Toolbar({ id, node }) {
  const ctx = useBoard();
  const kind = kindOf(node);
  return (
    <NodeToolbar isVisible={ctx.toolbarFor === id} position={Position.Top} offset={10} className="node-toolbar nodrag">
      {node.type === 'text' && (
        <div className="tb-seg" role="group" aria-label="Card kind">
          {['note', 'bug', 'task'].map((k) => (
            <button key={k} className={kind === k ? 'on' : ''} onClick={() => ctx.setKind(id, k)}>
              {k === 'note' ? 'Note' : k === 'bug' ? 'Bug' : 'Task'}
            </button>
          ))}
        </div>
      )}
      <div className="tb-colors" role="group" aria-label="Color">
        <button className={`dot none ${!node.color ? 'on' : ''}`} title="No color" onClick={() => ctx.patch(id, { color: null })} />
        {COLORS.map((c) => (
          <button key={c.id} className={`dot ${String(node.color) === c.id ? 'on' : ''}`} title={c.name} style={{ background: c.css }} onClick={() => ctx.patch(id, { color: c.id })} />
        ))}
      </div>
      <button className="tb-del" title="Delete (Del)" onClick={() => ctx.remove([id])}>
        Delete
      </button>
    </NodeToolbar>
  );
}

function AiMark({ id, node }) {
  const ctx = useBoard();
  const v = node.vice || {};
  if (v.seen !== false) return null;
  const who = (v.by && v.by.agent) || 'AI';
  return (
    <button className="ai-mark nodrag" title={`Edited by ${who} — click to mark as seen`} onClick={(e) => (e.stopPropagation(), ctx.markSeen([id]))}>
      {who === 'claude' ? 'Claude' : who === 'codex' ? 'Codex' : who === 'agy' ? 'AGY' : 'AI'}
    </button>
  );
}

function Editor({ id, initial }) {
  const ctx = useBoard();
  const [text, setText] = useState(initial);
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, []);
  return (
    <textarea
      ref={ref}
      className="editor nodrag nowheel nopan"
      value={text}
      placeholder="Write… (Markdown: # title, - list, - [ ] checkbox)"
      onChange={(e) => {
        setText(e.target.value);
        ctx.typeText(id, e.target.value);
      }}
      onBlur={() => ctx.stopEditing(id)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))) {
          e.preventDefault();
          ctx.stopEditing(id);
        }
      }}
    />
  );
}

function Markdown({ id, text }) {
  const ctx = useBoard();
  return (
    <div
      className="md nowheel"
      dangerouslySetInnerHTML={{ __html: renderMarkdown(text) || '<p class="empty">Double-click to write</p>' }}
      onClick={(e) => {
        const a = e.target.closest('a[data-ext]');
        if (a) {
          e.preventDefault();
          e.stopPropagation();
          ctx.openUrl(a.getAttribute('href'));
          return;
        }
        const li = e.target.closest('li[data-line]');
        if (li && e.target.closest('.box')) {
          e.stopPropagation();
          ctx.setText(id, toggleCheck(text, Number(li.getAttribute('data-line'))));
        }
      }}
    />
  );
}

export function AssetImg({ rel, className, alt = '' }) {
  const ctx = useBoard();
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let live = true;
    let tries = 0;
    let timer;
    // images of shared projects may still be downloading: retry for a while
    const load = () =>
      assetUrl(ctx.workspaceId, rel).then((u) => {
        if (!live) return;
        if (u) setSrc(u);
        else if (tries++ < 20) timer = setTimeout(load, 1500);
      });
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [ctx.workspaceId, rel]);
  return src ? <img className={className} src={src} alt={alt} draggable={false} /> : <div className={`${className} img-loading`} />;
}

function StatusPill({ id, kind, status }) {
  const ctx = useBoard();
  const list = STATUSES[kind];
  const cur = status || list[0];
  return (
    <button
      className={`status s-${cur} nodrag`}
      title="Click to change status"
      onClick={(e) => {
        e.stopPropagation();
        ctx.patchVice(id, { status: list[(list.indexOf(cur) + 1) % list.length] });
      }}
    >
      {STATUS_LABEL[cur]}
    </button>
  );
}

export function TextCard({ id, data, selected }) {
  const ctx = useBoard();
  const n = data.node;
  const kind = kindOf(n);
  const v = n.vice || {};
  const editing = ctx.editingId === id;
  const color = colorCss(n.color);
  const images = Array.isArray(v.images) ? v.images : [];
  return (
    <div
      className={`card k-${kind} ${editing ? 'editing' : ''} ${v.seen === false ? 'ai' : ''} ${v.status ? 'st-' + v.status : ''}`}
      style={color ? { '--card-color': color } : undefined}
      onDoubleClick={(e) => {
        e.stopPropagation();
        ctx.startEditing(id);
      }}
    >
      <Resizer id={id} selected={selected && !editing} />
      <Toolbar id={id} node={n} />
      <Handles />
      {(kind === 'bug' || kind === 'task') && (
        <div className="card-head">
          <span className="kind-tag">{kind === 'bug' ? 'Bug' : 'Task'}</span>
          <StatusPill id={id} kind={kind} status={v.status} />
          {kind === 'bug' && v.severity && v.severity !== 'normal' && <span className={`sev sev-${v.severity}`}>{v.severity}</span>}
          {kind === 'task' && v.assignee && <span className="assignee">@{v.assignee}</span>}
          {kind === 'task' && v.due && <span className="due">{v.due}</span>}
        </div>
      )}
      <AiMark id={id} node={n} />
      {editing ? <Editor id={id} initial={n.text || ''} /> : <Markdown id={id} text={n.text} />}
      {images.length > 0 && (
        <div className="thumbs">
          {images.map((rel) => (
            <button key={rel} className="thumb nodrag" title="Open" onClick={(e) => (e.stopPropagation(), ctx.openImage(rel))}>
              <AssetImg rel={rel} className="thumb-img" />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ImageCard({ id, data, selected }) {
  const ctx = useBoard();
  const n = data.node;
  const isImg = IMAGE_EXT.test(n.file || '');
  return (
    <div
      className={`card k-image ${(n.vice || {}).seen === false ? 'ai' : ''}`}
      onDoubleClick={(e) => (e.stopPropagation(), isImg ? ctx.openImage(n.file) : ctx.showAsset(n.file))}
      title={`${n.file} — double-click to open`}
    >
      <Resizer id={id} selected={selected} min={[80, 60]} />
      <Toolbar id={id} node={n} />
      <Handles />
      <AiMark id={id} node={n} />
      {isImg ? <AssetImg rel={n.file} className="image" alt={n.file} /> : <div className="file-card">{(n.file || '').split('/').pop()}</div>}
    </div>
  );
}

export function LinkCard({ id, data, selected }) {
  const ctx = useBoard();
  const n = data.node;
  let host = n.url;
  try {
    host = new URL(n.url).hostname.replace(/^www\./, '');
  } catch {
    /* keep raw */
  }
  return (
    <div className={`card k-link ${(n.vice || {}).seen === false ? 'ai' : ''}`}>
      <Resizer id={id} selected={selected} min={[160, 70]} />
      <Toolbar id={id} node={n} />
      <Handles />
      <AiMark id={id} node={n} />
      <div className="link-host">{host}</div>
      <button className="link-url nodrag" onClick={(e) => (e.stopPropagation(), ctx.openUrl(n.url))} title="Open in browser">
        {n.url}
      </button>
    </div>
  );
}

export function GroupCard({ id, data, selected }) {
  const ctx = useBoard();
  const n = data.node;
  const color = colorCss(n.color);
  const [renaming, setRenaming] = useState(false);
  const [label, setLabel] = useState(n.label || '');
  useEffect(() => setLabel(n.label || ''), [n.label]);
  const done = () => {
    setRenaming(false);
    if ((label || '') !== (n.label || '')) ctx.patch(id, { label: label.trim() || null });
  };
  return (
    <div className="group" style={color ? { '--card-color': color } : undefined}>
      <Resizer id={id} selected={selected} min={[200, 120]} />
      <Toolbar id={id} node={n} />
      {renaming ? (
        <input
          className="group-label-input nodrag"
          autoFocus
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onBlur={done}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter' || e.key === 'Escape') done();
          }}
        />
      ) : (
        <div className="group-label" onDoubleClick={(e) => (e.stopPropagation(), setRenaming(true))} title="Double-click to rename">
          {n.label || 'Group'}
          <span className="group-count">{data.count || ''}</span>
        </div>
      )}
    </div>
  );
}

export const nodeTypes = { text: TextCard, file: ImageCard, link: LinkCard, group: GroupCard };
