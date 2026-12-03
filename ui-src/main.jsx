import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './styles.css';
import { api, on, inVice, setToast, toast } from './api.js';
import { Board } from './board.jsx';
import { ListView } from './list.jsx';
import { ShareModal, SharingModal, JoinModal, People, statusLabel } from './share.jsx';
import { Hub } from './hub.jsx';
import { CardsView } from './cards.jsx';

// Last page opened per project (per viewer convenience; never required)
const LAST_PAGES_KEY = 'vice-board:last-pages';
function readLastPages() {
  try {
    return JSON.parse(localStorage.getItem(LAST_PAGES_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
function writeLastPage(wsId, topic) {
  try {
    localStorage.setItem(LAST_PAGES_KEY, JSON.stringify({ ...readLastPages(), [wsId]: topic }));
  } catch {
    /* storage unavailable */
  }
}

// View picked per page (Board / Cards / List); a page's own default (task boards: Cards) otherwise
const PAGE_VIEWS_KEY = 'vice-board:page-views';
const VIEWS = ['canvas', 'cards', 'list'];
function pageView(wsId, topic) {
  try {
    const v = (JSON.parse(localStorage.getItem(PAGE_VIEWS_KEY) || '{}') || {})[`${wsId}/${topic}`];
    return VIEWS.includes(v) ? v : null;
  } catch {
    return null;
  }
}
function writePageView(wsId, topic, view) {
  try {
    const all = JSON.parse(localStorage.getItem(PAGE_VIEWS_KEY) || '{}') || {};
    all[`${wsId}/${topic}`] = view;
    localStorage.setItem(PAGE_VIEWS_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable */
  }
}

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
  cards: 'M4 4h4.5v16H4z M10.75 4h4.5v10h-4.5z M17.5 4H20v13h-2.5z',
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
  // the project sidebar: width (drag its right edge) and hidden / shown (button, Ctrl+\)
  const [sideW, setSideW] = useState(() => {
    try {
      return Math.min(440, Math.max(180, Number(localStorage.getItem('vice-board:side-w')) || 236));
    } catch {
      return 236;
    }
  });
  const [sideHidden, setSideHidden] = useState(() => {
    try {
      return localStorage.getItem('vice-board:side-hidden') === '1';
    } catch {
      return false;
    }
  });
  const toggleSide = useCallback(() => {
    setSideHidden((v) => {
      try {
        localStorage.setItem('vice-board:side-hidden', v ? '0' : '1');
      } catch {
        /* ignore */
      }
      return !v;
    });
  }, []);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        e.preventDefault();
        toggleSide();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleSide]);
  const startSideDrag = (e) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = sideW;
    let w = w0;
    const move = (ev) => {
      w = Math.min(440, Math.max(180, w0 + ev.clientX - x0));
      setSideW(w);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      try {
        localStorage.setItem('vice-board:side-w', String(Math.round(w)));
      } catch {
        /* ignore */
      }
    };
    document.body.classList.add('resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const [touched, setTouched] = useState(null); // { ids } an agent just changed (flash on the board)
  const [toastMsg, setToastMsg] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const [renaming, setRenaming] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [projectId, setProjectId] = useState(null); // null = Hub
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pageMenu, setPageMenu] = useState(null); // { name, x, y }
  const [renamingPage, setRenamingPage] = useState(null);
  useEffect(() => {
    if (!menuOpen && !switcherOpen && !pageMenu) return;
    const close = () => {
      setMenuOpen(false);
      setSwitcherOpen(false);
      setPageMenu(null);
    };
    const esc = (e) => e.key === 'Escape' && close();
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [menuOpen, switcherOpen, pageMenu]);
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
      setProjectId(workspaceId);
      setSel({ workspaceId, topic: d.topic });
      setData(d);
      setView(pageView(workspaceId, d.topic) || (VIEWS.includes(d.view) ? d.view : 'canvas'));
      setRenaming(false);
      writeLastPage(workspaceId, d.topic);
    } catch {
      /* toast */
    }
  }, []);

  /** Open a project at the page last used there (or its first page). */
  const openProject = useCallback(
    (w) => {
      const last = readLastPages()[w.id];
      const page = (last && w.topics.find((t) => t.name === last)) || w.topics[0];
      if (page) openTopic(w.id, page.name);
      else {
        setProjectId(w.id);
        setSel(null);
        setData(null);
      }
    },
    [openTopic]
  );

  const goHub = useCallback(() => {
    setProjectId(null);
    setSel(null);
    setData(null);
    api('state').then(setSt).catch(() => {});
  }, []);

  // boot: state, then the last topic (or the first one)
  useEffect(() => {
    if (!inVice) return;
    api('state').then((s) => {
      setSt(s);
      const last = s.last && s.workspaces.find((w) => w.id === s.last.workspaceId && w.topics.some((t) => t.name === s.last.topic));
      if (last) openTopic(s.last.workspaceId, s.last.topic);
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
      on('working', (p) => {
        const s = selRef.current;
        if (s && p.workspaceId === s.workspaceId && p.topic === s.topic) setData((d) => (d ? { ...d, working: p.items } : d));
      }),
      on('agent-touch', (p) => {
        const s = selRef.current;
        if (s && p.workspaceId === s.workspaceId && p.topic === s.topic) setTouched({ ids: p.ids, at: Date.now() });
      }),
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

  const project = projectId ? st.workspaces.find((w) => w.id === projectId) || null : null;

  const newProject = async () => {
    const name = await ask({ title: 'New project', placeholder: 'Name, e.g. Food Cart Simulator', okLabel: 'Create' });
    if (!name || !name.trim()) return;
    const r = await api('createProject', name.trim()).catch(() => null);
    if (!r) return;
    await refresh();
    // a new project starts on its task board (To do / Doing / Done lists)
    if (r.topic) return openTopic(r.workspace.id, r.topic);
    setProjectId(r.workspace.id);
    setSel(null);
    setData(null);
    setModal({ kind: 'new', workspace: r.workspace });
  };

  const renamePage = async (from, to) => {
    setRenamingPage(null);
    const v = String(to || '').trim();
    if (!v || v === from) return;
    const n = await api('renameTopic', project.id, from, v).catch(() => null);
    if (!n) return;
    await refresh();
    if (sel && sel.workspaceId === project.id && sel.topic === from) openTopic(project.id, n);
  };

  const trashPage = async (name) => {
    const ok = await ask({ title: `Move "${name}" to the trash?`, value: '', placeholder: 'Type the page name to confirm', okLabel: 'Move to trash' });
    if (ok == null || ok.trim() !== name) return;
    await api('trashTopic', project.id, name).catch(() => {});
    const s2 = await api('state').catch(() => null);
    if (s2) setSt(s2);
    if (sel && sel.workspaceId === project.id && sel.topic === name) {
      const w2 = s2 && s2.workspaces.find((w) => w.id === project.id);
      if (w2 && w2.topics.length) openTopic(project.id, w2.topics[0].name);
      else {
        setSel(null);
        setData(null);
      }
    }
  };

  if (!project) {
    return (
      <div className="app hub-app">
        <Hub
          st={st}
          onOpen={openProject}
          onNewProject={newProject}
          onAddFolder={async () => {
            const r = await api('addWorkspace').catch(() => null);
            if (r && r.workspace) {
              await refresh();
              openProject(r.workspace);
              if (!r.workspace.topics.length) setModal({ kind: 'new', workspace: r.workspace });
            }
          }}
          onJoin={() => setModal({ kind: 'join' })}
          onShare={(w) => setModal({ kind: 'share', workspace: w })}
        />
        {renderModals()}
        {toastMsg && <div className={`toast ${toastMsg.bad ? 'bad' : ''}`}>{toastMsg.text}</div>}
      </div>
    );
  }

  function renderModals() {
    return (
      <>
        {modal && modal.kind === 'archived' && (
          <ArchivedModal ws={modal.workspace} topic={modal.topic} readOnly={readOnly} onClose={() => setModal(null)} />
        )}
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
              // the pages arrive a moment after joining; open the project when they are there
              for (let i = 0; i < 40; i++) {
                const s2 = await api('state').catch(() => null);
                if (s2) setSt(s2);
                const w = s2 && s2.workspaces.find((x) => x.id === r.workspaceId);
                if (w && (w.topics.length || i === 39)) {
                  openProject(w);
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
      </>
    );
  }

  return (
    <div className="app">
      {!sideHidden && (
      <aside className="side" style={{ width: sideW }}>
        <div className="side-resizer" onPointerDown={startSideDrag} onDoubleClick={() => (setSideW(236), localStorage.setItem('vice-board:side-w', '236'))} title="Drag to resize · double-click to reset" />
        <div className="proj-head">
          <button className="hub-back" onClick={goHub} title="All projects">
            ← Hub
          </button>
          <div className="proj-switch-wrap" onMouseDown={(e) => e.stopPropagation()}>
            <button className={`proj-switch ${switcherOpen ? 'on' : ''}`} onClick={() => setSwitcherOpen((v) => !v)} title="Switch project">
              <span className="proj-name">{project.name}</span>
              <span className="chev">▾</span>
            </button>
            {switcherOpen && (
              <div className="menu proj-menu" role="menu">
                {st.workspaces.map((w) => (
                  <button
                    key={w.id}
                    role="menuitem"
                    className={w.id === project.id ? 'on' : ''}
                    onClick={() => {
                      setSwitcherOpen(false);
                      openProject(w);
                    }}
                  >
                    <span className="pm-name">{w.name}</span>
                    {w.shared && <span className={`pm-dot s-${w.shared.status}`} />}
                    <span className="hint">{w.topics.length}</span>
                  </button>
                ))}
                <div className="menu-sep" />
                <button
                  role="menuitem"
                  onClick={() => {
                    setSwitcherOpen(false);
                    goHub();
                  }}
                >
                  All projects…
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="proj-share">
          {project.shared ? (
            <button className={`share-chip s-${project.shared.status}`} title="Project sharing: people, invites, roles" onClick={() => setModal({ kind: 'sharing', workspace: project })}>
              <span className="dot" />
              {project.shared.status === 'online' ? 'Live' : statusLabel(project.shared.status).split(' — ')[0]}
              <People people={project.shared.people} />
            </button>
          ) : (
            !project.joined && (
              <button className="share-btn" onClick={() => setModal({ kind: 'share', workspace: project })}>
                <Icon name="share" size={13} /> Share project
              </button>
            )
          )}
        </div>
        <div className="pages-head">
          <span>Pages</span>
          <button className="icon-btn sm" title="New page" onClick={() => setModal({ kind: 'new', workspace: project })}>
            <Icon name="plus" size={13} />
          </button>
          <button className="icon-btn sm side-collapse" onClick={toggleSide} title="Hide the sidebar (Ctrl+\)" aria-label="Hide the sidebar">
            «
          </button>
        </div>
        <div className="side-scroll">
          {project.topics.length === 0 && (
            <button className="topic ghost" onClick={() => setModal({ kind: 'new', workspace: project })}>
              + New page
            </button>
          )}
          {project.topics.map((t) => {
            const active = sel && sel.workspaceId === project.id && sel.topic === t.name;
            if (renamingPage === t.name) {
              return (
                <input
                  key={t.name}
                  className="page-rename"
                  autoFocus
                  defaultValue={t.name}
                  onFocus={(e) => e.target.select()}
                  onBlur={(e) => e.target.dataset.done !== '1' && renamePage(t.name, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.currentTarget.dataset.done = '1';
                      renamePage(t.name, e.currentTarget.value);
                    }
                    if (e.key === 'Escape') {
                      e.currentTarget.dataset.done = '1';
                      setRenamingPage(null);
                    }
                  }}
                />
              );
            }
            return (
              <div
                key={t.name}
                className={`topic page ${active ? 'active' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => openTopic(project.id, t.name)}
                onDoubleClick={() => setRenamingPage(t.name)}
                onKeyDown={(e) => e.key === 'Enter' && openTopic(project.id, t.name)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setPageMenu({ name: t.name, x: e.clientX, y: e.clientY });
                }}
                title={t.error ? `Unreadable: ${t.error}` : 'Double-click to rename · right-click for more'}
              >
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
                <button
                  className="page-more"
                  title="Rename, duplicate, trash"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setPageMenu({ name: t.name, x: r.left, y: r.bottom + 4 });
                  }}
                >
                  ⋯
                </button>
              </div>
            );
          })}
        </div>
        <div className="side-foot proj-foot">
          <button className="foot-link" onClick={() => api('openFolder', project.id).catch(() => {})}>
            Open folder
          </button>
          <button
            className="foot-link"
            onClick={async () => {
              const name = await ask({ title: 'Rename project', value: project.name, okLabel: 'Rename' });
              if (name && name.trim() && name.trim() !== project.name) {
                await api('renameProject', project.id, name.trim()).catch(() => {});
                refresh();
              }
            }}
          >
            Rename
          </button>
          {!project.personal && (
            <button
              className="foot-link"
              title="Remove from the list (files stay on disk)"
              onClick={async () => {
                await api('removeWorkspace', project.id).catch(() => {});
                goHub();
              }}
            >
              Remove
            </button>
          )}
        </div>
        {pageMenu && (
          <div className="menu page-menu" role="menu" style={{ left: pageMenu.x, top: pageMenu.y }} onMouseDown={(e) => e.stopPropagation()}>
            <button
              role="menuitem"
              onClick={() => {
                setRenamingPage(pageMenu.name);
                setPageMenu(null);
              }}
            >
              Rename
            </button>
            <button
              role="menuitem"
              onClick={async () => {
                const name = pageMenu.name;
                setPageMenu(null);
                const copy = await api('duplicateTopic', project.id, name).catch(() => null);
                if (copy) {
                  await refresh();
                  openTopic(project.id, copy);
                }
              }}
            >
              Duplicate
            </button>
            <div className="menu-sep" />
            <button
              role="menuitem"
              className="danger"
              onClick={() => {
                const name = pageMenu.name;
                setPageMenu(null);
                trashPage(name);
              }}
            >
              Move to trash…
            </button>
          </div>
        )}
      </aside>
      )}

      <main className="main">
        {!sel || !data || !ws || sel.workspaceId !== project.id ? (
          <div className="welcome">
            <h1>{project.name}</h1>
            <p>{project.topics.length ? 'Pick a page on the left.' : 'This project has no pages yet. Start with a template: a task board (To do / Doing / Done), a Game Design Document, a bug bash or a playtest.'}</p>
            <div className="welcome-actions">
              <button className="btn primary" onClick={() => setModal({ kind: 'new', workspace: project })}>
                New page
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="bar">
              {sideHidden && (
                <button className="side-show" onClick={toggleSide} title="Show the sidebar (Ctrl+\)" aria-label="Show the sidebar">
                  »
                </button>
              )}
              <div className="bar-title">
                <button className="crumb" onClick={goHub} title="Back to all projects">
                  Hub
                </button>
                <span className="crumb-sep">/</span>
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
                  {[
                    ['canvas', 'canvas', 'Board', 'Canvas'],
                    ['cards', 'cards', 'Cards', 'Trello-style lists: each group is a list'],
                    ['list', 'list', 'List', 'Bugs and tasks as a list'],
                  ].map(([v, icon, label, title]) => (
                    <button
                      key={v}
                      className={view === v ? 'on' : ''}
                      onClick={() => {
                        setView(v);
                        writePageView(ws.id, sel.topic, v);
                      }}
                      title={title}
                    >
                      <Icon name={icon} /> {label}
                    </button>
                  ))}
                </div>
                {view !== 'cards' && <span className="sep" />}
                {view !== 'cards' && (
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
                )}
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
                          setModal({ kind: 'archived', workspace: ws, topic: sel.topic });
                        }}
                      >
                        Archived cards{data.nodes.some((n) => n.vice && n.vice.archived) ? ` (${data.nodes.filter((n) => n.vice && n.vice.archived).length})` : ''}…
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
                          trashPage(sel.topic);
                        }}
                      >
                        Move page to trash…
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>
            {data.loadError && <div className="warn-bar">This file was changed outside Board and can't be read right now ({data.loadError}). Showing the last good version.</div>}
            {view === 'canvas' ? (
              <ReactFlowProvider key={`${ws.id}/${sel.topic}`}>
                <Board ws={ws} topic={sel.topic} data={data} ask={ask} focusId={focusId} onFocused={() => setFocusId(null)} readOnly={readOnly} touched={touched} />
              </ReactFlowProvider>
            ) : view === 'cards' ? (
              <CardsView
                key={`${ws.id}/${sel.topic}`}
                ws={ws}
                topic={sel.topic}
                data={data}
                readOnly={readOnly}
                touched={touched}
                onReveal={(id) => {
                  setView('canvas');
                  setFocusId(id);
                }}
              />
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
      {renderModals()}
      {toastMsg && <div className={`toast ${toastMsg.bad ? 'bad' : ''}`}>{toastMsg.text}</div>}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<App />);

/** Archived cards of a page: restore them, or delete them for good. */
function ArchivedModal({ ws, topic, readOnly, onClose }) {
  const [list, setList] = useState(null);
  const load = useCallback(() => api('archived', ws.id, topic).then(setList).catch(() => setList([])), [ws.id, topic]);
  useEffect(() => {
    load();
  }, [load]);
  const restore = async (ids) => {
    await api('apply', ws.id, topic, ids.map((id) => ({ op: 'updateNode', id, patch: { vice: { archived: null, archivedAt: null } } })), { label: 'Restore' }).catch(() => {});
    load();
  };
  const destroy = async (ids) => {
    const n = await api('deleteArchived', ws.id, topic, ids).catch(() => 0);
    if (n) toast(`Deleted ${n} card${n === 1 ? '' : 's'} for good.`);
    load();
  };
  return (
    <div className="modal-back" onMouseDown={onClose}>
      <div className="modal archived-modal" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
        <h2>Archived cards</h2>
        <p className="muted">Archived cards are hidden from the board. AI agents archive instead of deleting; you decide what goes for good.</p>
        {list === null ? (
          <p className="muted">Loading…</p>
        ) : list.length === 0 ? (
          <p className="muted">Nothing archived on this page.</p>
        ) : (
          <ul className="archived-list">
            {list.map((a) => (
              <li key={a.id}>
                <span className={`kind-dot k-${a.kind}`} />
                <span className="arch-title">{a.title || a.kind}</span>
                <span className="arch-meta">{a.by && a.by.kind === 'agent' ? (a.by.agent || 'AI') : 'you'}{a.archivedAt ? ` · ${new Date(a.archivedAt).toLocaleDateString()}` : ''}</span>
                {!readOnly && (
                  <>
                    <button className="btn" onClick={() => restore([a.id])}>
                      Restore
                    </button>
                    <button className="btn danger" onClick={() => destroy([a.id])}>
                      Delete
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="buttons">
          {!readOnly && list && list.length > 1 && (
            <>
              <button className="btn" onClick={() => restore(list.map((a) => a.id))}>
                Restore all
              </button>
              <button className="btn danger" onClick={() => destroy(list.map((a) => a.id))}>
                Delete all for good
              </button>
            </>
          )}
          <span className="grow" />
          <button className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
