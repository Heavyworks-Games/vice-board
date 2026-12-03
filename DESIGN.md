# Board — design

A Vice module for game design boards, bug collection and task lists that people **and AI agents**
work on together. Milanote-style cards and groups on a canvas, stored as plain files in the game
project, readable and editable by agents through Vice's Agent Tools.

Module id `board` (agents see the tools as `board_<name>`, short on purpose: tool names cost
tokens in every session). Network sharing is a separate module, `relay` (see "Later").

## Goals

1. **Capture fast while play-testing.** Paste a screenshot (Ctrl+V), type a line, done. A bug
   card with a screenshot takes seconds.
2. **AI is a first-class collaborator.** An agent can list topics, read a board as a compact
   outline, look at screenshots, add and update cards, set statuses and link cards. Everything it
   does is visible (activity card + "edited by AI" marks) and undoable.
3. **Plain files in the project.** Boards live next to the game, version with git, open in
   Obsidian, and are readable by any agent even without the tools.
4. **Local first.** Works offline and alone. Sharing comes later without changing the data model.

## Concepts

| Concept | What it is | On disk |
| --- | --- | --- |
| Workspace | A folder that holds boards, usually a game project | `<project>/vice-board/` (configurable) |
| Topic | One board: "GDD", "Bugs", "Tasks", "Playtest 12 Dec" | `<topic>.canvas` (JSON Canvas 1.0) |
| Card | A node on a board | a node in the `.canvas` file |
| Group | A titled area (column, section) | a JSON Canvas `group` node |
| Link | An arrow between cards | a JSON Canvas edge |
| Asset | A pasted or dropped image/file | `assets/<topic>/<date>_<slug>.png` |

A "Personal" workspace in the module's data folder holds boards that belong to no project.

## Card kinds

All cards are JSON Canvas nodes; Vice-specific fields live under one extra key, `vice`, which
other JSON Canvas apps ignore.

| Kind | Node type | `vice` fields | Notes |
| --- | --- | --- | --- |
| note | `text` | — | Markdown |
| image | `file` | — | screenshot or any image; `file` is relative to the workspace |
| link | `link` | — | URL |
| bug | `text` | `kind: "bug"`, `status: open/fixed/wontfix`, `severity: low/normal/high/critical`, `images: []` | first line = title |
| task | `text` | `kind: "task"`, `status: todo/doing/done`, `assignee?`, `due?` | first line = title |
| group | `group` | — | label = section title |

Common `vice` fields: `createdAt`, `updatedAt`, `by` (`{ kind: "user" }` or
`{ kind: "agent", agent, sessionId }`), `seen` (false after an agent edit until the user looks).

## Architecture

```
 UI (React + React Flow, module tab)            Agent (Claude Code / Codex / AGY)
        │  ops / snapshots (vice IPC)                  │ MCP (Agent Tools)
        ▼                                              ▼
 Backend (Node) ── single writer ── BoardStore ── ops log (undo) ── .canvas files + assets
        ▲                                   │
        └──────── file watcher (git pull, external edits) ┘
```

- **The backend is the only writer.** The UI and the agent tools both send *operations*
  (`addNode`, `updateNode`, `moveNodes`, `removeNodes`, `addEdge`, `removeEdge`); the backend
  applies them, writes the file atomically (debounced) and broadcasts the new revision. No
  conflicts locally, and every change, human or AI, is in one ordered log.
- **Undo** works per actor: "undo my last change" in the UI, "undo the agent's changes" on its
  activity card.
- **External edits** (git pull, an agent editing the file directly, Obsidian) are picked up by a
  watcher and reloaded; the UI gets the new snapshot.
- **Operations map 1:1 onto Yjs** (`Y.Map` of nodes and edges), so the `relay` module can sync
  them later without a data model change.

## Views

One page, three views of the same nodes: **Board** (the canvas), **Cards** (Trello-style lists:
each top-level group is a list, its cards stacked top to bottom; `ui-src/lists.mjs`) and **List**
(bugs and tasks as a table). The Cards view writes ordinary canvas ops: adding a card puts it
below the list's last card and grows the group, moving restacks both lists in one column, and a
task / bug takes the status its new list's name stands for (To do / Doing / Done, Fixed, …).
A page's default view is `vice.view` in the file (the Task board template sets `cards`); the
viewer's own pick per page is kept in localStorage.

## Agent tools (via Agent Tools)

Short descriptions; compact outputs (text outlines, not raw JSON) to save tokens.

| Tool | Does |
| --- | --- |
| `board_topics` | Workspaces and topics with counts (cards, open bugs, open tasks) |
| `board_read` | One topic as an outline: groups, cards (id, kind, status, text), links, and the **absolute paths of images** so the agent can open screenshots with its own file viewer |
| `board_search` | Text search across topics; optional kind/status filters |
| `board_add` | Add a note/bug/task/link (optionally into a group, optionally with an image path); placed automatically |
| `board_update` | Change text, status, severity, assignee, group; never deletes |
| `board_link` | Arrow between two cards, optional label |

Deleting stays a human action in the MVP. Every agent change shows on an activity card next to
the agent's terminal, marks the card "edited by AI", and can be undone in one click.

## MVP

1. Backend: workspaces, topics, BoardStore with ops + undo, atomic JSON Canvas I/O, watcher.
2. Agent tools above, with tests on a fake Vice API.
3. UI: topic list, canvas (pan/zoom, drag, multi-select, resize), note/bug/task/image/link/group
   cards, paste & drop images, inline editing, links by dragging, list view for bugs and tasks
   (filter by status, change status inline), "edited by AI" marks.
4. Templates: "Game Design Document", "Bug bash", "Sprint tasks".

## Later

- ~~Sharing~~: done in 0.3.0 through the Sync module and the vice-sync server (Cloudflare):
  one Yjs document per shared project (all its boards), GitHub sign-in, invite codes with roles,
  presence. See `lib/shared.js`.
- Quick capture: hotkey that grabs a screenshot of the game window into "Bugs".
- Comments and mentions; due-date reminders.
- AI memory layer on top of boards (knowledge graph the user can see and edit).

## Licenses

React, React Flow (`@xyflow/react`), Yjs, Hocuspocus and esbuild are MIT. JSON Canvas is an open,
MIT-licensed format.
