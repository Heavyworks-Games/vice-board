import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { api, on, inVice, setToast, toast } from './api.js';
import { Board } from './board.jsx';
import { ListView } from './list.jsx';
import { ShareModal, SharingModal, JoinModal, People, statusLabel } from './share.jsx';

const ICON = {
  note: 'M5 3h10l4 4v14H5z M15 3v4h4',
  bug: 'M8 9a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0z M12 9v10 M4 13h4 M16 13h4 M5 8l3 2 M19 8l-3 2 M5 18l3-2 M19 18l-3-2',
  task: 'M4 5h16v14H4z M8 12l3 3 5-6',
  group: 'M3 6h7l2 2h9v11H3z',
  image: 'M4 5h16v14H4z M8 11a2 2 0 1 0 0-.1 M20 16l-5-5-9 8',
  link: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1 M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1',
  undo: 'M9 14L4 9l5-5 M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'M15 14l5-5-5-5 M20 9H10a6 6 0 0 0 0 12h3',
  plus: 'M12 5v14 M5 12h14',
  folder: 'M3 6h7l2 2h9v11H3z',
  canvas: 'M4 4h7v7H4z M13 4h7v4h-7z M13 10h7v10h-7z M4 13h7v7H4z',
  list: 'M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13',
  edit: 'M4 20h4L19 9l-4-4L4 16z',
  share: 'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M8.6 13.5l6.8 4 M15.4 6.5l-6.8 4',
  x: 'M6 6l12 12 M18 6L6 18',
};
const Icon = ({ name, size = 15 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={ICON[name]} />
  </svg>
);

// ------------------------------------------------------------------ small modal

function Modal({ title, children, onClose }) {
  useEffect(() => {
    const k = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function AskModal({ title, value, placeholder, okLabel = 'Save', onDone }) {
  const [v, setV] = useState(value || '');
  return (
    <Modal title={title} onClose={() => onDone(null)}>
      <input className="field" autoFocus value={v} placeholder={placeholder} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onDone(v)} />
      <div className="buttons">
        <button className="btn" onClick={() => onDone(null)}>
          Cancel
        </button>
        <button className="btn primary" onClick={() => onDone(v)}>
          {okLabel}
        </button>
      </div>
    </Modal>
  );
}

function NewTopicModal({ workspace, templates, onDone }) {
  const [name, setName] = useState('');
  const [tpl, setTpl] = useState('gdd');
  const create = async () => {
    if (!name.trim()) return;
    try {
      const created = await api('createTopic', workspace.id, name.trim(), tpl);
      onDone(created);
    } catch {
      /* toast shown */
    }
  };
  return (
    <Modal title={`New board in ${workspace.name}`} onClose={() => onDone(null)}>
      <input className="field" autoFocus value={name} placeholder="Name, e.g. GDD, Bugs, Playtest 12 Dec" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
      <div className="tpl-grid">
        {templates.map((t) => (
          <button
            key={t.id}
            className={`tpl ${tpl === t.id ? 'on' : ''}`}
            onClick={() => {
              setTpl(t.id);
              if (!name.trim() && t.id !== 'blank') setName(t.id === 'gdd' ? 'GDD' : t.id === 'bugs' ? 'Bugs' : t.id === 'tasks' ? 'Tasks' : '');
            }}
          >
            <span className="tpl-title">{t.title}</span>
            <span className="tpl-desc">{t.description}</span>
          </button>
        ))}
      </div>
      <div className="buttons">
        <button className="btn" onClick={() => onDone(null)}>
          Cancel
        </button>
        <button className="btn primary" disabled={!name.trim()} onClick={create}>
          Create board
        </button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ app

function App() {
  const [st, setSt] = useState(null);
  const [sel, setSel] = useState(null); // { workspaceId, topic }
  const [data, setData] = useState(null);
  const [view, setView] = useState('canvas');
  const [modal, setModal] = useState(null);
  const [toastMsg, setToastMsg] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menuOpen]);
  const selRef = useRef(sel);
  selRef.current = sel;

  useEffect(() => {
    let t;
    setToast((text, bad) => {
      setToastMsg({ text, bad });
      clearTimeout(t);
      t = setTimeout(() => setToastMsg(null), bad ? 6000 : 3000);
    });
  }, []);

  const refresh = useCallback(() => api('state').then(setSt).catch(() => {}), []);

  const openTopic = useCallback(async (workspaceId, topic) => {
    try {
      const d = await api('openTopic', workspaceId, topic);
      setSel({ workspaceId, topic: d.topic });
      setData(d);
      setRenaming(false);
    } catch {
      /* toast */
    }
  }, []);

  // boot: state, then the last topic (or the first one)
  useEffect(() => {
    if (!inVice) return;
    api('state').then((s) => {
      setSt(s);
      const last = s.last && s.workspaces.find((w) => w.id === s.last.workspaceId && w.topics.some((t) => t.name === s.last.topic));
      if (last) openTopic(s.last.workspaceId, s.last.topic);
      else {
        const w = s.workspaces.find((x) => x.topics.length);
        if (w) openTopic(w.id, w.topics[0].name);
      }
    });
  }, [openTopic]);

  // live updates
  useEffect(() => {
    let timer;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 400);
    };
    const offs = [
      on('topic', (p) => {
        const s = selRef.current;
        if (s && p.workspaceId === s.workspaceId && p.topic === s.topic) setData(p);
        later();
      }),
      on('topics', later),
      on('sync-status', (p) => {
        const s = selRef.current;
        if (s && p.workspaceId === s.workspaceId) {
          setData((d) => (d && d.shared ? { ...d, shared: { ...d.shared, status: p.status, role: p.role, people: p.people || [] } } : d));
        }
        later();
      }),
      on('features', later),
      on('focus-topic', (p) => openTopic(p.workspaceId, p.topic)),
    ];
    return () => offs.forEach((f) => f && f());
  }, [refresh, openTopic]);

  const ws = st && sel ? st.workspaces.find((w) => w.id === sel.workspaceId) : null;
  const unseen = data ? data.nodes.filter((n) => n.vice && n.vice.seen === false).length : 0;
  const readOnly = !!(data && data.shared && !['owner', 'editor'].includes(data.shared.role));
  const ask = useCallback((opts) => new Promise((resolve) => setModal({ kind: 'ask', ...opts, resolve })), []);

  const groupOf = useCallback(
    (n) => {
      if (!data) return null;
      let best = null;
      for (const g of data.nodes) {
        if (g.type !== 'group' || g.id === n.id) continue;
        if (n.x >= g.x && n.y >= g.y && n.x + n.width <= g.x + g.width && n.y + n.height <= g.y + g.height && (!best || g.width * g.height < best.width * best.height)) best = g;
      }
      return best;
    },
    [data]
  );

  if (!inVice) return <div className="empty-page">This page runs inside Vice.</div>;
  if (!st) return <div className="empty-page">Loading…</div>;

  const addWorkspace = async () => {
    const r = await api('addWorkspace').catch(() => null);
    if (r && r.workspace) {
      await refresh();
      if (!r.workspace.topics.length) setModal({ kind: 'new', workspace: r.workspace });
    }
  };

  const add = (kind, extra) => {
    if (view !== 'canvas') setView('canvas');
    setTimeout(() => window.__board && window.__board.addCard(kind, null, extra), view !== 'canvas' ? 60 : 0);
  };

  return (
    <div className="app">
      <aside className="side">
        <div className="side-head">
          <span className="brand">
            <span className="brand-mark" />
            Board
          </span>
          <span className="side-head-actions">
            <button className="join-btn" title="Join a project with an invite code" onClick={() => setModal({ kind: 'join' })}>
              Join
            </button>
            <button className="icon-btn" title="Add a project or a folder with .canvas files" onClick={addWorkspace}>
              <Icon name="plus" />
            </button>
          </span>
        </div>
        <div className="side-scroll">
          {st.workspaces.map((w) => (
            <section key={w.id} className="ws">
              <div className="ws-head" title={w.dir}>
                <span className="ws-name">{w.name}</span>
                {w.shared && (
                  <button className={`ws-live s-${w.shared.status}`} title={`Shared · ${statusLabel(w.shared.status)} — people, invites, roles`} onClick={() => setModal({ kind: 'sharing', workspace: w })}>
                    <span className="dot" />
                    {w.shared.people && w.shared.people.length ? w.shared.people.length + 1 : ''}
                  </button>
                )}
                <span className="ws-actions">
                  <button className="icon-btn sm" title="New board" onClick={() => setModal({ kind: 'new', workspace: w })}>
                    <Icon name="plus" size={13} />
                  </button>
                  {!w.shared && (
                    <button className="icon-btn sm" title="Share this project with your team" onClick={() => setModal({ kind: 'share', workspace: w })}>
                      <Icon name="share" size={13} />
                    </button>
                  )}
                  <button className="icon-btn sm" title="Open folder" onClick={() => api('openFolder', w.id).catch(() => {})}>
                    <Icon name="folder" size={13} />
                  </button>
                  {!w.personal && (
                    <button
                      className="icon-btn sm"
                      title="Remove from the list (files stay on disk)"
                      onClick={async () => {
                        await api('removeWorkspace', w.id).catch(() => {});
                        if (sel && sel.workspaceId === w.id) {
                          setSel(null);
                          setData(null);
                        }
                        refresh();
                      }}
                    >
                      <Icon name="x" size={13} />
                    </button>
                  )}
                </span>
              </div>
              {w.topics.length === 0 && (
                <button className="topic ghost" onClick={() => setModal({ kind: 'new', workspace: w })}>
                  + New board
                </button>
              )}
              {w.topics.map((t) => {
                const active = sel && sel.workspaceId === w.id && sel.topic === t.name;
                return (
                  <button key={t.name} className={`topic ${active ? 'active' : ''}`} onClick={() => openTopic(w.id, t.name)} title={t.error ? `Unreadable: ${t.error}` : t.file}>
                    <span className="topic-name">{t.name}</span>
                    <span className="topic-badges">
                      {t.unseen > 0 && <span className="b-ai" title={`${t.unseen} AI edit(s) you haven't looked at`} />}
                      {t.openBugs > 0 && (
                        <span className="b-bug" title="Open bugs">
                          {t.openBugs}
                        </span>
                      )}
                      {t.openTasks > 0 && (
                        <span className="b-task" title="Open tasks">
                          {t.openTasks}
                        </span>
                      )}
                      {t.error && <span className="b-err">!</span>}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>
        {!st.features.agentTools && <div className="side-foot">Install Agent Tools to let your AI agents read and edit boards.</div>}
      </aside>

      <main className="main">
        {!sel || !data || !ws ? (
          <div className="welcome">
            <h1>Boards for your game</h1>
            <p>Design documents, bug lists and tasks as cards on a canvas. Paste screenshots while you play-test; your AI agents can read and update the same boards.</p>
            <div className="welcome-actions">
              <button className="btn primary" onClick={addWorkspace}>
                Add a game project
              </button>
              <button className="btn" onClick={() => setModal({ kind: 'new', workspace: st.workspaces[0] })}>
                New personal board
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="bar">
              <div className="bar-title">
                <span className="crumb">{ws.name}</span>
                <span className="crumb-sep">/</span>
                {renaming ? (
                  <input
                    className="rename"
                    autoFocus
                    defaultValue={sel.topic}
                    onBlur={async (e) => {
                      const v = e.target.value.trim();
                      setRenaming(false);
                      if (v && v !== sel.topic) {
                        const n = await api('renameTopic', ws.id, sel.topic, v).catch(() => null);
                        if (n) {
                          await refresh();
                          openTopic(ws.id, n);
                        }
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                      if (e.key === 'Escape') setRenaming(false);
                    }}
                  />
                ) : (
                  <h1 onDoubleClick={() => setRenaming(true)} title="Double-click to rename">
                    {sel.topic}
                  </h1>
                )}
                {data.shared && (
                  <button className={`share-chip s-${data.shared.status}`} title="Project sharing: people, invites, roles" onClick={() => setModal({ kind: 'sharing', workspace: ws })}>
                    <span className="dot" />
                    {data.shared.status === 'online' ? 'Live' : statusLabel(data.shared.status).split(' — ')[0]}
                    {readOnly && <span className="ro">· view only</span>}
                    <People people={data.shared.people} />
                  </button>
                )}
                {unseen > 0 && (
                  <button className="ai-chip big" title="Cards an AI agent changed that you haven't looked at" onClick={() => api('markSeen', ws.id, sel.topic, null).catch(() => {})}>
                    {unseen} AI edit{unseen === 1 ? '' : 's'} · mark seen
                  </button>
                )}
              </div>
              <div className="bar-tools">
                <div className="seg">
                  <button className={view === 'canvas' ? 'on' : ''} onClick={() => setView('canvas')} title="Canvas">
                    <Icon name="canvas" /> Board
                  </button>
                  <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')} title="Bugs and tasks as a list">
                    <Icon name="list" /> List
                  </button>
                </div>
                <span className="sep" />
                <fieldset className="tools-set" disabled={readOnly}>
                <button className="tool" onClick={() => add('note')} title="Note (N)">
                  <Icon name="note" /> Note
                </button>
                <button className="tool t-bug" onClick={() => add('bug')} title="Bug (B)">
                  <Icon name="bug" /> Bug
                </button>
                <button className="tool t-task" onClick={() => add('task')} title="Task (T)">
                  <Icon name="task" /> Task
                </button>
                <button className="tool" onClick={() => add('group')} title="Group / column">
                  <Icon name="group" />
                </button>
                <label className="tool" title="Image (or paste with Ctrl+V)">
                  <Icon name="image" />
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={(e) => {
                      const files = Array.from(e.target.files || []);
                      e.target.value = '';
                      if (view !== 'canvas') setView('canvas');
                      setTimeout(() => window.__board && window.__board.addImages(files), 60);
                    }}
                  />
                </label>
                <button
                  className="tool"
                  title="Link"
                  onClick={async () => {
                    const url = await ask({ title: 'Add a link', placeholder: 'https://…', okLabel: 'Add' });
                    if (url && /^https?:\/\//i.test(url.trim())) add('link', { url: url.trim() });
                  }}
                >
                  <Icon name="link" />
                </button>
                </fieldset>
                <span className="sep" />
                <button className="tool" disabled={!data.canUndo || readOnly} onClick={() => api('undo', ws.id, sel.topic).catch(() => {})} title="Undo (Ctrl+Z)">
                  <Icon name="undo" />
                </button>
                <button className="tool" disabled={!data.canRedo || readOnly} onClick={() => api('redo', ws.id, sel.topic).catch(() => {})} title="Redo (Ctrl+Y)">
                  <Icon name="redo" />
                </button>
                <div className="more-wrap" onMouseDown={(e) => e.stopPropagation()}>
                  <button className={`tool ${menuOpen ? 'on' : ''}`} title="More" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
                    <Icon name="more" />
                  </button>
                  {menuOpen && (
                    <div className="menu" role="menu">
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          setModal({ kind: data.shared ? 'sharing' : 'share', workspace: ws });
                        }}
                      >
                        {data.shared ? 'Project sharing…' : 'Share project…'}
                      </button>
                      <div className="menu-sep" />
                      <button
                        role="menuitem"
                        onClick={async () => {
                          setMenuOpen(false);
                          const md = await api('markdown', ws.id, sel.topic).catch(() => null);
                          if (md == null) return;
                          try {
                            await navigator.clipboard.writeText(md);
                            toast('Board copied as Markdown.');
                          } catch {
                            toast('Could not write to the clipboard.', true);
                          }
                        }}
                      >
                        Copy as Markdown
                      </button>
                      <button
                        role="menuitem"
                        onClick={async () => {
                          setMenuOpen(false);
                          const n = await api('undoAgents', ws.id, sel.topic).catch(() => null);
                          if (n != null) toast(n ? `Undid ${n} AI change${n === 1 ? '' : 's'}.` : 'No AI changes to undo.');
                        }}
                      >
                        Undo all AI changes
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          api('openFolder', ws.id).catch(() => {});
                        }}
                      >
                        Open folder
                      </button>
                      <div className="menu-sep" />
                      <button
                        role="menuitem"
                        className="danger"
                        onClick={async () => {
                          setMenuOpen(false);
                          const ok = await ask({ title: `Move "${sel.topic}" to the trash?`, value: '', placeholder: 'Type the board name to confirm', okLabel: 'Move to trash' });
                          if (ok == null || ok.trim() !== sel.topic) return;
                          await api('trashTopic', ws.id, sel.topic).catch(() => {});
                          setSel(null);
                          setData(null);
                          refresh();
                        }}
                      >
                        Move board to trash…
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>
            {data.loadError && <div className="warn-bar">This file was changed outside Board and can't be read right now ({data.loadError}). Showing the last good version.</div>}
            {view === 'canvas' ? (
              <ReactFlowProvider key={`${ws.id}/${sel.topic}`}>
                <Board ws={ws} topic={sel.topic} data={data} ask={ask} focusId={focusId} onFocused={() => setFocusId(null)} readOnly={readOnly} />
              </ReactFlowProvider>
            ) : (
              <ListView
                nodes={data.nodes}
                groupOf={groupOf}
                onPatchVice={(id, vice) => api('apply', ws.id, sel.topic, [{ op: 'updateNode', id, patch: { vice } }], { label: 'Edit card' }).catch(() => {})}
                onReveal={(id) => {
                  setView('canvas');
                  setFocusId(id);
                }}
              />
            )}
          </>
        )}
      </main>

      {modal && modal.kind === 'new' && (
        <NewTopicModal
          workspace={modal.workspace}
          templates={st.templates}
          onDone={async (name) => {
            const w = modal.workspace;
            setModal(null);
            if (name) {
              await refresh();
              openTopic(w.id, name);
            }
          }}
        />
      )}
      {modal && modal.kind === 'share' && modal.workspace && (
        <ShareModal
          ws={modal.workspace}
          onClose={() => setModal(null)}
          onShared={async () => {
            await refresh();
            if (sel && sel.workspaceId === modal.workspace.id) openTopic(sel.workspaceId, sel.topic);
          }}
        />
      )}
      {modal && modal.kind === 'sharing' && modal.workspace && (
        <SharingModal
          ws={modal.workspace}
          onClose={() => setModal(null)}
          onLeft={async () => {
            await refresh();
            if (sel && sel.workspaceId === modal.workspace.id) openTopic(sel.workspaceId, sel.topic);
          }}
        />
      )}
      {modal && modal.kind === 'join' && (
        <JoinModal
          onClose={() => setModal(null)}
          onJoined={async (r) => {
            // the boards arrive a moment after joining; open the first one when it is there
            for (let i = 0; i < 40; i++) {
              const s = await api('state').catch(() => null);
              if (s) setSt(s);
              const w = s && s.workspaces.find((x) => x.id === r.workspaceId);
              if (w && w.topics.length) {
                openTopic(w.id, w.topics[0].name);
                return;
              }
              await new Promise((res) => setTimeout(res, 250));
            }
          }}
        />
      )}
      {modal && modal.kind === 'ask' && (
        <AskModal
          title={modal.title}
          value={modal.value}
          placeholder={modal.placeholder}
          okLabel={modal.okLabel}
          onDone={(v) => {
            const r = modal.resolve;
            setModal(null);
            r(v);
          }}
        />
      )}
      {toastMsg && <div className={`toast ${toastMsg.bad ? 'bad' : ''}`}>{toastMsg.text}</div>}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);
