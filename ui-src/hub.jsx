import React, { useState } from 'react';
import { People, statusLabel } from './share.jsx';

function ago(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function kindLabel(w) {
  if (w.joined) return 'Shared with you';
  if (w.personal) return 'Personal';
  if (w.projectPath) return w.projectPath.split(/[\\/]/).slice(-2).join(' / ');
  return 'In Vice';
}

function hueOf(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** Home: every project as a card; open one to see its pages. */
export function Hub({ st, onOpen, onNewProject, onAddFolder, onJoin, onShare }) {
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const projects = st.workspaces
    .map((w) => {
      const pages = w.topics || [];
      return {
        w,
        pages,
        bugs: pages.reduce((n, t) => n + (t.openBugs || 0), 0),
        tasks: pages.reduce((n, t) => n + (t.openTasks || 0), 0),
        unseen: pages.reduce((n, t) => n + (t.unseen || 0), 0),
        updated: pages.reduce((m, t) => Math.max(m, t.mtime || 0), 0),
      };
    })
    .filter((p) => !query || p.w.name.toLowerCase().includes(query) || p.pages.some((t) => t.name.toLowerCase().includes(query)))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));

  return (
    <div className="hub">
      <header className="hub-head">
        <span className="brand big">
          <span className="brand-mark" />
          Board
        </span>
        <input className="hub-search" placeholder="Find a project or page…" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="grow" />
        <button className="btn" onClick={onJoin} title="Join a project someone shared with you">
          Join with code
        </button>
        <button className="btn" onClick={onAddFolder} title="Boards go to the game project's vice-board folder">
          Add game folder
        </button>
        <button className="btn primary" onClick={onNewProject}>
          New project
        </button>
      </header>

      <div className="hub-grid">
        {projects.map(({ w, pages, bugs, tasks, unseen, updated }) => (
          <div
            key={w.id}
            className="project-card"
            role="button"
            tabIndex={0}
            onClick={() => onOpen(w)}
            onKeyDown={(e) => e.key === 'Enter' && onOpen(w)}
            style={{ '--hue': hueOf(w.name) }}
          >
            <div className="pc-top">
              <span className="pc-mono">{(w.name.match(/\b\w/g) || ['?']).slice(0, 2).join('').toUpperCase()}</span>
              <div className="pc-title">
                <div className="pc-name">{w.name}</div>
                <div className="pc-sub">{kindLabel(w)}</div>
              </div>
              {w.shared ? (
                <span className={`pc-live s-${w.shared.status}`} title={statusLabel(w.shared.status)}>
                  <span className="dot" />
                  {w.shared.status === 'online' ? 'Live' : 'Shared'}
                  <People people={w.shared.people} />
                </span>
              ) : (
                !w.joined && (
                  <button
                    className="pc-share"
                    title="Share this project"
                    onClick={(e) => {
                      e.stopPropagation();
                      onShare(w);
                    }}
                  >
                    Share
                  </button>
                )
              )}
            </div>
            <div className="pc-pages">
              {pages.length === 0 && <span className="pc-empty">No pages yet</span>}
              {pages.slice(0, 6).map((t) => (
                <span key={t.name} className="pc-page">
                  {t.name}
                </span>
              ))}
              {pages.length > 6 && <span className="pc-page more">+{pages.length - 6}</span>}
            </div>
            <div className="pc-foot">
              <span>
                {pages.length} page{pages.length === 1 ? '' : 's'}
              </span>
              {bugs > 0 && <span className="pc-bugs">{bugs} open bug{bugs === 1 ? '' : 's'}</span>}
              {tasks > 0 && <span className="pc-tasks">{tasks} open task{tasks === 1 ? '' : 's'}</span>}
              {unseen > 0 && <span className="pc-ai">{unseen} AI edit{unseen === 1 ? '' : 's'}</span>}
              <span className="grow" />
              {updated > 0 && <span className="pc-when">{ago(updated)}</span>}
            </div>
          </div>
        ))}
        <button className="project-card new" onClick={onNewProject}>
          <span className="plus">+</span>
          New project
        </button>
      </div>
      {!st.features.agentTools && <p className="hub-hint">Install Agent Tools to let your AI agents read and edit your boards.</p>}
    </div>
  );
}
