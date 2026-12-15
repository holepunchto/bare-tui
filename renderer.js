// The renderer turns a model's View() string into terminal output, repainting
// only what changed.
//
// View() returns the whole frame as text. Naively rewriting it every tick
// flickers and wastes bandwidth, so we keep the previous frame and, on each
// render, only rewrite the lines that actually differ — addressing them with
// absolute cursor moves. This is the same strategy as Bubble Tea's standard
// renderer, and it's what makes a redraw-on-every-keystroke loop feel instant.
//
// Absolute addressing is only correct while the screen hasn't moved under us,
// so the renderer also owns two safeguards:
//
//   - it knows the screen geometry and fits every frame to it, because a frame
//     one row too tall (or one cell too wide, which wraps) scrolls the terminal
//     and puts every subsequent row address permanently out by one;
//   - clear() re-syncs from scratch, for the damage it can't prevent — another
//     process writing to the same fd, a terminal that dropped the alt-screen.
//
// Without those, a stale row is never repainted again: only rows whose *text*
// changed are rewritten, so a header with a clock heals itself every frame
// while a static body stays broken for the life of the process.
//
// A frame goes out as one write, wrapped as one synchronized update. One write
// is not one read: the terminal takes a large frame from the pty in pieces and
// may draw between them, and since each changed row is erased before it is
// rewritten, what shows in between is a screen with blank rows in it.
//
// With `cells: true` a row that changed is not rewritten whole: only the cells
// of it that differ are (see _patch). That is worth having for pictures, where
// every row changes every frame but most of each row does not, and for a slow
// terminal or link, where the bytes are what limit the frame rate. It is off
// by default because it changes what a capture of the output holds: after
// `n=0` becomes `n=20` the stream has a `20` in it, not an `n=20`.
const ansi = require('./ansi')
const { style } = require('./style')
const cells = require('./cells')

const { CSI, DEFAULT, SHOWS } = cells
const RESET = ansi.modifierReset

module.exports = class Renderer {
  constructor(output, { altScreen = true, width = 0, height = 0, cells = false } = {}) {
    this.out = output
    this.altScreen = altScreen
    this.width = width > 0 ? width : 0 // 0 => unknown, don't fit
    this.height = height > 0 ? height : 0
    this.lastLines = null // null => next render is a full repaint

    // Diff by cell rather than by row. `_rows[i]` is row i of the screen as
    // cells, when that has been worked out and is still true; `_spare` is a
    // row's worth of arrays to read the next one into.
    this.cells = cells === true
    this._rows = []
    this._spare = null
  }

  // Enter the screen: optional alt buffer, hide the cursor, clear.
  start() {
    let s = ''
    if (this.altScreen) s += ansi.enterAltScreen
    s += ansi.cursorHide + ansi.home + ansi.eraseDisplay
    this.out.write(s)
  }

  // Force the next render() to repaint everything (used on resize, on a
  // repaint Msg, and when the terminal window regains focus).
  clear() {
    this.lastLines = null
    this._rows = []
    this._spare = null
  }

  // Tell the renderer how big the screen is. Frames are fitted to it from here
  // on, and the next render repaints in full since the geometry moved.
  resize(width, height) {
    this.width = width > 0 ? width : 0
    this.height = height > 0 ? height : 0
    this.clear()
  }

  // Trim one line to the screen width. Measured in visible cells — a styled
  // line's .length counts escape bytes the terminal never draws, and a wide
  // glyph occupies two columns.
  _fit(line) {
    if (this.width <= 0 || style.width(line) <= this.width) return line
    return style.truncate(line, this.width)
  }

  render(view) {
    let lines = String(view).split('\n')

    // Surplus rows would scroll the screen, and a scrolled screen breaks every
    // absolute cursor move from then on. Losing the overflow is recoverable;
    // losing the row addressing is not.
    if (this.height > 0 && lines.length > this.height) lines = lines.slice(0, this.height)

    let s = ''

    if (this.lastLines === null) {
      // Full repaint. \r\n (not \n) because raw mode doesn't translate \n into
      // a carriage return, so we'd otherwise stair-step down the screen.
      s += ansi.home
      for (let i = 0; i < lines.length; i++) {
        s += ansi.eraseLineEnd + this._whole(lines[i])
        if (i < lines.length - 1) s += '\r\n'
      }
      // Wipe whatever is below the frame — from the start of the next row, not
      // from where the last one ended. After a glyph in the last column the
      // cursor is still on it, and an erase from there takes that cell too (in
      // alacritty, for one): a frame as wide as the screen would lose its
      // bottom right corner on every repaint. A frame as tall as the screen
      // has nothing below it to wipe.
      if (this.height <= 0) {
        s += ansi.eraseDisplayEnd
      } else if (lines.length < this.height) {
        s += ansi.cursorTo(lines.length, 0) + ansi.eraseDisplayEnd
      }
    } else {
      // Diff: touch only changed rows. Compare the untrimmed text — _fit is a
      // pure function of (line, width) and a width change clears lastLines, so
      // equal input always means equal output.
      for (let i = 0; i < lines.length; i++) {
        const was = this.lastLines[i]
        if (lines[i] === was) continue
        const patch = this.cells && was !== undefined ? this._patch(i, lines[i], was) : null
        s += patch ?? ansi.cursorTo(i, 0) + ansi.eraseLineEnd + this._whole(lines[i])
      }
      // The frame got shorter — wipe the now-orphaned rows below it.
      if (this.lastLines.length > lines.length) {
        s += ansi.cursorTo(lines.length, 0) + ansi.eraseDisplayEnd
        if (this._rows.length > lines.length) this._rows.length = lines.length
      }
    }

    this.lastLines = lines
    // Nothing changed, nothing written — not even the markers.
    if (s) this.out.write(ansi.beginSync + s + ansi.endSync)
  }

  // A row to be written whole. When diffing by cell a row must leave the pen
  // as it found it — the next thing written may be an erase, which takes the
  // ground in force, or a few cells of another row — so one that might not is
  // closed here. (A row from `style` or `canvas` closes itself.)
  _whole(line) {
    line = this._fit(line)
    return this.cells && !line.endsWith(RESET) && line.includes('\x1b') ? line + RESET : line
  }

  // The bytes that turn row `i` of the screen from one line into another by
  // rewriting only the cells that differ, or null if either line holds
  // anything that can't be addressed by cell (see cells.js), in which case the
  // row is rewritten whole.
  _patch(i, line, was) {
    const width = this.width
    if (width <= 0) return null

    // The row as it will be. Whatever happens next, the screen ends up showing
    // it, so it is worth keeping.
    const next = this._spare || new cells.Row(width)
    this._spare = null
    let prev = this._rows[i] || null
    if (!cells.parse(line, next)) {
      this._rows[i] = null
      this._spare = prev || next
      return null
    }
    this._rows[i] = next

    // And as it is: remembered, or read back from the line that put it there.
    if (prev === null) {
      prev = new cells.Row(width)
      if (!cells.parse(was, prev)) {
        this._spare = prev
        return null
      }
    }
    this._spare = prev

    const { glyph, fg, bg, attrs } = next
    const same = (x) =>
      glyph[x] === prev.glyph[x] &&
      fg[x] === prev.fg[x] &&
      bg[x] === prev.bg[x] &&
      attrs[x] === prev.attrs[x]
    const blank = (x) => glyph[x] === 0x20 && fg[x] === DEFAULT && attrs[x] === 0

    // Everything from `tail` on is blank on the terminal's own ground, which
    // one erase says better than a run of spaces.
    let tail = width
    while (tail > 0 && blank(tail - 1) && bg[tail - 1] === DEFAULT) tail--

    let out = ''
    let at = -1 // the column the cursor is at, once it is on this row
    // The pen: the style in force. Every row starts and ends on the default.
    let penFg = DEFAULT
    let penBg = DEFAULT
    let penAttrs = 0

    const move = (x) => {
      if (at < 0) out += ansi.cursorTo(i, x)
      else if (x > at) out += CSI + (x - at) + 'C'
      at = x
    }
    // Whether a cell can be written without touching the pen.
    const free = (x) =>
      bg[x] === penBg &&
      (blank(x) ? (penAttrs & SHOWS) === 0 : fg[x] === penFg && attrs[x] === penAttrs)

    let x = 0
    while (x < tail) {
      if (same(x)) {
        x++
        continue
      }
      move(x)
      while (x < tail) {
        if (same(x)) {
          // A cell that hasn't changed. Stepping over a stretch of them costs
          // four bytes, so a stretch that is fewer than that to write again,
          // with no change of pen, is written again — if there is more to
          // change beyond it. That is three letters, or one half block.
          let ahead = x
          let bytes = 0
          while (ahead < tail && bytes < 4 && same(ahead) && free(ahead)) {
            bytes += glyph[ahead] < 0x80 ? 1 : glyph[ahead] < 0x800 ? 2 : 3
            ahead++
          }
          if (bytes >= 4 || ahead >= tail || same(ahead)) break
        }
        // A blank shows only its ground: leave the rest of the pen alone.
        const wantFg = blank(x) ? penFg : fg[x]
        const wantAttrs = blank(x) ? penAttrs & ~SHOWS : attrs[x]
        let sgr = ''
        if (wantAttrs !== penAttrs) {
          sgr = cells.shift(penAttrs, wantAttrs)
          penAttrs = wantAttrs
        }
        if (wantFg !== penFg) {
          sgr += (sgr ? ';' : '') + cells.color(wantFg, 30)
          penFg = wantFg
        }
        if (bg[x] !== penBg) {
          sgr += (sgr ? ';' : '') + cells.color(bg[x], 40)
          penBg = bg[x]
        }
        out += sgr ? CSI + sgr + 'm' + String.fromCharCode(glyph[x]) : String.fromCharCode(glyph[x])
        x++
      }
      at = x
    }

    const plain = penFg === DEFAULT && penBg === DEFAULT && penAttrs === 0
    let erase = false
    for (x = tail; x < width && !erase; x++) erase = !same(x)
    if (erase) {
      // The erase takes the ground in force, so the pen goes back first.
      move(tail)
      out += plain ? ansi.eraseLineEnd : RESET + ansi.eraseLineEnd
    } else if (!plain) {
      out += RESET
    }
    return out
  }

  // Restore the terminal: show the cursor, leave the alt buffer.
  stop() {
    let s = ansi.cursorShow
    if (this.altScreen) s += ansi.leaveAltScreen
    this.out.write(s)
  }
}
