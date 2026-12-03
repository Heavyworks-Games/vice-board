# Board for Vice

Design boards, bug lists and task lists for your game, as cards on a canvas. You and your AI
agents (Claude Code, Codex, Antigravity) work on the same boards.

- **Milanote-style canvas:** notes (Markdown), bugs, tasks, images, links, groups (columns),
  arrows between cards. Drag, resize, color, multi-select, zoom.
- **Fast capture while play-testing:** paste a screenshot with **Ctrl+V**, drop image files, or
  press **N** / **B** / **T** for a new note / bug / task.
- **Bugs and tasks** have a status (open / fixed / won't fix, to do / doing / done), severity,
  assignee and due date. The **List** view shows them as a table you can filter and edit.
- **Cards view (Trello-style):** every column (group) of a page becomes a list. **+ Add a card** at
  the bottom of a list (Enter adds and keeps the box open for the next one), drag cards between
  lists and up / down, rename lists, add lists. A task dropped in **To do** / **Doing** / **Done**
  takes that status. It is the same page as the canvas: switch with **Board / Cards / List**.
- **Templates:** Task board (To do / Doing / Done, opens as cards), Game Design Document, Bug bash,
  Playtest session.
- **Find** on a board (**Ctrl+F**), **copy / paste** cards between boards with their images
  (**Ctrl+C** / **Ctrl+V**, **Ctrl+D** duplicates), full-size image preview, and **Copy as Markdown**
  to paste a board into Discord or a document.
- **AI agents** read and edit boards through [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools):
  every change they make shows on a card next to their terminal with **Undo AI changes**, and the
  cards they touched are marked until you look at them.
- **Plain files in your project:** each board is a [JSON Canvas](https://jsoncanvas.org) file in
  `<project>/vice-board/`, with pasted images in `vice-board/assets/`. Commit them with your game,
  open them in Obsidian, read them with any tool.
- **Share a whole project with your team** (with the [Sync](https://github.com/Heavyworks-Games/vice-sync-module)
  module): every board in it syncs live, AI agents included, with invite codes and roles (can
  edit / can view). Shared projects keep working offline and merge when you are back.
- Colors follow your Vice theme.

## Use

1. Install from Vice's Module Library and open **Board**. You start in the **Hub**: every project
   as a card with its pages, open bugs / tasks and who is in it.
2. **New project** creates a project inside Vice that starts with a **Tasks** page: To do, Doing and
   Done lists in the Cards view. **Add game folder** uses a game project (its
   pages go to `<project>/vice-board/`) or any folder that already holds `.canvas` files.
3. In a project, the left side lists its **pages** (GDD, Bugs, Bugs 2, …): **+** adds a page from
   a template; double-click a page to rename it; right-click or **⋯** to rename, duplicate or move
   it to the trash. **← Hub** goes back; the project name at the top switches projects.

| Action | How |
| --- | --- |
| New note / bug / task | **Right-click** the canvas (or inside a column) → Add here, **N** / **B** / **T**, the toolbar, or double-click the canvas (note) |
| Card actions | Right-click a card: edit, turn into note / bug / task, duplicate, bring to front, delete |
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
| Cards view: add a card | **+ Add a card** under a list; **Enter** adds, **Shift+Enter** new line, **Esc** closes |
| Cards view: move a card | Drag it to another list or another place in its list |
| Cards view: edit, archive | Click a card to edit it; hover it for **↗** (show on the board) and **⌫** (archive) |

Deleting a board moves its file to `vice-board/.trash/`; nothing is deleted from disk.

## Sharing a project

A whole project is shared: every board in it (GDD, Bugs, …) and every board added later.

1. Install **Sync** and sign in with GitHub.
2. Hover the project in the sidebar and click the share icon (or **⋯ → Share project…** on any of
   its boards), and pick what people with the code can do. You get a code like `HW-7K3P-Q9XM`
   (valid 7 days; make more in the sharing panel).
3. Your team clicks **Join** at the top of the sidebar and enters the code. The project appears
   in their sidebar with all its boards.

Everyone edits live: new boards, renames, cards, screenshots, and their AI agents' changes. The
project shows a **Live** badge with how many people are in it. Owners change roles, remove
people, revoke codes or **stop sharing** (everyone keeps a local copy). People who can only view
see changes live but cannot change anything, and neither can their agents.

Your boards stay normal `.canvas` files in the project; `vice-board/.vice-sync/` keeps the sync
state, so offline edits (and edits from git while Vice was closed) merge when you reconnect. A
board someone moves to the trash goes to everyone's `.trash` folder; nothing is deleted from
disk. Screenshots are uploaded once (content-addressed) and downloaded by the others.

## Agent tools

With Agent Tools installed, agents get:

| Tool | Does |
| --- | --- |
| `board_topics` | Projects and their pages with card, open bug and open task counts |
| `board_read` | A page as an outline: groups (nested as "Economy › Loans"), cards (id, kind, status, text, comments), links, image paths. `geometry: true` adds x / y / size / color / rev per card plus layout warnings (overlaps, cards crossing a group border, text that overflows its card). Filters: `group`, `kinds`, `status`, `unseen` (AI edits the user hasn't looked at), `since`, `stale`, `archived`. `format: "json"` or `"markdown"`. `images: true` inlines screenshots |
| `board_search` | Text search across boards (cards and comments), optional kind / status filter |
| `board_add` | Add notes, bugs, tasks, decisions (ADR), specs, links and file cards (a code / doc file + line that opens in VS Code / Cursor). Sized to fit their text (tables and code get wider cards), placed automatically or at x / y. A missing group is created (`parentGroup` nests it) and groups grow to fit. Up to 50 cards per call, each with a `ref`, and `links: [...]` between refs in the same call. `sources` + `commit` make a card stale when those files change |
| `board_update` | One card or `cards: [...]`: text, kind, status, severity, assignee, due, color, position / size (`fitText`), group, comment, sources. `rev` from `board_read` refuses the update if the user changed the card meanwhile |
| `board_link` | One arrow or `links: [...]`, with label, color and `fromSide` / `toSide`; `unlink` removes arrows |
| `board_group` | Create or change groups: label, color, nested in a parent, position, size, `fit` to the content |
| `board_layout` | Move / resize cards and groups (a group carries its cards), arrange a group as grid / columns / row / column, fit groups to their content |
| `board_archive` | Archive cards (hidden, restorable); the user deletes them for good from *Archived cards* in the page menu |
| `board_undo` | Undo the agent's own latest changes on a page |
| `board_snapshot` | A PNG of the page (or a group / some cards) as laid out, with overflowing cards marked |
| `board_export` | The page as a Markdown document, optionally written to a .md file |
| `board_changes` | What the user changed or commented since a cursor; `wait` follows the user live |
| `board_working` | Shows "Claude working…" on the cards the agent is busy with |

Agents never delete: they archive, and every agent change can be undone (*Undo all AI changes*).
Cards an agent changes flash on the board; the activity card in the agent's terminal fades out
30 seconds after its last change. Example prompt: *"Read the Bugs board, look at the screenshots,
and group the open bugs by likely cause. Add a task for each group."*

## File format

Standard JSON Canvas 1.0. Board-specific data lives under one extra key per node, `vice`
(`kind`, `status`, `severity`, `assignee`, `due`, `images`, `comments`, `sources`, `commit`,
`line`, `caption`, `archived`, `createdAt`, `updatedAt`, `by`, `seen`), which other JSON Canvas apps ignore. Changes made outside Board (git pull, an editor,
an agent editing the file directly) are picked up automatically.

## Development

```powershell
npm install          # dev dependencies (React, React Flow, esbuild)
npm run build:ui     # bundles ui-src/ into ui/dist (committed; Vice does not build modules)
npm test             # backend tests with a fake Vice API
# sharing against a local vice-sync (wrangler dev with test users):
#   $env:VICE_SYNC_TEST_SERVER = "http://127.0.0.1:8799"; npm run test:sync
```

In Vice: Module Library → **Load local folder**. See [DESIGN.md](DESIGN.md) for the architecture.

Built with [React Flow](https://reactflow.dev) (MIT) and React (MIT).
