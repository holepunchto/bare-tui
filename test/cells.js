// The renderer's cell diff (`cells: true`): a changed row rewritten a cell at a
// time rather than whole.
//
// What matters is the screen, not the bytes, so most of this plays the
// renderer's output into a small terminal (helpers/screen.js) and compares what
// is left showing with the frame drawn from scratch.
const { test } = require('brittle')
const Renderer = require('../renderer')
const ansi = require('../ansi')
const cells = require('../cells')
const canvas = require('../components/canvas')
const { style, charWidth } = require('../style')
const { Screen, differ } = require('./helpers/screen')

const RESET = ansi.modifierReset
const sync = (s) => ansi.beginSync + s + ansi.endSync

function capture() {
  let text = ''
  return {
    write(data) {
      text += data
    },
    take() {
      const was = text
      text = ''
      return was
    }
  }
}

// A renderer writing to a screen, with the bytes it wrote counted.
function terminal(width, height, opts) {
  const screen = new Screen(width, height)
  const sink = {
    bytes: 0,
    write(data) {
      sink.bytes += Buffer.byteLength(data)
      screen.feed(data)
    }
  }
  const renderer = new Renderer(sink, { altScreen: false, ...opts })
  renderer.resize(width, height)
  return { screen, renderer, sink }
}

// The frame drawn on a blank screen, each row on its own: what any way of
// getting it there has to end up showing.
function drawn(view, width, height) {
  const screen = new Screen(width, height)
  const lines = view.split('\n').slice(0, height)
  lines.forEach((line, i) => {
    if (style.width(line) > width) line = style.truncate(line, width)
    screen.feed(ansi.cursorTo(i, 0) + line + RESET)
  })
  return screen
}

// A random number generator that gives the same numbers every run.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── reading a line into cells ──────────────────────────────────────────────

const read = (line, width = 12) => {
  const row = new cells.Row(width)
  return cells.parse(line, row) ? row : null
}

test('cells: a plain line is its letters, then blanks to the edge', (t) => {
  const row = read('héllo ─▀●', 12)
  t.is(String.fromCharCode(...row.glyph), 'héllo ─▀●   ')
  t.ok(
    row.fg.every((c) => c === cells.DEFAULT),
    'no color'
  )
  t.ok(
    row.bg.every((c) => c === cells.DEFAULT),
    'no ground'
  )
  t.ok(
    row.attrs.every((a) => a === 0),
    'no attributes'
  )
})

test('cells: what runs past the edge is dropped', (t) => {
  const row = read('abcdefgh', 5)
  t.is(String.fromCharCode(...row.glyph), 'abcde')
})

test('cells: every color and attribute style writes is read back', (t) => {
  const line =
    style().foreground('red').render('a') +
    style().foreground('brightcyan').background('blue').render('b') +
    style().foreground(200).background(17).render('c') +
    style().foreground('#102030').background('#fff').render('d') +
    style().bold().italic().underline().render('e') +
    style().faint().reverse().strikethrough().render('f') +
    'g'
  const row = read(line)
  t.alike(
    [...row.fg.slice(0, 7)],
    [
      cells.NAMED + 1,
      cells.NAMED + 14,
      cells.INDEXED + 200,
      0x102030,
      cells.DEFAULT,
      cells.DEFAULT,
      cells.DEFAULT
    ]
  )
  t.alike(
    [...row.bg.slice(0, 7)],
    [
      cells.DEFAULT,
      cells.NAMED + 4,
      cells.INDEXED + 17,
      0xffffff,
      cells.DEFAULT,
      cells.DEFAULT,
      cells.DEFAULT
    ]
  )
  t.alike([...row.attrs.slice(0, 7)], [0, 0, 0, 0, 1 | 4 | 8, 2 | 16 | 32, 0])
})

test('cells: the SGR that selects a color is the one it was read from', (t) => {
  for (const sgr of ['31', '97', '39', '38;5;0', '38;5;255', '38;2;1;20;255']) {
    const row = read('\x1b[' + sgr + 'mx')
    t.is(cells.color(row.fg[0], 30), sgr, sgr)
  }
  for (const sgr of ['41', '107', '49', '48;5;7', '48;2;0;0;0']) {
    const row = read('\x1b[' + sgr + 'mx')
    t.is(cells.color(row.bg[0], 40), sgr, sgr)
  }
})

test('cells: a blank keeps only what shows on it', (t) => {
  const plain = read('\x1b[1;3;31m \x1b[0m')
  t.is(plain.fg[0], cells.DEFAULT, 'a bold red space is a space')
  t.is(plain.attrs[0], 0)

  const lined = read('\x1b[4;31m \x1b[0m')
  t.is(lined.fg[0], cells.NAMED + 1, 'an underlined one shows its color')
  t.is(lined.attrs[0], 8)

  const ground = read('\x1b[41m \x1b[0m')
  t.is(ground.bg[0], cells.NAMED + 1, 'and a ground always shows')
})

test('cells: odd but legal SGR is understood', (t) => {
  t.is(read('\x1b[31mx\x1b[my').fg[1], cells.DEFAULT, 'no parameter is a reset')
  t.is(read('\x1b[31;mxy').fg[0], cells.DEFAULT, 'so is an empty one')
  t.is(read('\x1b[1;31;44mx').attrs[0], 1, 'several at once')
  t.is(read('\x1b[1m\x1b[2m\x1b[22mx').attrs[0], 0, '22 ends bold and faint')
  t.is(read('\x1b[31m\x1b[39mx').fg[0], cells.DEFAULT, '39 is the default color')
})

test('cells: a line it cannot vouch for is refused', (t) => {
  const refused = {
    'a wide glyph': '日本',
    'an emoji': 'ok 🙂',
    'a symbol terminals draw wide': 'done ✅',
    'a combining mark': 'é',
    'a zero-width joiner': 'a‍b',
    'a tab': 'a\tb',
    'a carriage return': 'a\rb',
    'a cursor move': 'a\x1b[5Cb',
    'an erase': 'a\x1b[K',
    'a private mode': '\x1b[?25l',
    'a hyperlink': '\x1b]8;;http://example.com\x1b\\link\x1b]8;;\x1b\\',
    'a colon in SGR': '\x1b[4:3mx',
    'blink, which style never writes': '\x1b[5mx',
    'a color with parts missing': '\x1b[38;5mx',
    'a color out of range': '\x1b[38;5;256mx',
    'an rgb color out of range': '\x1b[38;2;256;0;0mx',
    'a number too long to be a code': '\x1b[4294967297mx',
    'an escape that ends early': 'x\x1b[31',
    'a bare escape': 'x\x1b'
  }
  for (const [what, line] of Object.entries(refused)) t.is(read(line, 40), null, what)
})

test('cells: a color cut short reads nothing from the sequence before it', (t) => {
  // The parameters are read into one shared array, so a short sequence must
  // not find the last one's numbers lying past its own.
  t.ok(read('\x1b[38;5;200mx'))
  t.is(read('\x1b[38mx'), null)
  t.ok(read('\x1b[38;2;1;2;3mx'))
  t.is(read('\x1b[48;2mx'), null)
})

test('cells: certain means one cell, and no more than that', (t) => {
  let count = 0
  for (let code = 0; code < 0x10000; code++) {
    if (!cells.certain(code)) continue
    count++
    if (charWidth(code) !== 1) t.fail('U+' + code.toString(16) + ' is not one cell')
  }
  t.ok(count > 1500, count + ' characters can be placed by cell')
  for (const ch of 'aé─│▀▄█░●◆▲←→…·×⠋') t.ok(cells.certain(ch.charCodeAt(0)), ch)
  // Drawn two cells wide by terminals, whatever charWidth says of them.
  for (const code of [0x231a, 0x23e9, 0x25fd, 0x2614, 0x26a1, 0x2705, 0x2728, 0x2b50]) {
    t.absent(cells.certain(code), 'U+' + code.toString(16))
  }
  for (const code of [0x00, 0x1b, 0x7f, 0x9b, 0xad, 0x300, 0x200b, 0xfe0f, 0x3042, 0xd83d]) {
    t.absent(cells.certain(code), 'U+' + code.toString(16))
  }
})

// ── what the renderer writes ───────────────────────────────────────────────

test('cells: off by default, and a changed row is then rewritten whole', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false })
  r.resize(20, 3)
  r.render('n=0')
  out.take()
  r.render('n=20')
  t.is(out.take(), sync(ansi.cursorTo(0, 0) + ansi.eraseLineEnd + 'n=20'))
})

test('cells: only the cells that changed are written', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.resize(20, 3)

  r.render('n=0\nsame')
  out.take()

  r.render('n=20\nsame')
  t.is(out.take(), sync(ansi.cursorTo(0, 2) + '20'), 'two cells, at their column')

  r.render('n=7\nsame')
  t.is(out.take(), sync(ansi.cursorTo(0, 2) + '7' + ansi.eraseLineEnd), 'a shorter row is erased')

  r.render('n=7  ok\nsame')
  t.is(out.take(), sync(ansi.cursorTo(0, 5) + 'ok'), 'blanks already there are skipped')

  r.render('n=8  ok\nsame!')
  t.is(out.take(), sync(ansi.cursorTo(0, 2) + '8' + ansi.cursorTo(1, 4) + '!'), 'row by row')
})

test('cells: a few unchanged cells between changes are written, more are stepped over', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.resize(40, 2)

  r.render('a123b')
  out.take()
  r.render('c123d')
  t.is(out.take(), sync(ansi.cursorTo(0, 0) + 'c123d'), 'three letters are cheaper than a move')

  r.render('c1234567d')
  out.take()
  r.render('e1234567f')
  t.is(out.take(), sync(ansi.cursorTo(0, 0) + 'e\x1b[7Cf'), 'seven are not')

  r.render('e▀▀f')
  out.take()
  r.render('g▀▀h')
  t.is(
    out.take(),
    sync(ansi.cursorTo(0, 0) + 'g\x1b[2Ch'),
    'nor two half blocks, at three bytes each'
  )
})

test('cells: colors are set for the cells written and put back after', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.resize(30, 2)
  const red = style().foreground('red')
  const green = style().foreground('green').bold()

  r.render(red.render('error') + ' 1')
  out.take()

  r.render(red.render('error') + ' 2')
  t.is(out.take(), sync(ansi.cursorTo(0, 6) + '2'), 'a plain cell needs no color')

  r.render(green.render('error') + ' 2')
  t.is(
    out.take(),
    sync(ansi.cursorTo(0, 0) + '\x1b[1;32merror' + RESET),
    'one sequence for the lot, and a reset'
  )

  r.render(green.render('errors') + '2')
  t.is(
    out.take(),
    sync(ansi.cursorTo(0, 5) + '\x1b[1;32ms' + RESET),
    'the pen starts plain each row'
  )
})

test('cells: the same picture said another way writes nothing', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.resize(30, 2)
  r.render('\x1b[31mab\x1b[0m  ')
  out.take()
  r.render('\x1b[31ma\x1b[0m\x1b[31mb\x1b[39m')
  t.is(out.take(), '', 'not even the markers')
})

test('cells: a row it cannot read is rewritten whole, and so is the one after', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.resize(30, 2)
  const whole = (line) => sync(ansi.cursorTo(0, 0) + ansi.eraseLineEnd + line)

  r.render('status ok')
  out.take()
  r.render('status ✅')
  t.is(out.take(), whole('status ✅'), 'to it')
  r.render('status ✅ 2')
  t.is(out.take(), whole('status ✅ 2'), 'on it')
  r.render('status ok')
  t.is(out.take(), whole('status ok'), 'and from it: what is under the cursor is not known')
  r.render('status no')
  t.is(out.take(), sync(ansi.cursorTo(0, 7) + 'no'), 'then by cell again')
})

test('cells: a row that leaves a color on is closed', (t) => {
  // Otherwise the next erase would take that ground with it.
  const { screen, renderer } = terminal(12, 3, { cells: true })
  const view = '\x1b[41mred\nplain\n\x1b[1;4mbold'
  renderer.render(view)
  t.is(differ(screen, drawn(view, 12, 3)), null, 'a full repaint')

  const next = '\x1b[44mblue!\nplainer\n\x1b[1;4mbold'
  renderer.render(next)
  t.is(differ(screen, drawn(next, 12, 3)), null, 'and a diff')
  t.alike(screen.text(), ['blue!', 'plainer', 'bold'])
})

test('cells: without a known width there is nothing to address', (t) => {
  const out = capture()
  const r = new Renderer(out, { altScreen: false, cells: true })
  r.render('n=0')
  out.take()
  r.render('n=20')
  t.is(out.take(), sync(ansi.cursorTo(0, 0) + ansi.eraseLineEnd + 'n=20'))
})

// ── the same screen, however it got there ──────────────────────────────────

const WORDS = [
  'ok',
  'error',
  'p99',
  '12ms',
  '─────',
  '│',
  '▀▄█',
  '●',
  '→',
  'São',
  '…',
  '1,024',
  '·'
]
const ODD = ['日本語', '🙂', '✅', 'é', '한', '⚡']
const COLORS = ['red', 'green', 'brightblue', 'default', 3, 200, 17, '#102030', '#ff8800', '#fff']
const PALETTE = [canvas.NONE, 0x000000, 0x52a8ff, 0xffd27a, 0x0a0a0a]

// A row as a list of pieces, so it can change a little as a real one does.
function makeRow(rand, width, kinds) {
  const pick = (list) => list[Math.floor(rand() * list.length)]
  const kind = pick(kinds)

  if (kind === 'picture') {
    const picture = canvas.create({ width, height: 1 })
    for (let i = 0; i < width * 2; i++) picture.pixels[i] = pick(PALETTE)
    if (rand() < 0.5) {
      picture.text(Math.floor(rand() * width), 0, pick(WORDS), {
        fg: 0xffffff,
        bold: rand() < 0.5,
        underline: rand() < 0.2,
        bg: rand() < 0.5 ? undefined : pick(PALETTE)
      })
    }
    return {
      kind,
      picture,
      render: () => picture.row(0),
      change() {
        for (let n = 1 + Math.floor(rand() * 4); n > 0; n--) {
          picture.pixels[Math.floor(rand() * width * 2)] = pick(PALETTE)
        }
        if (rand() < 0.3) picture.text(Math.floor(rand() * width), 0, pick(WORDS), { fg: 0xffd27a })
      }
    }
  }

  const piece = () => {
    const made = { text: pick(WORDS), fg: null, bg: null, attrs: [] }
    if (kind === 'odd' && rand() < 0.5) made.text = pick(ODD)
    if (kind !== 'plain') {
      if (rand() < 0.6) made.fg = pick(COLORS)
      if (rand() < 0.3) made.bg = pick(COLORS)
      for (const attr of ['bold', 'faint', 'italic', 'underline', 'reverse', 'strikethrough']) {
        if (rand() < 0.12) made.attrs.push(attr)
      }
      if (rand() < 0.2) made.pad = 2 + Math.floor(rand() * 8)
    }
    return made
  }
  const pieces = []
  // Sometimes more than fits, to be cut at the edge.
  for (let n = Math.floor(rand() * (width / 3)); n > 0; n--) pieces.push(piece())

  const show = (made) => {
    let s = style()
    if (made.fg !== null) s = s.foreground(made.fg)
    if (made.bg !== null) s = s.background(made.bg)
    for (const attr of made.attrs) s = s[attr]()
    if (made.pad) s = s.width(made.pad)
    return s.render(made.text)
  }
  return {
    kind,
    render: () => {
      let line = pieces.map(show).join(' ')
      if (kind === 'open' && pieces.length) line += '\x1b[1;4;45m' + pieces[0].text
      return line
    },
    change() {
      const roll = rand()
      if (roll < 0.15 || pieces.length === 0) pieces.push(piece())
      else if (roll < 0.3) pieces.pop()
      else if (roll < 0.7) pieces[Math.floor(rand() * pieces.length)].text = pick(WORDS)
      else pieces[Math.floor(rand() * pieces.length)] = piece()
    }
  }
}

// Plays a few hundred frames through renderers of each kind and checks, after
// every one, that each screen shows that frame and nothing else.
function play(t, seed, kinds, paths) {
  const rand = random(seed)
  let width = 10 + Math.floor(rand() * 50)
  let height = 3 + Math.floor(rand() * 10)
  const terminals = paths.map((opts) => terminal(width, height, opts))
  let rows = []
  for (let n = Math.floor(rand() * (height + 3)); n > 0; n--) rows.push(makeRow(rand, width, kinds))

  for (let step = 0; step < 250; step++) {
    const roll = rand()
    if (roll < 0.03) {
      // A new size: what was on the screen is debris until it is repainted.
      width = 10 + Math.floor(rand() * 50)
      height = 3 + Math.floor(rand() * 10)
      for (const { screen, renderer } of terminals) {
        screen.resize(width, height, '#')
        renderer.resize(width, height)
      }
      rows = rows.map(() => makeRow(rand, width, kinds))
    } else if (roll < 0.06) {
      for (const { screen, renderer } of terminals) {
        screen.resize(width, height, '#')
        renderer.clear()
      }
    } else if (roll < 0.12) {
      rows.push(makeRow(rand, width, kinds))
    } else if (roll < 0.18) {
      rows.pop()
    } else if (roll < 0.28 && rows.length) {
      // Another kind of row altogether, where one was.
      rows[Math.floor(rand() * rows.length)] = makeRow(rand, width, kinds)
    } else {
      for (let n = 1 + Math.floor(rand() * 3); n > 0 && rows.length; n--) {
        rows[Math.floor(rand() * rows.length)].change()
      }
    }

    const view = rows.map((row) => row.render()).join('\n')
    const want = drawn(view, width, height)
    for (const { screen, renderer } of terminals) {
      renderer.render(view)
      const wrong = differ(screen, want)
      if (wrong) {
        const how = renderer.cells ? 'by cell' : 'by row'
        t.fail(`seed ${seed}, frame ${step}, ${how}: ${JSON.stringify(wrong)}`)
        return terminals
      }
    }
  }
  return terminals
}

test('cells: by cell or by row, the screen is the frame', (t) => {
  let byRow = 0
  let byCell = 0
  for (let seed = 1; seed <= 40; seed++) {
    const [rows, cells] = play(
      t,
      seed,
      ['plain', 'styled', 'styled', 'picture', 'odd'],
      [{}, { cells: true }]
    )
    byRow += rows.sink.bytes
    byCell += cells.sink.bytes
  }
  t.ok(byCell < byRow, `and it took ${byCell} bytes by cell, ${byRow} by row`)
})

test('cells: rows that leave the pen colored still come out right by cell', (t) => {
  // By row these bleed into whatever is written next, as they always have, so
  // only the cell path is held to the frame here.
  for (let seed = 101; seed <= 130; seed++) {
    play(t, seed, ['plain', 'styled', 'picture', 'odd', 'open', 'open'], [{ cells: true }])
  }
  t.pass()
})

test('cells: a picture that moves a little is written a little', (t) => {
  const width = 60
  const height = 20
  const picture = canvas.create({ width, height })
  const [rows, byCell] = [terminal(width, height, {}), terminal(width, height, { cells: true })]

  const frame = (n) => {
    picture.clear()
    picture.fill(0, 0, width, height * 2, 0x0a0a0a)
    picture.fill(n % width, 0, 2, height * 2, 0x52a8ff) // a bar, top to bottom
    picture.text(2, 1, 'frame ' + n, { fg: 0xffffff })
    return picture.view()
  }
  for (const { renderer } of [rows, byCell]) renderer.render(frame(0))
  rows.sink.bytes = byCell.sink.bytes = 0

  for (let n = 1; n <= 30; n++) {
    const view = frame(n)
    rows.renderer.render(view)
    byCell.renderer.render(view)
    t.is(differ(byCell.screen, rows.screen), null)
  }
  t.ok(
    byCell.sink.bytes * 2 < rows.sink.bytes,
    `${byCell.sink.bytes} bytes by cell, ${rows.sink.bytes} by row`
  )
})
