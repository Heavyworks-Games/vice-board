'use strict';
// Starter boards. Positions are in canvas units; groups are columns the user can resize.

const COL_W = 320;
const COL_GAP = 40;

function columns(titles, { height = 640 } = {}) {
  return titles.map((label, i) => ({ type: 'group', label, x: i * (COL_W + COL_GAP), y: 0, width: COL_W, height }));
}

function note(text, x, y, width = 280, height = 110) {
  return { type: 'text', text, x, y, width, height };
}

const TEMPLATES = {
  blank: {
    title: 'Blank',
    description: 'An empty board.',
    nodes: () => [],
  },
  gdd: {
    title: 'Game Design Document',
    description: 'Pitch, pillars, core loop, mechanics, art, audio, levels, monetization.',
    nodes: () => {
      const cols = columns(['Vision', 'Gameplay', 'World & Art', 'Production'], { height: 760 });
      const at = (c, r, text, h) => note(text, cols[c].x + 20, 20 + r * 140, 280, h || 120);
      return [
        ...cols,
        at(0, 0, '## Pitch\nOne or two sentences: what is the game and why is it fun?'),
        at(0, 1, '## Pillars\n- \n- \n- '),
        at(0, 2, '## Target audience\nWho plays it, on what, for how long?'),
        at(0, 3, '## References\nGames, films, art that inspire it.'),
        at(1, 0, '## Core loop\nWhat the player does every minute.'),
        at(1, 1, '## Mechanics\n- '),
        at(1, 2, '## Progression\nWhat changes over hours of play?'),
        at(1, 3, '## Controls\n'),
        at(2, 0, '## Setting & story\n'),
        at(2, 1, '## Art direction\nPaste mood images onto the board.'),
        at(2, 2, '## Audio\n'),
        at(2, 3, '## Levels / content\n'),
        at(3, 0, '## Scope & milestones\n'),
        at(3, 1, '## Monetization\n'),
        at(3, 2, '## Risks\n'),
        at(3, 3, '## Open questions\n'),
      ];
    },
  },
  bugs: {
    title: 'Bug bash',
    description: 'Columns for new, confirmed and fixed bugs. Paste screenshots straight in.',
    nodes: () => columns(['New', 'Confirmed', 'Fixed'], { height: 700 }),
  },
  playtest: {
    title: 'Playtest session',
    description: 'Bugs, feel and feedback, ideas and open questions from one play session.',
    nodes: () => columns(['Bugs', 'Feel & feedback', 'Ideas', 'Questions'], { height: 700 }),
  },
  tasks: {
    title: 'Task board',
    description: 'Trello-style lists: To do, Doing, Done. Add a card at the bottom of a list, drag it along.',
    view: 'cards', // opens in the Cards view (lists); still a normal canvas
    nodes: () => columns(['To do', 'Doing', 'Done'], { height: 400 }),
  },
};

module.exports = { TEMPLATES };
