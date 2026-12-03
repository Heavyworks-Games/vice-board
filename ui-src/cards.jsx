import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BoardCtx, AssetImg, STATUSES, STATUS_LABEL, KIND_LABEL, colorCss } from './nodes.jsx';
import { renderMarkdown, toggleCheck } from './markdown.js';
import { api, toast } from './api.js';
import { buildLists, addCardOps, moveCardOps, addListOps, stackOps, applyOps, statusForList, kindForNewCard, listForStatus, cardHeight, kindOf } from './lists.mjs';

const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
const TRACKED = ['bug', 'task', 'decision', 'spec'];

/**
 * Trello-style lists: every top-level group of the page is a list, its cards stacked top to
 * bottom. Add a card at the bottom of a list, drag cards between lists (a task takes the status
 * of a "To do" / "Doing" / "Done" list), rename lists, add lists. Same file as the canvas.
 */
export function CardsView({ ws, topic, data, readOnly = false, touched = null, onReveal }) {
  // ops sent but not yet confirmed, shown right away (fast typing adds several cards in a row)
  const [pending, setPending] = useState([]);
  const nodes = useMemo(() => applyOps(data.nodes, pending.flatMap((p) => p.ops)), [data.nodes, pending]);
  const model = useMemo(() => buildLists(nodes), [nodes]);
  const allCards = useMemo(() => [...model.loose, ...model.lists.flatMap((l) => l.cards)], [model]);

  const [drag, setDrag] = useState(null); // card id
  const [over, setOver] = useState(null); // { listId, index }
  const [composer, setComposer] = useState(null); // list id with the "add a card" box open
  const [editing, setEditing] = useState(null); // card id
  const [renaming, setRenaming] = useState(null); // list id
  const [addingList, setAddingList] = useState(false);
  const [flash, setFlash] = useState(() => new Set());

  useEffect(() => {
    if (!touched || !touched.ids || !touched.ids.length) return undefined;
    setFlash((f) => new Set([...f, ...touched.ids]));
    const t = setTimeout(() => setFlash(new Set()), 1800);
    return () => clearTimeout(t);
  }, [touched]);

  const send = useCallback(
    (ops, label) => {
      if (!ops.length) return Promise.resolve(null);
      if (readOnly) {
        toast('This shared board is view-only for you.');
        return Promise.resolve(null);
      }
      const entry = { ops };
      setPending((p) => [...p, entry]);
      const done = () => setPending((p) => p.filter((x) => x !== entry));
      return api('apply', ws.id, topic, ops, { label }).then(
        (r) => (done(), r),
        () => (done(), null)
      );
    },
    [ws.id, topic, readOnly]
  );

  const listOf = (id) => model.lists.find((l) => l.cards.some((c) => c.id === id)) || null;

  // ------------------------------------------------------------------ actions

  const addCard = (list, text) => {
    const kind = kindForNewCard(list, allCards);
    const status = TRACKED.includes(kind) ? statusForList(list.group.label, kind) || STATUSES[kind][0] : null;
    const { ops } = addCardOps(list, { id: rid(), text, kind, status });
    send(ops, `Add ${kind}`);
  };

  const saveText = (card, text) => {
    setEditing(null);
    if (text === card.text) return;
    const ops = [{ op: 'updateNode', id: card.id, patch: { text } }];
    const list = listOf(card.id);
    const need = cardHeight(text, card.width, kindOf(card));
    if (need > card.height) {
      if (list) ops.push(...stackOps(list.group, list.cards, new Map([[card.id, { height: need }]])));
      else ops.push({ op: 'updateNode', id: card.id, patch: { height: need } });
    }
    send(ops, 'Edit text');
  };

  const archive = (card) => {
    const list = listOf(card.id);
    const ops = [{ op: 'updateNode', id: card.id, patch: { vice: { archived: true, archivedAt: Date.now() } } }];
    if (list) ops.push(...stackOps(list.group, list.cards.filter((c) => c.id !== card.id)));
    send(ops, 'Archive').then((r) => r && toast('Card archived. Find it under ⋯ › Archived cards.'));
  };

  /** Next status; on a board with matching lists the card moves to that list. */
  const cycleStatus = (card) => {
    const kind = kindOf(card);
    const list = STATUSES[kind];
    const cur = (card.vice && card.vice.status) || list[0];
    const next = list[(list.indexOf(cur) + 1) % list.length];
    const target = listForStatus(model.lists, kind, next);
    const home = listOf(card.id);
    if (target && target !== home) send(moveCardOps(model, card.id, target.group.id, Infinity), 'Move card');
    else send([{ op: 'updateNode', id: card.id, patch: { vice: { status: next } } }], 'Edit card');
  };

  const toggleBox = (card, line) => send([{ op: 'updateNode', id: card.id, patch: { text: toggleCheck(card.text, line) } }], 'Edit text');

  const renameList = (list, label) => {
    setRenaming(null);
    const v = String(label || '').trim();
    if (v && v !== list.group.label) send([{ op: 'updateNode', id: list.group.id, patch: { label: v } }], 'Rename list');
  };

  const addList = (label) => send(addListOps(model, nodes, { id: rid(), label }), 'Add list');

  // ------------------------------------------------------------------ drag and drop

  const bodies = useRef(new Map()); // list id -> cards container
  const dropIndex = (listId, y) => {
    const el = bodies.current.get(listId);
    if (!el) return 0;
    let i = 0;
    for (const c of el.querySelectorAll('[data-card]')) {
      if (c.getAttribute('data-card') === drag) continue;
      const r = c.getBoundingClientRect();
      if (y > r.top + r.height / 2) i++;
    }
    return i;
  };
  const onDragOver = (listId) => (e) => {
    if (!drag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const index = dropIndex(listId, e.clientY);
    if (!over || over.listId !== listId || over.index !== index) setOver({ listId, index });
  };
  const onDrop = (listId) => (e) => {
    if (!drag) return;
    e.preventDefault();
    const index = dropIndex(listId, e.clientY);
    const id = drag;
    setDrag(null);
    setOver(null);
    send(moveCardOps(model, id, listId, index), 'Move card');
  };
  const endDrag = () => {
    setDrag(null);
    setOver(null);
  };

  // ------------------------------------------------------------------ render

  const cardProps = (card, list) => ({
    key: card.id,
    card,
    list,
    ws,
    readOnly,
    editing: editing === card.id,
    dragging: drag === card.id,
    flash: flash.has(card.id),
    onEdit: () => {
      if (readOnly || card.type !== 'text') return;
      if (card.vice && card.vice.seen === false) api('markSeen', ws.id, topic, [card.id]).catch(() => {});
      setEditing(card.id);
    },
    onSave: (text) => saveText(card, text),
    onCancel: () => setEditing(null),
    onArchive: () => archive(card),
    onReveal: () => onReveal(card.id),
    onStatus: () => cycleStatus(card),
    onToggle: (line) => toggleBox(card, line),
    onDragStart: (e) => {
      e.dataTransfer.setData('text/x-vice-card', card.id);
      e.dataTransfer.effectAllowed = 'move';
      setDrag(card.id);
    },
    onDragEnd: endDrag,
  });

  const renderCards = (list) => {
    const out = [];
    let i = 0;
    const ph = over && over.listId === list.group.id ? over.index : -1;
    for (const c of list.cards) {
      if (c.id !== drag) {
        if (i === ph) out.push(<div key="ph" className="kb-placeholder" />);
        i++;
      }
      out.push(<Card {...cardProps(c, list)} />);
    }
    if (ph >= i) out.push(<div key="ph" className="kb-placeholder" />);
    return out;
  };

  return (
    <BoardCtx.Provider value={{ workspaceId: ws.id }}>
      <div className={`cards-view ${drag ? 'is-dragging' : ''}`}>
        {model.lists.length === 0 && model.loose.length === 0 && !addingList && (
          <div className="kb-empty">
            <p>No lists on this page yet.</p>
            {!readOnly && (
              <button
                className="btn primary"
                onClick={() =>
                  send(
                    ['To do', 'Doing', 'Done'].flatMap((label, i) => [{ op: 'addNode', node: { id: rid(), type: 'group', label, x: i * 360, y: 0, width: 320, height: 400 } }]),
                    'Add lists'
                  )
                }
              >
                Add To do · Doing · Done
              </button>
            )}
          </div>
        )}
        <div className="kb-lists">
          {model.loose.length > 0 && (
            <section className="kb-list loose">
              <header className="kb-list-head">
                <span className="kb-list-title static" title="Cards on the board that are not inside a group. Drag one into a list.">
                  Not in a list
                </span>
                <span className="kb-count">{model.loose.length}</span>
              </header>
              <div className="kb-cards">{model.loose.map((c) => <Card {...cardProps(c, null)} />)}</div>
            </section>
          )}
          {model.lists.map((list) => {
            const g = list.group;
            const color = colorCss(g.color);
            return (
              <section
                key={g.id}
                className={`kb-list ${over && over.listId === g.id ? 'drop' : ''}`}
                style={color ? { '--list-color': color } : undefined}
                onDragOver={onDragOver(g.id)}
                onDrop={onDrop(g.id)}
              >
                <header className="kb-list-head">
                  {renaming === g.id ? (
                    <input
                      className="kb-list-rename"
                      autoFocus
                      defaultValue={g.label || ''}
                      onFocus={(e) => e.target.select()}
                      onBlur={(e) => renameList(list, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.currentTarget.blur();
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                    />
                  ) : (
                    <button className="kb-list-title" disabled={readOnly} onClick={() => setRenaming(g.id)} title={readOnly ? undefined : 'Click to rename'}>
                      {g.label || 'Untitled list'}
                    </button>
                  )}
                  <span className="kb-count">{list.cards.length}</span>
                  <button className="kb-icon" title="Show this list on the board" onClick={() => onReveal(g.id)}>
                    ↗
                  </button>
                </header>
                <div className="kb-cards" ref={(el) => (el ? bodies.current.set(g.id, el) : bodies.current.delete(g.id))}>
                  {renderCards(list)}
                </div>
                {!readOnly &&
                  (composer === g.id ? (
                    <Composer
                      placeholder="Enter a title for this card…"
                      okLabel="Add card"
                      onAdd={(text) => addCard(list, text)}
                      onClose={() => setComposer((c) => (c === g.id ? null : c))}
                    />
                  ) : (
                    <button className="kb-add" onClick={() => setComposer(g.id)}>
                      <span className="plus">+</span> Add a card
                    </button>
                  ))}
              </section>
            );
          })}
          {!readOnly &&
            (addingList ? (
              <section className="kb-list adding">
                <Composer single placeholder="List name, e.g. Blocked" okLabel="Add list" onAdd={addList} onClose={() => setAddingList(false)} />
              </section>
            ) : (
              <button className="kb-add-list" onClick={() => setAddingList(true)}>
                <span className="plus">+</span> Add another list
              </button>
            ))}
        </div>
      </div>
    </BoardCtx.Provider>
  );
}

/** The "add a card" box: Enter adds and stays open for the next card, Esc closes. */
function Composer({ placeholder, okLabel, onAdd, onClose, single = false }) {
  const [text, setText] = useState('');
  const ref = useRef(null);
  const closing = useRef(false);
  useEffect(() => {
    ref.current && ref.current.focus();
  }, []);
  const submit = () => {
    const v = text.trim();
    if (!v) return;
    onAdd(v);
    setText('');
    ref.current && ref.current.focus();
  };
  const Field = single ? 'input' : 'textarea';
  return (
    <div className="kb-composer">
      <Field
        ref={ref}
        className="kb-composer-field"
        value={text}
        rows={single ? undefined : 2}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
          if (e.key === 'Escape') {
            closing.current = true;
            onClose();
          }
        }}
        onBlur={() => {
          if (closing.current) return;
          // clicking away keeps what was typed (Trello does too), then closes
          if (text.trim()) onAdd(text.trim());
          onClose();
        }}
      />
      <div className="kb-composer-row">
        <button className="btn primary sm" onMouseDown={(e) => e.preventDefault()} onClick={submit}>
          {okLabel}
        </button>
        <button
          className="kb-icon"
          title="Close (Esc)"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            closing.current = true;
            onClose();
          }}
        >
          ✕
        </button>
        {!single && <span className="kb-hint">Shift+Enter: new line</span>}
      </div>
    </div>
  );
}

function CardEditor({ initial, onSave, onCancel }) {
  const ref = useRef(null);
  const cancelled = useRef(false);
  const [v, setV] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [v]);
  return (
    <textarea
      ref={ref}
      className="kb-edit"
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => !cancelled.current && onSave(v)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          cancelled.current = true;
          onCancel();
        }
      }}
    />
  );
}

function Card({ card, list, readOnly, editing, dragging, flash, onEdit, onSave, onCancel, onArchive, onReveal, onStatus, onToggle, onDragStart, onDragEnd }) {
  const kind = kindOf(card);
  const v = card.vice || {};
  const color = colorCss(card.color);
  const status = TRACKED.includes(kind) ? v.status || STATUSES[kind][0] : null;
  // a status that only repeats the list's name ("Done" in Done) is noise: show it when it differs
  const showStatus = status && (!list || statusForList(list.group.label, kind) !== status);
  const images = Array.isArray(v.images) ? v.images : [];
  const html = useMemo(() => (card.type === 'text' ? renderMarkdown(card.text) : ''), [card.type, card.text]);
  return (
    <article
      data-card={card.id}
      className={`kb-card k-${kind} ${status ? 'st-' + status : ''} ${v.seen === false ? 'ai' : ''} ${dragging ? 'dragging' : ''} ${flash ? 'flash' : ''} ${editing ? 'editing' : ''}`}
      style={color ? { '--card-color': color } : undefined}
      draggable={!readOnly && !editing}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={(e) => {
        const a = e.target.closest('a[data-ext]');
        if (a) {
          e.preventDefault();
          api('openUrl', a.getAttribute('href')).catch(() => {});
          return;
        }
        const li = e.target.closest('li[data-line]');
        if (li && !readOnly && e.target.closest('.box')) {
          onToggle(Number(li.getAttribute('data-line')));
          return;
        }
        if (card.type === 'link') api('openUrl', card.url).catch(() => {});
        else if (card.type === 'text') onEdit();
        else onReveal();
      }}
    >
      {(showStatus || (kind !== 'task' && TRACKED.includes(kind)) || v.assignee || v.due || (kind === 'bug' && v.severity && v.severity !== 'normal')) && (
        <div className="kb-card-head">
          {kind !== 'task' && TRACKED.includes(kind) && <span className="kind-tag">{KIND_LABEL[kind]}</span>}
          {showStatus && (
            <button
              className={`status s-${status}`}
              disabled={readOnly}
              title="Click to change status"
              onClick={(e) => {
                e.stopPropagation();
                onStatus();
              }}
            >
              {STATUS_LABEL[status]}
            </button>
          )}
          {kind === 'bug' && v.severity && v.severity !== 'normal' && <span className={`sev sev-${v.severity}`}>{v.severity}</span>}
          {v.assignee && <span className="assignee">@{v.assignee}</span>}
          {v.due && <span className="due">{v.due}</span>}
        </div>
      )}
      {editing ? (
        <CardEditor initial={card.text || ''} onSave={onSave} onCancel={onCancel} />
      ) : card.type === 'text' ? (
        card.text && card.text.trim() ? (
          <div className="kb-md md" dangerouslySetInnerHTML={{ __html: html }} />
        ) : (
          <div className="kb-md muted">Empty card</div>
        )
      ) : card.type === 'file' && kind === 'image' ? (
        <AssetImg rel={card.file} className="kb-img" />
      ) : card.type === 'link' ? (
        <div className="kb-link">{card.url}</div>
      ) : (
        <div className="kb-link">{String(card.file || '').split('/').pop()}</div>
      )}
      {images.length > 0 && !editing && (
        <div className="kb-thumbs">
          {images.slice(0, 3).map((rel) => (
            <AssetImg key={rel} rel={rel} className="kb-thumb" />
          ))}
          {images.length > 3 && <span className="kb-more">+{images.length - 3}</span>}
        </div>
      )}
      {v.seen === false && <span className="kb-ai" title="Changed by an AI agent; open it to mark it seen" />}
      {!editing && (
        <div className="kb-actions" onClick={(e) => e.stopPropagation()}>
          <button className="kb-icon" title="Show on the board" onClick={onReveal}>
            ↗
          </button>
          {!readOnly && (
            <button className="kb-icon" title="Archive" onClick={onArchive}>
              ⌫
            </button>
          )}
        </div>
      )}
    </article>
  );
}
