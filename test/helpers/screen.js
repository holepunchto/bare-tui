// A terminal's screen, as much of one as the renderer writes to: enough to say
// what a stream of its output leaves showing, so a test can compare screens
// rather than bytes.
//
// It is deliberately strict. Anything the renderer has no business sending —
// an escape this doesn't know, a line that wraps, a scroll — throws, and an
// erase takes the ground in force, as most terminals' does, so a pen left
// colored shows up as a colored row.
const { charWidth } = require('../../style')

const ATTRS = { 1: 1, 2: 2, 3: 4, 4: 8, 7: 16, 9: 32 }
const ENDS = { 22: 3, 23: 4, 24: 8, 27: 16, 29: 32 }
const SHOWS = 8 | 16 | 32 // underline, reverse, strikethrough: seen on a space

class Screen {
  constructor(width, height) {
    this.resize(width, height)
  }

  // A new size, with every cell holding `fill`: what is left over from before,
  // which a repaint has to get rid of.
  resize(width, height, fill = ' ') {
    this.width = width
    this.height = height
    this.cells = []
    for (let i = 0; i < width * height; i++) {
      this.cells.push({ ch: fill, fg: 'default', bg: 'default', attrs: 0 })
    }
    this.x = 0
    this.y = 0
    this._pen()
    return this
  }

  _pen() {
    this.fg = 'default'
    this.bg = 'default'
    this.attrs = 0
  }

  _put(x, y, ch) {
    const cell = this.cells[y * this.width + x]
    // Half of a wide glyph can't stand alone: writing over one blanks the other.
    if (cell.ch === '' && x > 0) this.cells[y * this.width + x - 1].ch = ' '
    if (cell.wide && x + 1 < this.width) this.cells[y * this.width + x + 1].ch = ' '
    cell.ch = ch
    cell.wide = false
    cell.fg = this.fg
    cell.bg = this.bg
    cell.attrs = this.attrs
    return cell
  }

  _erase(from, to) {
    for (let at = from; at < to; at++) {
      this.cells[at] = { ch: ' ', fg: 'default', bg: this.bg, attrs: 0 }
    }
  }

  _sgr(params) {
    const p = params === '' ? [0] : params.split(';').map((n) => (n === '' ? 0 : Number(n)))
    for (let k = 0; k < p.length; k++) {
      const n = p[k]
      if (n === 0) this._pen()
      else if (ATTRS[n]) this.attrs |= ATTRS[n]
      else if (ENDS[n]) this.attrs &= ~ENDS[n]
      else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) this.fg = 'named ' + n
      else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) this.bg = 'named ' + (n - 10)
      else if (n === 39) this.fg = 'default'
      else if (n === 49) this.bg = 'default'
      else if (n === 38 || n === 48) {
        let color
        if (p[k + 1] === 5) {
          color = 'indexed ' + p[k + 2]
          k += 2
        } else if (p[k + 1] === 2) {
          color = 'rgb ' + p[k + 2] + ' ' + p[k + 3] + ' ' + p[k + 4]
          k += 4
        } else {
          throw new Error('unknown color in SGR ' + params)
        }
        if (n === 38) this.fg = color
        else this.bg = color
      } else {
        throw new Error('unknown SGR ' + params)
      }
    }
  }

  feed(data) {
    for (let i = 0; i < data.length;) {
      const ch = data[i]

      if (ch === '\x1b') {
        const m = /^\x1b\[([0-9;?]*)([A-Za-z])/.exec(data.slice(i, i + 64))
        if (!m) throw new Error('unknown escape ' + JSON.stringify(data.slice(i, i + 12)))
        i += m[0].length
        const [, params, final] = m
        if (final === 'm') {
          this._sgr(params)
        } else if (final === 'H') {
          const [row, col] = params.split(';')
          this.y = Math.min(this.height, Number(row || 1)) - 1
          this.x = Math.min(this.width, Number(col || 1)) - 1
        } else if (final === 'C') {
          if (this.x >= this.width) throw new Error('moved right from past the edge')
          this.x = Math.min(this.width - 1, this.x + Number(params || 1))
        } else if (final === 'K' && params === '') {
          if (this.x >= this.width) throw new Error('erased a line from past its edge')
          this._erase(this.y * this.width + this.x, (this.y + 1) * this.width)
        } else if (final === 'J' && params === '') {
          // After a glyph in the last column the cursor is still on it, and
          // this erase takes it too: alacritty does that, and a frame must not
          // depend on being shown by a terminal that doesn't.
          const x = Math.min(this.x, this.width - 1)
          this._erase(this.y * this.width + x, this.width * this.height)
        } else if ((final === 'h' || final === 'l') && params === '?2026') {
          // a synchronized update: nothing to show for it
        } else {
          throw new Error('unknown sequence ' + JSON.stringify(m[0]))
        }
        continue
      }

      if (ch === '\r') {
        this.x = 0
        i++
        continue
      }
      if (ch === '\n') {
        if (++this.y >= this.height) throw new Error('scrolled')
        i++
        continue
      }

      const code = data.codePointAt(i)
      const glyph = String.fromCodePoint(code)
      i += glyph.length
      const cw = charWidth(code)
      if (cw === 0) {
        if (code < 32) throw new Error('control character ' + code)
        if (this.x > 0) this.cells[this.y * this.width + this.x - 1].ch += glyph
        continue
      }
      if (this.x + cw > this.width) throw new Error('wrapped at row ' + this.y)
      this._put(this.x, this.y, glyph).wide = cw === 2
      if (cw === 2) {
        const tail = this._put(this.x + 1, this.y, '')
        tail.wide = false
      }
      this.x += cw
    }
    return this
  }

  // What shows in each cell, row by row. A blank is its ground and no more
  // unless it carries a line or is reversed, so that is all that is kept of it.
  shown() {
    const rows = []
    for (let y = 0; y < this.height; y++) {
      const row = []
      for (let x = 0; x < this.width; x++) {
        const cell = this.cells[y * this.width + x]
        if (cell.ch === ' ' && !(cell.attrs & SHOWS)) row.push('  on ' + cell.bg)
        else row.push([cell.ch, cell.fg, 'on ' + cell.bg, cell.attrs].join(' '))
      }
      rows.push(row)
    }
    return rows
  }

  // The text alone, for a test that is easier to read that way.
  text() {
    const rows = []
    for (let y = 0; y < this.height; y++) {
      let row = ''
      for (let x = 0; x < this.width; x++) row += this.cells[y * this.width + x].ch
      rows.push(row.replace(/ +$/, ''))
    }
    return rows
  }
}

// The first cell two screens differ in, or null.
function differ(a, b) {
  const left = a.shown()
  const right = b.shown()
  for (let y = 0; y < left.length; y++) {
    for (let x = 0; x < left[y].length; x++) {
      if (left[y][x] !== right[y][x]) return { x, y, left: left[y][x], right: right[y][x] }
    }
  }
  return null
}

module.exports = { Screen, differ }
