import React, { useMemo, useState } from 'react';
import { kindOf, titleOf, STATUSES, STATUS_LABEL, SEVERITIES } from './nodes.jsx';

const OPEN = new Set(['open', 'todo', 'doing']);

function ago(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Bugs and tasks of the open topic as a sortable list with inline status / severity / assignee. */
export function ListView({ nodes, groupOf, onPatchVice, onReveal }) {
  const [kind, setKind] = useState('all');
  const [openOnly, setOpenOnly] = useState(true);
  const [q, setQ] = useState('');
  const rows = useMemo(() => {
    const query = q.trim().toLowerCase();
    return nodes
      .filter((n) => {
        const k = kindOf(n);
        if (n.vice && n.vice.archived) return false;
        if (k !== 'bug' && k !== 'task') return false;
        if (kind !== 'all' && k !== kind) return false;
        const st = (n.vice || {}).status || STATUSES[k][0];
        if (openOnly && !OPEN.has(st)) return false;
        if (query && !String(n.text || '').toLowerCase().includes(query)) return false;
        return true;
      })
      .sort((a, b) => {
        const sev = (n) => SEVERITIES.indexOf((n.vice || {}).severity || 'normal');
        return sev(b) - sev(a) || ((b.vice || {}).updatedAt || 0) - ((a.vice || {}).updatedAt || 0);
      });
  }, [nodes, kind, openOnly, q]);

  const counts = useMemo(() => {
    let bugs = 0;
    let tasks = 0;
    for (const n of nodes) {
      if (n.vice && n.vice.archived) continue;
      const k = kindOf(n);
      const st = (n.vice || {}).status;
      if (k === 'bug' && (!st || st === 'open')) bugs++;
      if (k === 'task' && st !== 'done') tasks++;
    }
    return { bugs, tasks };
  }, [nodes]);

  return (
    <div className="list-view">
      <div className="list-filters">
        <div className="seg">
          {[
            ['all', 'All'],
            ['bug', `Bugs · ${counts.bugs}`],
            ['task', `Tasks · ${counts.tasks}`],
          ].map(([k, label]) => (
            <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>
        <label className="check">
          <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} /> Open only
        </label>
        <input className="list-search" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {rows.length === 0 ? (
        <div className="list-empty">
          {nodes.some((n) => ['bug', 'task'].includes(kindOf(n)))
            ? 'Nothing matches these filters.'
            : 'No bugs or tasks on this board yet. Add one with the Bug / Task buttons, turn a note into one from its toolbar, or ask your agent.'}
        </div>
      ) : (
        <table className="list-table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Status</th>
              <th>Severity</th>
              <th>Assignee</th>
              <th>Group</th>
              <th>Updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((n) => {
              const k = kindOf(n);
              const v = n.vice || {};
              const g = groupOf(n);
              return (
                <tr key={n.id} className={v.seen === false ? 'ai' : ''}>
                  <td className="t-title">
                    <span className={`kind-dot k-${k}`} />
                    <button className="link" onClick={() => onReveal(n.id)} title="Show on the board">
                      {titleOf(n)}
                    </button>
                    {v.seen === false && <span className="ai-chip">{(v.by && v.by.agent) || 'AI'}</span>}
                    {Array.isArray(v.images) && v.images.length > 0 && <span className="img-chip">{v.images.length} img</span>}
                  </td>
                  <td>
                    <select value={v.status || STATUSES[k][0]} onChange={(e) => onPatchVice(n.id, { status: e.target.value })} className={`st s-${v.status || STATUSES[k][0]}`}>
                      {STATUSES[k].map((s) => (
                        <option key={s} value={s}>
                          {STATUS_LABEL[s]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {k === 'bug' ? (
                      <select value={v.severity || 'normal'} onChange={(e) => onPatchVice(n.id, { severity: e.target.value === 'normal' ? null : e.target.value })}>
                        {SEVERITIES.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    <input
                      className="assignee-input"
                      defaultValue={v.assignee || ''}
                      placeholder="—"
                      onBlur={(e) => {
                        const val = e.target.value.trim();
                        if (val !== (v.assignee || '')) onPatchVice(n.id, { assignee: val || null });
                      }}
                      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                    />
                  </td>
                  <td className="muted">{g ? g.label || 'Group' : ''}</td>
                  <td className="muted" title={v.updatedAt ? new Date(v.updatedAt).toLocaleString() : ''}>
                    {ago(v.updatedAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
