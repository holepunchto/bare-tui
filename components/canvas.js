// canvas — a picture you draw yourself, a pixel at a time, with text over it.
//
// A grid of cells. Each is either two pixels, one above the other, or a glyph
// with a color and a ground of its own. A pixel pair is drawn as a half block
// (▀ in the upper pixel's color, on the lower's), so a canvas `width` by
// `height` cells is a picture `width` by `height * 2` pixels, and a pixel comes
// out roughly square.
//
// Static like the progress component: there are no Msgs to route. Draw into it
// from update() and put view() in your layout. It is always exactly `height`
// lines of exactly `width` cells, whatever was drawn, so it joins like any
// other block and keeps the layout around it still.
//
//   const c = canvas.create({ width: 40, height: 10 })
//   c.fill(0, 0, 40, 20, 0x0a0a0a) // x, y, width, height in pixels
//   c.set(12, 7, 0x52a8ff) // one pixel
//   c.set(13, 7, 0x52a8ff, 0.5) // and one blended in halfway
//   c.text(2, 0, 'Requests', { fg: 0xffffff, bold: true })
//   c.view()
//
// Colors are numbers, 0xRRGGBB, so they can be mixed and compared a pixel at a
// time; canvas.NONE is the terminal's own. They are written as 24-bit color,
// which wants a truecolor terminal.
//
// `levels` writes the pixels in fewer colors than that — 32 shades a channel,
// say, rather than 256 — and `dither` keeps a gradient smooth when it does. A
// picture that moves is then much less to send: see depth() below.
const { stripAnsi, charWidth } = require('../style')

const CSI = '\x1b['
const RESET = CSI + '0m'

// A color that isn't one: the terminal's own, for a pixel, a glyph or its ground.
const NONE = -1
// A glyph's ground when it's given none: whatever the picture is at its cell.
const UNDER = -2
// The right half of a glyph two cells wide. A control character, which text()
// never lets through, so it cannot be mistaken for anything that was drawn.
const TAIL = '\x00'

// 0 to 255 as text, so a color costs three lookups rather than three conversions.
const BYTE = Array.from({ length: 256 }, (_, n) => String(n))

function channels(color) {
  return BYTE[(color >> 16) & 255] + ';' + BYTE[(color >> 8) & 255] + ';' + BYTE[color & 255]
}

function rgb(red, green, blue) {
  return ((red & 255) << 16) | ((green & 255) << 8) | (blue & 255)
}

// The color `share` of the way from one to another, 0 to 1.
function mix(from, to, share) {
  const s = share <= 0 ? 0 : share >= 1 ? 1 : share
  const red = (from >> 16) & 255
  const green = (from >> 8) & 255
  const blue = from & 255
  return (
    (Math.round(red + (((to >> 16) & 255) - red) * s) << 16) |
    (Math.round(green + (((to >> 8) & 255) - green) * s) << 8) |
    Math.round(blue + ((to & 255) - blue) * s)
  )
}

// What a glyph stands on when it has no ground of its own: the pixel pair it
// covers, as the one color a cell can have behind a glyph.
function under(above, below) {
  if (above === below || below === NONE) return above
  return above === NONE ? below : mix(above, below, 0.5)
}

// Fewer colors.
//
// A shade that drifts by a 255th a frame — a glow, a slow gradient — is a new
// color in every cell of it on every frame, and each of those cells has to be
// written again. With fewer levels a channel most of them land on the level
// they were already on, and nothing is written for them.
//
// Rounding to the nearest level turns a gradient into bands. The dither is the
// usual answer: a 4 by 4 pattern of thresholds, so of the pixels between two
// levels the right share round up, and from any distance it reads as the shade
// between. The pattern goes by where a pixel is, never by when, so it sits
// still from frame to frame. It is the scheme Vercel's tui shades with.
//
// What depth() returns is sixteen tables, one for each place in the pattern,
// that take a channel's 0–255 to the level it is written as; without a dither
// they are all the one that rounds to the nearest.
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
const DEPTHS = new Map()

function depth(levels, dither) {
  const key = levels * 2 + (dither ? 1 : 0)
  let tables = DEPTHS.get(key)
  if (tables) return tables
  const top = levels - 1
  const table = (threshold) => {
    const to = new Uint8Array(256)
    for (let value = 0; value < 256; value++) {
      const level = Math.min(top, Math.floor((value * top) / 255 + threshold))
      to[value] = Math.round((level * 255) / top)
    }
    return to
  }
  const nearest = table(0.5)
  tables = BAYER.map((place) => (dither ? table((place + 0.5) / 16) : nearest))
  tables.nearest = nearest
  DEPTHS.set(key, tables)
  return tables
}

// A color through one of those tables. What isn't a color is left alone.
function shade(color, table) {
  if (color < 0) return color
  return (table[(color >> 16) & 255] << 16) | (table[(color >> 8) & 255] << 8) | table[color & 255]
}

// The text attributes, a bit each, in the order of their SGR codes.
const ON = [1, 2, 3, 4, 7, 9]
const OFF = [22, 22, 23, 24, 27, 29]
const WEIGHT = 1 | 2 // bold and faint
// The ones a blank cell shows: a space is no different bold, faint or italic.
const SHOWS = 8 | 16 | 32

function attributes(ink) {
  return (
    (ink.bold ? 1 : 0) |
    (ink.faint ? 2 : 0) |
    (ink.italic ? 4 : 0) |
    (ink.underline ? 8 : 0) |
    (ink.reverse ? 16 : 0) |
    (ink.strikethrough ? 32 : 0)
  )
}

// The SGR codes that turn one set of attributes into another, worked out once
// for each pair that comes up.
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

class Canvas {
  constructor(opts = {}) {
    // How many shades of each channel the pixels are written in, 2 to 256, and
    // whether to dither between them. Both can be changed at any time: they
    // are applied on the way out, and `pixels` keeps the colors it was given.
    this.levels = opts.levels || 256
    this.dither = opts.dither === true
    this.setSize(opts.width || 0, opts.height || 0)
  }

  // Sets the size, in cells, and starts the picture again: nothing drawn
  // survives. The arrays are replaced, so take `pixels` afresh afterwards.
  setSize(width, height) {
    this.width = Math.max(0, Math.floor(width) || 0)
    this.height = Math.max(0, Math.floor(height) || 0)
    const cells = this.width * this.height
    // The pixels, row by row, `width` to a row and `height * 2` rows: a color
    // each, or NONE. Public: writing them directly is the way to shade every
    // pixel of a frame without a call for each.
    this.pixels = new Int32Array(cells * 2)
    this._glyphs = new Array(cells)
    this._fg = new Int32Array(cells)
    this._bg = new Int32Array(cells)
    this._attrs = new Uint8Array(cells)
    return this.clear()
  }

  // Back to nothing drawn: no text, and every pixel `color` (the terminal's
  // own, unless one is given).
  clear(color = NONE) {
    this.pixels.fill(color)
    this._glyphs.fill('')
    return this
  }

  // The color of a pixel: NONE where nothing has been drawn, or off the canvas.
  pixel(x, y) {
    x = Math.floor(x)
    y = Math.floor(y)
    if (x < 0 || y < 0 || x >= this.width || y >= this.height * 2) return NONE
    return this.pixels[y * this.width + x]
  }

  // Colors a pixel, or with `alpha` under 1 blends the color over what is
  // there. A pixel nothing has been drawn on blends as black.
  set(x, y, color, alpha = 1) {
    x = Math.floor(x)
    y = Math.floor(y)
    if (x < 0 || y < 0 || x >= this.width || y >= this.height * 2 || !(alpha > 0)) return this
    const at = y * this.width + x
    if (alpha >= 1) {
      this.pixels[at] = color
    } else {
      const was = this.pixels[at]
      this.pixels[at] = mix(was === NONE ? 0 : was, color, alpha)
    }
    return this
  }

  // Colors a rectangle of pixels. What falls off the canvas is dropped.
  fill(x, y, width, height, color) {
    const left = Math.max(0, Math.floor(x))
    const top = Math.max(0, Math.floor(y))
    const right = Math.min(this.width, Math.floor(x + width))
    const bottom = Math.min(this.height * 2, Math.floor(y + height))
    for (let row = top; row < bottom; row++) {
      const start = row * this.width
      if (left < right) this.pixels.fill(color, start + left, start + right)
    }
    return this
  }

  // Writes one line of text from a cell rightward, in place of the pixels of
  // the cells it covers. `ink` is { fg, bg, bold, faint, italic, underline,
  // reverse, strikethrough }; without a `bg` the text stands on the picture.
  // `clip`, { x, y, width, height } in cells, keeps it inside a panel.
  //
  // Whatever the text holds, it takes the cells it is measured to take and no
  // others: a wide glyph takes two or, where only one is left, becomes a space;
  // escape sequences, newlines and other controls are dropped.
  text(x, row, value, ink = {}, clip = null) {
    x = Math.floor(x)
    row = Math.floor(row)
    let left = 0
    let right = this.width
    if (clip) {
      if (row < clip.y || row >= clip.y + clip.height) return this
      left = Math.max(left, Math.floor(clip.x))
      right = Math.min(right, Math.floor(clip.x + clip.width))
    }
    if (row < 0 || row >= this.height) return this

    const fg = ink.fg ?? NONE
    const bg = ink.bg ?? UNDER
    const attrs = attributes(ink)
    const base = row * this.width
    let last = -1 // where the last glyph went, for a combining mark to join

    for (const char of stripAnsi(String(value))) {
      const code = char.codePointAt(0)
      const cells = code >= 0x20 && code < 0x7f ? 1 : charWidth(code)
      if (cells === 0) {
        // An accent belongs to the letter before it. The rest of what takes no
        // cell — controls, joiners — is dropped: a joiner would fuse glyphs
        // that have each been given cells of their own.
        if (last >= 0 && combines(code)) this._glyphs[last] += char
        continue
      }
      const head = x >= left && x < right
      const tail = cells === 2 && x + 1 >= left && x + 1 < right
      last = -1
      if (cells === 1) {
        if (head) {
          this._cell(base + x, char, fg, bg, attrs)
          last = base + x
        }
      } else if (head && tail) {
        this._cell(base + x, char, fg, bg, attrs)
        this._cell(base + x + 1, TAIL, fg, bg, attrs)
        last = base + x
      } else if (head || tail) {
        // Half of it is outside. The half inside is a space.
        this._cell(base + (head ? x : x + 1), ' ', fg, bg, attrs)
      }
      x += cells
    }
    return this
  }

  // Puts a glyph in a cell. Half a wide glyph can't stand alone, so whichever
  // half this replaces, the other becomes a space.
  _cell(at, glyph, fg, bg, attrs) {
    const glyphs = this._glyphs
    if (glyphs[at] === TAIL) glyphs[at - 1] = ' '
    else if (glyphs[at + 1] === TAIL) glyphs[at + 1] = ' '
    glyphs[at] = glyph
    this._fg[at] = fg
    this._bg[at] = bg
    this._attrs[at] = attrs
  }

  // One row as a string, or the part of it from cell `from` up to `to`. A
  // color is only named when it differs from the one in force, so a run of
  // flat ground costs a byte a cell. Every row starts from the terminal's
  // defaults and ends back at them, because the renderer rewrites rows one at
  // a time, in any order.
  row(line, from = 0, to = this.width) {
    const width = this.width
    line = Math.floor(line)
    from = Math.max(0, Math.floor(from))
    to = Math.min(width, Math.floor(to))
    if (line < 0 || line >= this.height || from >= to) return ''

    const pixels = this.pixels
    const glyphs = this._glyphs
    const cell = line * width
    const upper = cell * 2
    const lower = upper + width
    let out = ''
    let fg = NONE
    let bg = NONE
    let attrs = 0

    // Fewer colors, if asked for: the tables for this row's two rows of
    // pixels, four places across each.
    const levels = Math.min(256, Math.max(2, Math.floor(this.levels) || 256))
    const tables = levels < 256 ? depth(levels, this.dither) : null
    const over = ((line * 2) & 3) << 2
    const beneath = ((line * 2 + 1) & 3) << 2

    for (let x = from; x < to; x++) {
      let char = glyphs[cell + x]
      let wantFg = fg
      let wantBg
      let wantAttrs
      if (char) {
        if (char === TAIL) {
          if (x > from) continue // its other half has just been written
          char = ' ' // the part asked for starts halfway through the glyph
        } else if (x + 1 === to && glyphs[cell + to] === TAIL) {
          char = ' ' // and this one ends halfway through
        }
        wantFg = this._fg[cell + x]
        wantBg = this._bg[cell + x]
        wantAttrs = this._attrs[cell + x]
        if (wantBg === UNDER) {
          // One color behind a glyph, so nothing to dither: the nearest level.
          wantBg = under(pixels[upper + x], pixels[lower + x])
          if (tables) wantBg = shade(wantBg, tables.nearest)
        }
      } else {
        let above = pixels[upper + x]
        let below = pixels[lower + x]
        if (tables) {
          above = shade(above, tables[over | (x & 3)])
          below = shade(below, tables[beneath | (x & 3)])
        }
        if (above === below) {
          // One color for the whole cell: a space on that ground says it, and
          // leaves the foreground as it was.
          char = ' '
          wantBg = above
          wantAttrs = attrs & ~SHOWS
        } else if (above === NONE) {
          char = '▄'
          wantFg = below
          wantBg = NONE
          wantAttrs = 0
        } else {
          char = '▀'
          wantFg = above
          wantBg = below
          wantAttrs = 0
        }
      }

      let sgr = ''
      if (wantAttrs !== attrs) {
        sgr = shift(attrs, wantAttrs)
        attrs = wantAttrs
      }
      if (wantFg !== fg) {
        sgr += (sgr ? ';' : '') + (wantFg === NONE ? '39' : '38;2;' + channels(wantFg))
        fg = wantFg
      }
      if (wantBg !== bg) {
        sgr += (sgr ? ';' : '') + (wantBg === NONE ? '49' : '48;2;' + channels(wantBg))
        bg = wantBg
      }
      out += sgr ? CSI + sgr + 'm' + char : char
    }
    return fg === NONE && bg === NONE && attrs === 0 ? out : out + RESET
  }

  // The whole picture: `height` lines of `width` cells. Made afresh on every
  // call — for a picture of any size, call it where you draw, in update(), and
  // have your view() return the string.
  view() {
    const rows = new Array(this.height)
    for (let line = 0; line < this.height; line++) rows[line] = this.row(line)
    return rows.join('\n')
  }
}

// Whether a character that takes no cell is a mark on the one before it.
function combines(code) {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  )
}

function create(opts) {
  return new Canvas(opts)
}

module.exports = { create, Canvas, NONE, rgb, mix }
