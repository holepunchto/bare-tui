// Tests for the canvas component: what it draws, and that whatever is drawn
// its view keeps the shape it promised — `height` lines of `width` cells.
const { test } = require('brittle')
const { canvas, style } = require('..')

const { NONE, mix, rgb } = canvas

const RED = 0xff0000
const BLUE = 0x0000ff
const WHITE = 0xffffff
const GROUND = 0x102030

// A view read back the way a terminal would: for each row, the cells across it
// with the glyph, colors and attributes each one ends up showing. A glyph two
// cells wide is followed by a null for its other half.
function read(view) {
  return view.split('\n').map((line) => {
    const row = []
    let fg = NONE
    let bg = NONE
    let on = new Set()
    for (let i = 0; i < line.length;) {
      const escape = /^\x1b\[([0-9;]*)m/.exec(line.slice(i))
      if (escape) {
        const codes = escape[1] === '' ? [0] : escape[1].split(';').map(Number)
        for (let k = 0; k < codes.length; k++) {
          const code = codes[k]
          if (code === 0) {
            fg = NONE
            bg = NONE
            on = new Set()
          } else if (code === 38 || code === 48) {
            const color = rgb(codes[k + 2], codes[k + 3], codes[k + 4])
            if (code === 38) fg = color
            else bg = color
            k += 4
          } else if (code === 39) fg = NONE
          else if (code === 49) bg = NONE
          else if (code === 22) {
            on.delete('bold')
            on.delete('faint')
          } else if (code in NAMES) on.add(NAMES[code])
          else if (code - 20 in NAMES) on.delete(NAMES[code - 20])
          else throw new Error('an SGR code the canvas should not write: ' + code)
        }
        i += escape[0].length
        continue
      }
      const glyph = String.fromCodePoint(line.codePointAt(i))
      i += glyph.length
      if (row.length && style.width(glyph) === 0) {
        row[row.length - 1].glyph += glyph
        continue
      }
      row.push({ glyph, fg, bg, on: [...on].sort().join(' ') })
      if (style.width(glyph) === 2) row.push(null)
    }
    return row
  })
}

const NAMES = {
  1: 'bold',
  2: 'faint',
  3: 'italic',
  4: 'underline',
  7: 'reverse',
  9: 'strikethrough'
}

// What a cell shows, as text. A blank cell shows its ground and nothing else,
// unless something is drawn through it.
function shown(cell) {
  if (cell === null) return 'the rest of a wide glyph'
  const through = cell.on.replace(/bold|faint|italic/g, '').trim()
  if (cell.glyph === ' ' && !through) return `blank on ${cell.bg}`
  return `${cell.glyph} ${cell.fg} on ${cell.bg} ${cell.on}`.trim()
}

const widths = (view) => view.split('\n').map((line) => style.width(line))

test('canvas: nothing drawn is a block of blank cells, the size asked for', (t) => {
  const c = canvas.create({ width: 5, height: 3 })
  t.is(c.view(), ['     ', '     ', '     '].join('\n'), 'spaces, and not one escape')
  t.is(canvas.create().view(), '', 'no size, no picture')
  t.is(canvas.create({ width: 0, height: 2 }).view(), '\n', 'no width is still two lines')
})

test('canvas: two pixels to a cell', (t) => {
  const c = canvas.create({ width: 4, height: 2 })
  c.set(0, 0, RED) // the upper pixel only
  c.set(1, 1, RED) // the lower only
  c.set(2, 0, RED).set(2, 1, RED) // both, the same
  c.set(3, 0, RED).set(3, 1, BLUE) // both, different

  const [first, second] = read(c.view())
  t.is(shown(first[0]), `▀ ${RED} on ${NONE}`, 'upper: a half block on the terminal ground')
  t.is(shown(first[1]), `▄ ${RED} on ${NONE}`, 'lower: the other half block')
  t.is(shown(first[2]), `blank on ${RED}`, 'both alike: a space on that color')
  t.is(
    shown(first[3]),
    `▀ ${RED} on ${BLUE}`,
    'both: the upper as the glyph, the lower as its ground'
  )
  t.is(
    second.map(shown).join(),
    Array(4).fill(`blank on ${NONE}`).join(),
    'the next row starts clean'
  )
  t.ok(c.view().split('\n')[0].endsWith('\x1b[0m'), 'a row that set a color ends by resetting')
})

test('canvas: set() blends, and ignores what is off the canvas', (t) => {
  const c = canvas.create({ width: 3, height: 1 })

  c.set(0, 0, WHITE, 0.5)
  t.is(c.pixel(0, 0), 0x808080, 'a pixel nothing was drawn on blends as black')

  c.set(1, 0, RED).set(1, 0, BLUE, 0.25)
  t.is(c.pixel(1, 0), mix(RED, BLUE, 0.25), 'blended over what was there')

  c.set(2, 0, RED).set(2, 0, BLUE, 0).set(2, 0, BLUE, NaN)
  t.is(c.pixel(2, 0), RED, 'no alpha, no change')

  c.set(2.9, 1.9, BLUE)
  t.is(c.pixel(2, 1), BLUE, 'a position between pixels is the pixel it falls in')

  const before = c.view()
  c.set(-1, 0, RED).set(3, 0, RED).set(0, 2, RED).set(0, -1, RED)
  t.is(c.view(), before, 'nothing happens off the edges')
  t.is(c.pixel(-1, 0), NONE, 'and there is nothing to read there')
})

test('canvas: fill() colors a rectangle of pixels and drops the overhang', (t) => {
  const c = canvas.create({ width: 4, height: 2 })
  c.fill(1, 1, 2, 2, RED)

  const lit = []
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) if (c.pixel(x, y) === RED) lit.push(x + ',' + y)
  }
  t.alike(lit, ['1,1', '2,1', '1,2', '2,2'])

  c.clear().fill(-5, -5, 100, 100, BLUE)
  t.ok(
    c.pixels.every((color) => color === BLUE),
    'a rectangle bigger than the canvas fills it'
  )
  t.alike(widths(c.view()), [4, 4])

  c.clear().fill(2, 0, -1, 4, RED).fill(NaN, 0, 2, 2, RED)
  t.ok(
    c.pixels.every((color) => color === NONE),
    'no area, nothing drawn'
  )
})

test('canvas: the pixels can be written directly', (t) => {
  // The way to shade every pixel of a frame without a call for each.
  const c = canvas.create({ width: 2, height: 1 })
  t.is(c.pixels.length, 4, 'width by twice the height, row by row')

  c.pixels[1] = RED // x 1, y 0
  c.pixels[2] = BLUE // x 0, y 1
  const [row] = read(c.view())
  t.is(shown(row[0]), `▄ ${BLUE} on ${NONE}`)
  t.is(shown(row[1]), `▀ ${RED} on ${NONE}`)
})

test('canvas: text takes cells, in place of their pixels', (t) => {
  const c = canvas.create({ width: 6, height: 2 })
  c.fill(0, 0, 6, 4, GROUND)
  c.set(4, 0, RED)
  c.set(5, 0, RED).set(5, 1, NONE)
  c.text(1, 0, 'hi', { fg: WHITE })
  c.text(4, 0, 'xy', { fg: WHITE })
  c.text(0, 1, 'a', { fg: WHITE, bg: BLUE })
  c.text(1, 1, 'b', { fg: WHITE, bg: NONE })
  c.text(2, 1, 'c')

  const [first, second] = read(c.view())
  t.is(
    shown(first[1]),
    `h ${WHITE} on ${GROUND}`,
    'with no ground of its own it stands on the picture'
  )
  t.is(shown(first[2]), `i ${WHITE} on ${GROUND}`)
  t.is(
    shown(first[4]),
    `x ${WHITE} on ${mix(RED, GROUND, 0.5)}`,
    'between its two pixels, if they differ'
  )
  t.is(shown(first[5]), `y ${WHITE} on ${RED}`, 'and on the one that was drawn, if only one was')
  t.is(shown(second[0]), `a ${WHITE} on ${BLUE}`, 'a ground of its own')
  t.is(shown(second[1]), `b ${WHITE} on ${NONE}`, "or the terminal's, asked for by name")
  t.is(shown(second[2]), `c ${NONE} on ${GROUND}`, "and the terminal's own color for the text")
  t.is(shown(second[3]), `blank on ${GROUND}`, 'the picture carries on after it')
})

test('canvas: text attributes are turned on, and off again after', (t) => {
  const c = canvas.create({ width: 12, height: 1 })
  c.set(11, 0, RED)
  c.text(0, 0, 'a', { bold: true })
  c.text(1, 0, 'b', { faint: true })
  c.text(2, 0, 'c', { bold: true, italic: true, underline: true })
  c.text(3, 0, 'd', { reverse: true, strikethrough: true })
  c.text(4, 0, 'e')
  c.text(6, 0, 'f', { underline: true })
  c.text(8, 0, 'g', { bold: true })

  const [row] = read(c.view())
  t.is(
    row
      .slice(0, 5)
      .map((cell) => cell.on)
      .join('|'),
    'bold|faint|bold italic underline|reverse strikethrough|'
  )
  t.is(row[5].on, '', 'nothing is left on over a blank cell')
  t.is(row[7].on, '', 'least of all an underline, which would show')
  t.is(row[11].on, '', 'nor over the picture')
  t.is(shown(row[11]), `▀ ${RED} on ${NONE}`)
})

test('canvas: a row is as wide as the canvas, whatever the text holds', (t) => {
  const c = canvas.create({ width: 8, height: 6 })

  c.text(0, 0, '漢字ab')
  t.is(
    read(c.view())[0]
      .map((cell) => cell && cell.glyph)
      .join(),
    '漢,,字,,a,b, , ',
    'a wide glyph takes two cells'
  )

  c.text(5, 1, 'ab漢')
  t.is(style.stripAnsi(c.row(1)), '     ab ', 'and becomes a space where only one is left')

  c.text(0, 2, 'a\nb\tc\x1b[31md\x1b[0m\x07e‍')
  t.is(style.stripAnsi(c.row(2)), 'abcde   ', 'newlines, controls, escapes and joiners are dropped')

  c.text(0, 3, 'éx')
  t.is(read(c.view())[3][0].glyph, 'é', 'an accent stays with its letter')
  t.is(read(c.view())[3][1].glyph, 'x')

  c.text(0, 4, '漢字')
  c.text(1, 4, 'x') // over the right half of the first
  c.text(2, 4, 'y') // and the left half of the second
  t.is(style.stripAnsi(c.row(4)), ' xy     ', 'half a wide glyph never stands alone')

  c.text(-3, 5, 'abcdefghijklmnop')
  t.is(style.stripAnsi(c.row(5)), 'defghijk', 'what falls off either side is dropped')

  t.alike(widths(c.view()), Array(6).fill(8))
})

test('canvas: clip keeps text inside a rect', (t) => {
  const c = canvas.create({ width: 10, height: 3 })
  const clip = { x: 2, y: 1, width: 4, height: 1 }

  c.text(0, 1, 'abcdefghij', {}, clip)
  c.text(0, 0, 'above', {}, clip)
  c.text(0, 2, 'below', {}, clip)
  t.is(style.stripAnsi(c.view()), ['          ', '  cdef    ', '          '].join('\n'))

  c.clear().text(1, 1, '漢字漢', {}, clip) // cells 1-2, 3-4, 5-6: the ends straddle the edges
  t.is(style.stripAnsi(c.row(1)), '   字     ', 'a glyph half outside is a space inside')

  c.clear().text(0, 1, 'abc', {}, { x: 20, y: 1, width: 4, height: 1 })
  c.text(0, 1, '漢', {}, { x: 1, y: 1, width: 0, height: 1 })
  t.is(c.view(), canvas.create({ width: 10, height: 3 }).view(), 'a clip with nothing in it')
})

test('canvas: row() gives a row, or a stretch of one', (t) => {
  const c = canvas.create({ width: 8, height: 1 })
  c.fill(0, 0, 8, 2, GROUND)
  c.text(1, 0, 'a漢b', { fg: WHITE }) // a at 1, 漢 at 2-3, b at 4

  t.is(c.row(0), c.view())
  t.is(style.stripAnsi(c.row(0, 1, 5)), 'a漢b')
  t.is(style.stripAnsi(c.row(0, 3, 5)), ' b', 'starting halfway through a wide glyph')
  t.is(style.stripAnsi(c.row(0, 1, 3)), 'a ', 'or ending there')
  t.is(read(c.row(0, 3, 5))[0][0].bg, GROUND, 'the half shown keeps its ground')
  t.ok(c.row(0, 3, 5).endsWith('\x1b[0m'), 'and a stretch is as self-contained as a row')

  t.is(c.row(0, 6, 2), '', 'nothing between')
  t.is(c.row(1), '', 'nothing below')
  t.is(style.width(c.row(0, -4, 99)), 8, 'the ends are brought inside')
})

test('canvas: setSize() and clear() start the picture again', (t) => {
  const c = canvas.create({ width: 3, height: 1 })
  c.fill(0, 0, 3, 2, RED).text(0, 0, 'abc')

  c.clear()
  t.is(c.view(), '   ', 'clear takes the text and the pixels')

  c.clear(BLUE)
  t.is(
    read(c.view())[0].map(shown).join(),
    Array(3).fill(`blank on ${BLUE}`).join(),
    'or leaves a ground'
  )

  const before = c.pixels
  c.setSize(2, 2)
  t.is(c.view(), ['  ', '  '].join('\n'))
  t.is(c.pixels.length, 8)
  t.not(c.pixels, before, 'a new size is a new array of pixels')

  c.setSize(-3, 2.7)
  t.is(c.width, 0)
  t.is(c.height, 2)
})

test('canvas: rgb() and mix()', (t) => {
  t.is(rgb(0x12, 0x34, 0x56), 0x123456)
  t.is(mix(0x000000, 0xffffff, 0.5), 0x808080)
  t.is(mix(RED, BLUE, 0), RED)
  t.is(mix(RED, BLUE, 1), BLUE)
  t.is(mix(RED, BLUE, 7), BLUE, 'a share is kept between none and all')
  t.is(mix(RED, BLUE, -1), RED)
})

test('canvas: joins beside other blocks, cell for cell', (t) => {
  // One picture, 20 cells across — and the same thing made of three pieces: a
  // canvas, an ordinary styled block, and another canvas, joined.
  const paint = (c, offset) => {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < c.width; x++) c.set(x, y, rgb((x + offset) * 12, y * 30, 90))
    }
  }
  const whole = canvas.create({ width: 20, height: 4 })
  paint(whole, 0)
  whole.fill(8, 0, 4, 8, GROUND)
  for (let row = 0; row < 4; row++) whole.text(8, row, 'ab', { fg: WHITE })
  whole.text(14, 2, '漢', { fg: WHITE })

  const left = canvas.create({ width: 8, height: 4 })
  paint(left, 0)
  const right = canvas.create({ width: 8, height: 4 })
  paint(right, 12)
  right.text(2, 2, '漢', { fg: WHITE })
  const middle = style()
    .width(4)
    .foreground('#ffffff')
    .background('#102030')
    .render('ab\nab\nab\nab')

  const joined = style.joinHorizontal(style.position.top, left.view(), middle, right.view())
  t.alike(widths(joined), [20, 20, 20, 20])
  t.alike(
    read(joined).map((row) => row.map(shown)),
    read(whole.view()).map((row) => row.map(shown))
  )
})

test('canvas: the view keeps its shape under anything', (t) => {
  // Text of every awkward kind, at random places with random clips, over random
  // pixels. A row that came out a cell short or long would be trimmed or left
  // ragged by the renderer, with nothing to say so.
  let seed = 42
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed % n
  }
  const pieces = [
    ...['a', 'bc', ' ', '漢', '字', '😀', 'ｗ', 'é', 'é', '́', '​', '‍', '▀', '│', '\t'],
    ...[
      '\n',
      '\r',
      '\x00',
      '\x07',
      '\x7f',
      '\x1b',
      '\x1b[',
      '\x1b[31m',
      '\x1b[0m',
      '\x1b[?25l',
      '𝒳',
      '\ud83d',
      ''
    ]
  ]
  const inks = [
    {},
    { fg: RED },
    { bg: BLUE },
    { bg: NONE, bold: true },
    { underline: true, fg: WHITE }
  ]

  for (let round = 0; round < 300; round++) {
    const width = random(14)
    const height = random(5)
    const c = canvas.create({ width, height })
    for (let step = 0; step < 12; step++) {
      const kind = random(5)
      const color = random(0xffffff)
      if (kind === 0) {
        c.set(random(16) - 1, random(12) - 1, color, random(3) / 2)
      } else if (kind === 1) {
        c.fill(random(16) - 2, random(12) - 2, random(8), random(8), color)
      } else {
        let value = ''
        for (let n = random(8); n > 0; n--) value += pieces[random(pieces.length)]
        const clip = random(2)
          ? { x: random(16) - 2, y: random(7) - 1, width: random(10), height: random(4) }
          : null
        c.text(random(20) - 4, random(7) - 1, value, inks[random(inks.length)], clip)
      }
    }

    // No rows is no text at all; otherwise a line for each, every one `width`.
    const view = c.view()
    const lines = height === 0 ? [] : view.split('\n')
    const sound = height === 0 ? view === '' : lines.length === height
    if (!sound || lines.some((line) => style.width(line) !== width)) {
      t.fail(`a ${width}x${height} canvas made ${JSON.stringify(view)}`)
      return
    }
    for (let line = 0; line < height; line++) {
      const from = random(width + 1)
      const to = from + random(width - from + 1)
      const part = c.row(line, from, to)
      if (style.width(part) !== to - from || /[\x00-\x1a\x1c-\x1f\x7f]/.test(part)) {
        t.fail(
          `cells ${from} to ${to} of ${JSON.stringify(c.row(line))} came out ${JSON.stringify(part)}`
        )
        return
      }
    }
  }
  t.pass('300 canvases, every row and every stretch of one the width it should be')
})

// ── fewer colors ───────────────────────────────────────────────────────────

// The color each pixel is written in, row by row of pixels.
function written(picture) {
  const rows = []
  for (const cells of read(picture.view())) {
    const upper = []
    const lower = []
    for (const cell of cells) {
      if (cell.glyph === ' ') {
        upper.push(cell.bg)
        lower.push(cell.bg)
      } else if (cell.glyph === '▀') {
        upper.push(cell.fg)
        lower.push(cell.bg)
      } else {
        upper.push(cell.bg)
        lower.push(cell.fg)
      }
    }
    rows.push(upper, lower)
  }
  return rows
}

// A channel, as the nearest of `levels` shades.
const nearest = (value, levels) =>
  Math.round((Math.round((value * (levels - 1)) / 255) * 255) / (levels - 1))

test('canvas: colors are written as given, unless fewer are asked for', (t) => {
  const exact = canvas.create({ width: 3, height: 1 }).fill(0, 0, 3, 2, 0x123456)
  t.alike(written(exact)[0], [0x123456, 0x123456, 0x123456], 'every one of the 24 bits')

  const fewer = canvas.create({ width: 3, height: 2, levels: 32 })
  fewer.fill(0, 0, 3, 2, 0x123456).set(0, 0, 0x000000).set(1, 0, 0xffffff)
  const to = rgb(nearest(0x12, 32), nearest(0x34, 32), nearest(0x56, 32))
  t.is(to, 0x103152, 'the nearest of 32 shades a channel')
  t.alike(written(fewer)[0], [0x000000, 0xffffff, to], 'black and white are on a level already')
  t.alike(written(fewer)[1], [to, to, to])
  t.alike(written(fewer)[2], [NONE, NONE, NONE], 'and what is not a color is left alone')
  t.is(fewer.pixel(2, 0), 0x123456, 'the pixels keep what they were given')

  fewer.text(0, 0, 'ab', { fg: 0x123456, bg: 0x654321 }).text(2, 0, 'c', { fg: 0x123456 })
  const [a, , c] = read(fewer.view())[0]
  t.is(a.fg, 0x123456, 'an ink is written as given')
  t.is(a.bg, 0x654321, 'and so is its ground')
  t.is(c.bg, to, 'text with no ground stands on the picture as it is written')

  fewer.levels = 256
  t.is(written(fewer)[1][2], 0x123456, 'and it can be changed back')
})

test('canvas: with fewer colors a shade that drifts stays where it is', (t) => {
  const view = (levels, color) =>
    canvas.create({ width: 6, height: 2, levels }).fill(0, 0, 6, 4, color).view()
  t.not(view(256, 0x808080), view(256, 0x818283), 'a new color is a new picture')
  t.is(view(32, 0x808080), view(32, 0x818283), 'unless both land on the same level')
  t.not(view(32, 0x808080), view(32, 0x909090), 'which a real change does not')
})

test('canvas: a dither keeps the shade between two levels', (t) => {
  // Two levels, the harshest case: every pixel is black or white.
  const share = (color, dither) => {
    const picture = canvas.create({ width: 8, height: 4, levels: 2, dither })
    picture.fill(0, 0, 8, 8, color)
    const pixels = written(picture).flat()
    t.ok(
      pixels.every((c) => c === 0x000000 || c === 0xffffff),
      'only the two'
    )
    t.is(picture.view(), picture.view(), 'and the same ones each time')
    return pixels.filter((c) => c === 0xffffff).length / pixels.length
  }
  t.is(share(0x808080, false), 1, 'undithered, mid grey rounds up everywhere')
  t.is(share(0x404040, false), 0, 'and a darker one down')
  t.is(share(0x808080, true), 0.5, 'dithered, half the pixels of mid grey are white')
  t.is(share(0x404040, true), 0.25, 'and a quarter of a quarter grey')
  t.is(share(0xffffff, true), 1, 'a color on a level is flat')
  t.is(share(0x000000, true), 0)
})

test('canvas: the dither goes by where a pixel is, not by what is asked for', (t) => {
  const picture = canvas.create({ width: 12, height: 3, levels: 4, dither: true })
  for (let x = 0; x < 12; x++) picture.fill(x, 0, 1, 6, rgb(x * 20, 255 - x * 20, 90))
  picture.text(4, 1, 'mid', { fg: WHITE })
  const whole = read(picture.view())
  for (let line = 0; line < 3; line++) {
    t.is(style.width(picture.row(line)), 12)
    const part = read(picture.row(line, 3, 9))[0]
    t.alike(part.map(shown), whole[line].slice(3, 9).map(shown), 'part of row ' + line)
  }
})

test('canvas: a number of levels that makes no sense is taken as one that does', (t) => {
  const at = (levels) =>
    written(canvas.create({ width: 1, height: 1, levels }).fill(0, 0, 1, 2, 0x5a6b7c))[0][0]
  t.is(at(undefined), 0x5a6b7c)
  t.is(at(0), 0x5a6b7c)
  t.is(at(1000), 0x5a6b7c, 'no more than the 256 there are')
  t.is(at(1), 0x000000, 'no fewer than two')
  t.is(at(-5), 0x000000)
  t.is(at(32.9), at(32), 'and a whole number of them')
  t.is(at('many'), 0x5a6b7c)
})
