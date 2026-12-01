# Board for Vice

Design boards, bug lists and task lists for your game, as cards on a canvas. You and your AI
agents (Claude Code, Codex, Antigravity) work on the same boards.

- **Milanote-style canvas:** notes (Markdown), bugs, tasks, images, links, groups (columns),
  arrows between cards. Drag, resize, color, multi-select, zoom.
- **Fast capture while play-testing:** paste a screenshot with **Ctrl+V**, drop image files, or
  press **N** / **B** / **T** for a new note / bug / task.
- **Bugs and tasks** have a status (open / fixed / won't fix, to do / doing / done), severity,
  assignee and due date. The **List** view shows them as a table you can filter and edit.
- **Templates:** Game Design Document, Bug bash, Playtest session, Sprint tasks.
- **Find** on a board (**Ctrl+F**), **copy / paste** cards between boards with their images
  (**Ctrl+C** / **Ctrl+V**, **Ctrl+D** duplicates), full-size image preview, and **Copy as Markdown**
  to paste a board into Discord or a document.
- **AI agents** read and edit boards through [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools):
  every change they make shows on a card next to their terminal with **Undo AI changes**, and the
  cards they touched are marked until you look at them.
- **Plain files in your project:** each board is a [JSON Canvas](https://jsoncanvas.org) file in
  `<project>/vice-board/`, with pasted images in `vice-board/assets/`. Commit them with your game,
  open them in Obsidian, read them with any tool.
- Colors follow your Vice theme.

## Use

1. Install from Vice's Module Library and open **Board**.
2. **+** next to *Board* adds a game project (boards go to its `vice-board` folder) or any folder
   that already holds `.canvas` files. *Personal* boards live in Vice's module data.
3. **New board** → pick a template.

| Action | How |
| --- | --- |
| New note / bug / task | **N** / **B** / **T**, the toolbar, or double-click the canvas (note) |
| Edit a card | Double-click it, or select it and press **Enter**; **Esc** or **Ctrl+Enter** to finish |
| Screenshot | **Ctrl+V** anywhere on the board, or drop image files |
| Link two cards | Drag from a dot on a card's edge to another card; double-click an arrow to label it |
| Change status | Click the status pill (or use the List view) |
| Card kind / color / delete | Select a card: the toolbar above it |
| Select several | Drag on empty canvas, or Shift / Ctrl + click |
| Pan / zoom | Scroll / Ctrl + scroll, Space + drag, middle or right mouse drag |
| Undo / redo | **Ctrl+Z** / **Ctrl+Y** |
| Find | **Ctrl+F**, Enter / Shift+Enter for next / previous |
| Copy, paste, duplicate, select all | **Ctrl+C**, **Ctrl+V**, **Ctrl+D**, **Ctrl+A** (a copied group brings its cards) |
| See a screenshot full size | Double-click an image, or click a bug's thumbnail |
| Copy as Markdown, undo all AI changes, open folder, trash | The **⋯** menu in the board header |
| Move a group | Drag its empty area: the cards inside move with it |

Deleting a board moves its file to `vice-board/.trash/`; nothing is deleted from disk.

## Agent tools

With Agent Tools installed, agents get:

| Tool | Does |
| --- | --- |
| `board_topics` | Workspaces and boards with card, open bug and open task counts |
| `board_read` | A board as an outline: groups, cards (id, kind, status, text), links, and absolute image paths; `images: true` also returns up to 6 screenshots inline for agents that can't open files |
| `board_search` | Text search across boards, optional kind / status filter |
| `board_add` | Add a note, bug, task or link, optionally into a group, optionally with an image file; `cards: [...]` adds up to 50 in one call (one undo step) |
| `board_update` | Change text (replace or append), status, severity, assignee, due date, or move into a group |
| `board_link` | Arrow between two cards, with an optional label |

Agents cannot delete cards. Example prompt: *"Read the Bugs board, look at the screenshots, and
group the open bugs by likely cause. Add a task for each group."*

## File format

Standard JSON Canvas 1.0. Board-specific data lives under one extra key per node, `vice`
(`kind`, `status`, `severity`, `assignee`, `due`, `images`, `createdAt`, `updatedAt`, `by`,
`seen`), which other JSON Canvas apps ignore. Changes made outside Board (git pull, an editor,
an agent editing the file directly) are picked up automatically.

## Development

```powershell
npm install          # dev dependencies (React, React Flow, esbuild)
npm run build:ui     # bundles ui-src/ into ui/dist (committed; Vice does not build modules)
npm test             # backend tests with a fake Vice API
```

In Vice: Module Library → **Load local folder**. See [DESIGN.md](DESIGN.md) for the architecture.

Built with [React Flow](https://reactflow.dev) (MIT) and React (MIT).
