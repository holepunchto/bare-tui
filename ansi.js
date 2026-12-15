// ANSI helpers for the tea runtime.
//
// We build on `bare-ansi-escapes` (cursor/erase/color + the KeyDecoder) and add
// the few sequences it doesn't ship: alternate screen, absolute cursor
// addressing and mouse tracking. Keeping them here means the renderer and
// program never hand-roll escape codes.
const ansi = require('bare-ansi-escapes')
const {
  constants: { CSI, SGR }
} = ansi

module.exports = {
  ...ansi,

  // Absolute cursor move (0-indexed row/col). bare-ansi-escapes' cursorPosition
  // has a column-first signature and treats row 0 as "stay", which is awkward
  // for a renderer that thinks in (row, col), so we expose our own.
  cursorTo: (row = 0, col = 0) => CSI + (row + 1) + ';' + (col + 1) + 'H',
  home: CSI + 'H',

  // Reverse video — used to draw a cursor cell when the real terminal cursor is
  // hidden (e.g. inside a text input).
  modifierReverse: SGR(7),
  modifierNotReverse: SGR(27),

  // Alternate screen buffer — gives the app its own full screen and restores
  // the user's scrollback untouched on exit.
  enterAltScreen: CSI + '?1049h',
  leaveAltScreen: CSI + '?1049l',

  // Synchronized output (DEC private mode 2026) — the terminal keeps what
  // arrives between the two to itself and shows it all at once, so a frame is
  // never seen half-painted. A terminal that doesn't know the mode ignores
  // both, as it does any private mode it doesn't implement.
  beginSync: CSI + '?2026h',
  endSync: CSI + '?2026l',

  // SGR mouse tracking (button events + SGR extended coordinates).
  enableMouse: CSI + '?1000h' + CSI + '?1006h',
  disableMouse: CSI + '?1006l' + CSI + '?1000l',

  // Focus reporting (DEC private mode 1004) — the terminal sends ESC [ I when
  // the window gains focus and ESC [ O when it loses it. Plain constants rather
  // than the enable(mode)/disable(mode) functions mouse.js exposes, because
  // there is only one mode to set; see input.js for the reports themselves.
  enableFocus: CSI + '?1004h',
  disableFocus: CSI + '?1004l'
}
