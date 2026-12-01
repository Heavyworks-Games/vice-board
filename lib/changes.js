'use strict';
// What people changed on the boards, for agents that want to follow along (board_changes):
// an in-memory log with increasing cursors, and a long-poll that waits for the next change.

const MAX = 500;

class ChangeLog {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.items = []; // { cursor, at, workspaceId, workspace, topic, label, ids }
    this.cursor = 0;
    this.waiters = new Set();
  }

  /** A change by a person (agents' own changes are not logged). */
  record({ workspaceId, workspace, topic, label, ids }) {
    const last = this.items[this.items.length - 1];
    const at = this.now();
    const idList = Array.isArray(ids) ? ids.slice(0, 50) : [];
    // typing / dragging in one card arrives as many small changes: merge them
    if (last && last.workspaceId === workspaceId && last.topic === topic && last.label === label && at - last.at < 4000 && sameIds(last.ids, idList)) {
      last.at = at;
      last.cursor = ++this.cursor;
    } else {
      this.items.push({ cursor: ++this.cursor, at, workspaceId, workspace, topic, label: label || 'Edit', ids: idList });
      if (this.items.length > MAX) this.items.shift();
    }
    for (const w of [...this.waiters]) w();
  }

  /** Changes after `cursor` (optionally of one board), oldest first. */
  since(cursor = 0, { workspaceId = null, topic = null } = {}) {
    return this.items
      .filter((c) => c.cursor > cursor && (!workspaceId || c.workspaceId === workspaceId) && (!topic || c.topic === topic))
      .sort((a, b) => a.cursor - b.cursor);
  }

  /** Resolves with the changes after `cursor` as soon as there are any, or [] after `ms`. */
  wait(cursor, ms, filter = {}) {
    const now = this.since(cursor, filter);
    if (now.length || ms <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      let timer = null;
      const check = () => {
        const list = this.since(cursor, filter);
        if (!list.length) return;
        done(list);
      };
      const done = (list) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(list);
      };
      this.waiters.add(check);
      timer = setTimeout(() => done([]), ms);
      if (timer.unref) timer.unref();
    });
  }
}

function sameIds(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

module.exports = { ChangeLog };
