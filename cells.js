// cells — a styled line as the cells a terminal would show, and the SGR that
// takes a pen from one cell's style to the next.
//
// The renderer compares frames a row at a time, as strings. With `cells: true`
// it goes one step further for a row that changed, and rewrites only the cells
// that differ. That needs the row as cells — glyph, colors, attributes — and it
// needs them to be *certain*: a row rewritten whole is put right even if we
// mismeasured it, but a glyph written at a column is in the wrong place for
// good if anything before it was wider than we thought.
//
// So parse() only accepts a line it can vouch for:
//
//   - every escape is an SGR sequence of a kind `style` and `canvas` write
//     (reset, the six attributes and their ends, the 16 named colors, 256 and
//     24-bit color, default color);
//   - every glyph is one cell wide in every terminal: ASCII, Latin, and the
//     arrows, lines, blocks, shapes and braille that boxes, charts and
//     spinners are drawn with. No wide glyph, no emoji, no combining mark.
//
// Anything else — a hyperlink, a tab, an emoji — makes it answer false, and
// the renderer rewrites that row whole, as it always has.

const CSI = '\x1b['

// Colors as numbers: the terminal's own, one of the 16 a name selects (30–37
// and 90–97), one of the 256 (38;5;n), or 24 bits of red, green and blue. The
// 16 and the 256 are kept apart even where they name the same color, so a cell
// is written back the way it came.
const DEFAULT = -1
const INDEXED = 0x1000000
const NAMED = 0x2000000

// The text attributes, a bit each, in the order of their SGR codes.
const ON = [1, 2, 3, 4, 7, 9]
const OFF = [22, 22, 23, 24, 27, 29]
const WEIGHT = 1 | 2 // bold and faint, which end together
// The ones a blank cell shows: a space is no different bold, faint or italic.
const SHOWS = 8 | 16 | 32

// 0 to 255 as text, so a color costs three lookups rather than three conversions.
const BYTE = Array.from({ length: 256 }, (_, n) => String(n))

function channels(color) {
  return BYTE[(color >> 16) & 255] + ';' + BYTE[(color >> 8) & 255] + ';' + BYTE[color & 255]
}

// The SGR parameters that select a color: `base` is 30 for text, 40 for ground.
function color(value, base) {
  if (value === DEFAULT) return String(base + 9)
  if (value >= NAMED) {
    const n = value - NAMED
    return String(n < 8 ? base + n : base + 52 + n)
  }
  if (value >= INDEXED) return base + 8 + ';5;' + BYTE[value - INDEXED]
  return base + 8 + ';2;' + channels(value)
}

// The SGR parameters that turn one set of attributes into another, worked out
// once for each pair that comes up.
const SHIFTS = new Array(64 * 64)

function shift(have, want) {
  const at = (have << 6) | want
  if (SHIFTS[at] !== undefined) return SHIFTS[at]
  const codes = []
  // Bold and faint share the code that ends them, so ending either ends both.
  if (have & WEIGHT & ~want) {
    codes.push(22)
    have &= ~WEIGHT
  }
  for (let bit = 0; bit < 6; bit++) {
    const mask = 1 << bit
    if (want & mask && !(have & mask)) codes.push(ON[bit])
    else if (have & mask && !(want & mask)) codes.push(OFF[bit])
  }
  return (SHIFTS[at] = codes.join(';'))
}

// Whether a character is one cell wide wherever it is drawn. Narrower than
// charWidth's idea of one cell on purpose: that one also says 1 for symbols a
// terminal draws two cells wide (✅ ⚡ ⌚), which a row rewritten whole can
// survive and a cell written at a column cannot.
function certain(code) {
  if (code < 0x7f) return code >= 0x20 // ASCII
  if (code < 0x300) return code >= 0xa0 && code !== 0xad // Latin; not the soft hyphen
  if (code < 0x2010) return false
  if (code <= 0x2027) return true // dashes, quotes, bullets, the ellipsis
  if (code < 0x2190) return false
  if (code <= 0x22ff) return true // arrows, mathematical operators
  if (code < 0x2500) return false
  if (code <= 0x25ff) return code !== 0x25fd && code !== 0x25fe // lines, blocks, shapes
  return code >= 0x2800 && code <= 0x28ff // braille
}

// One row of the screen: a glyph, two colors and the attributes for each cell.
class Row {
  constructor(width) {
    this.width = width
    this.glyph = new Uint16Array(width)
    this.fg = new Int32Array(width)
    this.bg = new Int32Array(width)
    this.attrs = new Uint8Array(width)
  }
}

const params = new Int32Array(64)

// Reads a line into `row`, as the cells it leaves on a screen `row.width`
// across once the rest of the row has been erased: what runs past the edge is
// dropped, and what the line doesn't reach is blank. False if the line holds
// anything this can't vouch for; `row` is then not to be trusted.
function parse(line, row) {
  const width = row.width
  const glyphs = row.glyph
  const fgs = row.fg
  const bgs = row.bg
  const attrss = row.attrs
  const length = line.length
  let fg = DEFAULT
  let bg = DEFAULT
  let attrs = 0
  let x = 0

  for (let i = 0; i < length; i++) {
    const code = line.charCodeAt(i)

    if (code !== 0x1b) {
      if (!certain(code)) return false
      if (x < width) {
        glyphs[x] = code
        bgs[x] = bg
        // A blank shows its ground and nothing else, unless a line runs
        // through it: don't let a color it can't show make two blanks differ.
        if (code === 0x20 && !(attrs & SHOWS)) {
          fgs[x] = DEFAULT
          attrss[x] = 0
        } else {
          fgs[x] = fg
          attrss[x] = attrs
        }
      }
      x++
      continue
    }

    // ESC [ numbers ; ... m, and nothing else.
    if (line.charCodeAt(i + 1) !== 0x5b) return false
    let count = 0
    let value = 0
    let digits = false
    for (i += 2; i < length; i++) {
      const c = line.charCodeAt(i)
      if (c >= 0x30 && c <= 0x39) {
        value = value * 10 + c - 0x30
        if (value > 0xffff) return false // no SGR code is this long
        digits = true
      } else if (c === 0x3b) {
        if (count === params.length) return false
        params[count++] = value
        value = 0
        digits = false
      } else {
        break
      }
    }
    if (line.charCodeAt(i) !== 0x6d) return false
    if (digits || count) {
      if (count === params.length) return false
      params[count++] = value
    } else {
      params[count++] = 0 // ESC [ m is a reset
    }

    for (let k = 0; k < count; k++) {
      const p = params[k]
      if (p === 0) {
        fg = DEFAULT
        bg = DEFAULT
        attrs = 0
      } else if (p === 1) attrs |= 1
      else if (p === 2) attrs |= 2
      else if (p === 3) attrs |= 4
      else if (p === 4) attrs |= 8
      else if (p === 7) attrs |= 16
      else if (p === 9) attrs |= 32
      else if (p === 22) attrs &= ~WEIGHT
      else if (p === 23) attrs &= ~4
      else if (p === 24) attrs &= ~8
      else if (p === 27) attrs &= ~16
      else if (p === 29) attrs &= ~32
      else if (p >= 30 && p <= 37) fg = NAMED + p - 30
      else if (p === 39) fg = DEFAULT
      else if (p >= 40 && p <= 47) bg = NAMED + p - 40
      else if (p === 49) bg = DEFAULT
      else if (p >= 90 && p <= 97) fg = NAMED + p - 82
      else if (p >= 100 && p <= 107) bg = NAMED + p - 92
      else if (p === 38 || p === 48) {
        let picked
        // The count is checked first: past it, `params` holds an earlier
        // sequence's numbers.
        if (k + 2 < count && params[k + 1] === 5 && params[k + 2] <= 255) {
          picked = INDEXED + params[k + 2]
          k += 2
        } else if (
          k + 4 < count &&
          params[k + 1] === 2 &&
          params[k + 2] <= 255 &&
          params[k + 3] <= 255 &&
          params[k + 4] <= 255
        ) {
          picked = (params[k + 2] << 16) | (params[k + 3] << 8) | params[k + 4]
          k += 4
        } else {
          return false
        }
        if (p === 38) fg = picked
        else bg = picked
      } else {
        return false
      }
    }
  }

  for (; x < width; x++) {
    glyphs[x] = 0x20
    fgs[x] = DEFAULT
    bgs[x] = DEFAULT
    attrss[x] = 0
  }
  return true
}

module.exports = {
  CSI,
  DEFAULT,
  INDEXED,
  NAMED,
  SHOWS,
  Row,
  parse,
  certain,
  shift,
  color,
  channels
}
