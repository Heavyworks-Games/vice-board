import React, { useEffect, useState } from 'react';
import { api, toast } from './api.js';

const ROLE_LABEL = { owner: 'Owner', editor: 'Can edit', commenter: 'Can comment', viewer: 'Can view' };
const STATUS_LABEL = {
  online: 'Live',
  connecting: 'Connecting…',
  reconnecting: 'Reconnecting…',
  offline: 'Offline — changes sync when you are back',
  'signed-out': 'Signed out of Sync',
  removed: 'You no longer have access',
  deleted: 'The owner stopped sharing',
  stopped: 'Not connected',
};

export function statusLabel(s) {
  return STATUS_LABEL[s] || s;
}

function Shell({ title, onClose, children, wide }) {
  useEffect(() => {
    const k = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function CodeBox({ code }) {
  return (
    <button
      className="invite-code"
      title="Copy"
      onClick={() =>
        navigator.clipboard
          .writeText(code)
          .then(() => toast('Invite code copied.'))
          .catch(() => toast('Could not copy.', true))
      }
    >
      {code}
    </button>
  );
}

function SignInFirst({ sync, onClose }) {
  if (!sync.installed) {
    return (
      <>
        <p className="modal-text">Sharing projects needs the <b>Sync</b> module (your HeavyWorks account). Install it from the Module Library, sign in with GitHub, then share again.</p>
        <div className="buttons">
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="modal-text">Sign in to Sync with GitHub to share projects and join your team's projects.</p>
      <div className="buttons">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          onClick={() => {
            api('openSync').catch(() => {});
            onClose();
          }}
        >
          Open Sync to sign in
        </button>
      </div>
    </>
  );
}

/** Share a whole project (workspace): every board in it, including new ones. */
export function ShareModal({ ws, onClose, onShared }) {
  const [sync, setSync] = useState(null);
  const [role, setRole] = useState('editor');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  useEffect(() => {
    api('syncState').then(setSync).catch(() => setSync({ installed: false }));
  }, []);
  if (!sync) return <Shell title="Share project" onClose={onClose}><p className="modal-text">…</p></Shell>;
  if (!sync.signedIn) return <Shell title="Share project" onClose={onClose}><SignInFirst sync={sync} onClose={onClose} /></Shell>;
  if (result) {
    return (
      <Shell title={`"${ws.name}" is shared`} onClose={onClose}>
        <p className="modal-text">Send this code to your team. In Board they choose <b>Join</b> (top of the sidebar). It works for 7 days; make more from the project's sharing panel.</p>
        <CodeBox code={result.invite.code} />
        <p className="hint">{ROLE_LABEL[result.invite.role]} · every board in {ws.name} syncs live, new ones too.</p>
        <div className="buttons">
          <button className="btn primary" onClick={onClose}>
            Done
          </button>
        </div>
      </Shell>
    );
  }
  return (
    <Shell title={`Share "${ws.name}"`} onClose={onClose}>
      <p className="modal-text">
        Everyone you invite gets <b>all boards of {ws.name}</b> ({ws.topics.length} now, and every board added later) and edits them live, including their AI agents. Your boards stay normal files in the project and keep working offline. Signed in as <b>@{sync.user && sync.user.login}</b>.
      </p>
      <label className="field-row">
        People with the code
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="editor">can edit</option>
          <option value="viewer">can view</option>
        </select>
      </label>
      <div className="buttons">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const r = await api('shareWorkspace', ws.id, role);
              setResult(r);
              onShared && onShared();
            } catch {
              /* toast shown */
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Sharing…' : 'Share project'}
        </button>
      </div>
    </Shell>
  );
}

/** Members, invites and live status of a shared project. */
export function SharingModal({ ws, onClose, onLeft }) {
  const [info, setInfo] = useState(null);
  const [role, setRole] = useState('editor');
  const [fresh, setFresh] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const load = () => api('sharing', ws.id).then(setInfo).catch(() => {});
  useEffect(() => {
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!info) return <Shell title="Sharing" onClose={onClose}><p className="modal-text">Loading…</p></Shell>;
  const owner = info.role === 'owner';
  return (
    <Shell title={`Sharing "${ws.name}"`} onClose={onClose} wide>
      <div className="share-status">
        <span className={`dot s-${info.status}`} />
        {statusLabel(info.status)}
        {info.people && info.people.length > 0 && <span className="hint"> · {info.people.map((p) => p.name || p.login).join(', ')} here now</span>}
        <span className="grow" />
        <span className="hint">You: {ROLE_LABEL[info.role] || info.role}</span>
      </div>
      {info.error && <p className="warn-text">{info.error}</p>}

      {owner && (
        <section className="share-sec">
          <h3>Invite</h3>
          <div className="field-row">
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="editor">can edit</option>
              <option value="viewer">can view</option>
            </select>
            <button
              className="btn"
              onClick={async () => {
                const inv = await api('createInvite', ws.id, role).catch(() => null);
                if (inv) {
                  setFresh(inv);
                  load();
                }
              }}
            >
              New invite code
            </button>
            {fresh && <CodeBox code={fresh.code} />}
          </div>
          {info.invites.length > 0 && (
            <table className="share-table">
              <tbody>
                {info.invites.map((i) => (
                  <tr key={i.code}>
                    <td className="mono">{i.code}</td>
                    <td>{ROLE_LABEL[i.role]}</td>
                    <td className="hint">
                      {i.uses} used{i.maxUses ? ` of ${i.maxUses}` : ''}
                      {i.expiresAt ? ` · ${i.expiresAt < Date.now() ? 'expired' : `expires ${new Date(i.expiresAt).toLocaleDateString()}`}` : ''}
                    </td>
                    <td className="right">
                      <button className="link danger" onClick={() => api('revokeInvite', i.code).then(load).catch(() => {})}>
                        Revoke
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <section className="share-sec">
        <h3>People</h3>
        <table className="share-table">
          <tbody>
            {info.members.map((m) => (
              <tr key={m.id}>
                <td>
                  <span className="who">
                    {m.avatarUrl ? <img className="av" src={m.avatarUrl} alt="" /> : <span className="av ph">{(m.login || '?')[0].toUpperCase()}</span>}
                    {m.name || m.login} <span className="hint">@{m.login}</span>
                  </span>
                </td>
                <td>
                  {owner && m.role !== 'owner' ? (
                    <select value={m.role} onChange={(e) => api('setMemberRole', ws.id, m.id, e.target.value).then(load).catch(() => {})}>
                      <option value="editor">Can edit</option>
                      <option value="viewer">Can view</option>
                    </select>
                  ) : (
                    ROLE_LABEL[m.role]
                  )}
                </td>
                <td className="right">
                  {owner && m.role !== 'owner' && (
                    <button className="link danger" onClick={() => api('removeMember', ws.id, m.id).then(load).catch(() => {})}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div className="buttons spread">
        {owner ? (
          confirm ? (
            <span className="confirm">
              Delete the shared project for everyone? Your copy stays here.
              <button
                className="btn danger"
                onClick={async () => {
                  await api('stopSharing', ws.id).catch(() => {});
                  onLeft && onLeft();
                  onClose();
                }}
              >
                Stop sharing
              </button>
              <button className="btn" onClick={() => setConfirm(false)}>
                Keep
              </button>
            </span>
          ) : (
            <button className="btn ghost danger-text" onClick={() => setConfirm(true)}>
              Stop sharing…
            </button>
          )
        ) : (
          <button
            className="btn ghost danger-text"
            onClick={async () => {
              await api('leaveShared', ws.id).catch(() => {});
              onLeft && onLeft();
              onClose();
            }}
          >
            Leave project (keep my copy)
          </button>
        )}
        <button className="btn primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Shell>
  );
}

/** Join a board with an invite code. */
export function JoinModal({ onClose, onJoined }) {
  const [sync, setSync] = useState(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('syncState').then(setSync).catch(() => setSync({ installed: false }));
  }, []);
  if (!sync) return <Shell title="Join a project" onClose={onClose}><p className="modal-text">…</p></Shell>;
  if (!sync.signedIn) return <Shell title="Join a project" onClose={onClose}><SignInFirst sync={sync} onClose={onClose} /></Shell>;
  const join = async () => {
    setBusy(true);
    try {
      const r = await api('joinWithCode', code);
      onJoined(r);
      onClose();
    } catch {
      /* toast */
    } finally {
      setBusy(false);
    }
  };
  return (
    <Shell title="Join a project" onClose={onClose}>
      <p className="modal-text">Enter the invite code you were sent. The project appears in your sidebar with all its boards and syncs live.</p>
      <input className="field mono" autoFocus placeholder="HW-XXXX-XXXX" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} onKeyDown={(e) => e.key === 'Enter' && join()} />
      <div className="buttons">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || code.trim().length < 12} onClick={join}>
          {busy ? 'Joining…' : 'Join'}
        </button>
      </div>
    </Shell>
  );
}

/** Small avatars of the people on the board right now. */
export function People({ people }) {
  if (!people || !people.length) return null;
  return (
    <span className="people" title={people.map((p) => p.name || p.login).join(', ') + ' in this project'}>
      {people.slice(0, 4).map((p, i) => (
        <span key={i} className="person" style={{ background: p.color || 'var(--accent)' }}>
          {(p.name || p.login || '?')[0].toUpperCase()}
        </span>
      ))}
      {people.length > 4 && <span className="person more">+{people.length - 4}</span>}
    </span>
  );
}
