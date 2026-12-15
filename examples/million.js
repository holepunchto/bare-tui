// A log of a million lines, and two thousand more a second. Type and it is
// filtered as you type; scroll and it stays where you put it; leave it at the
// end and it follows the lines as they arrive.
//
//   bare examples/million.js
//
// Type to filter (a capital letter matches case), ↑ ↓ pgup pgdn home end
// scroll, esc clears the filter, ctrl+c quits.
//
// The scene — the made-up log, the filter and the layout — is ported from
// examples/million.ts in Vercel's tui (https://github.com/vercel-labs/tui),
// Copyright 2026 Vercel, Inc., Apache-2.0. How a list this long stays quick is
// the same there and here, and none of it is particular to a log:
//
//   - Only the rows on screen are made into strings. The model keeps where the
//     window starts, and a frame costs the same at a hundred lines as at a
//     million. A thumb in the last column says where in the list that is.
//   - The list is never copied or joined. `viewport.setContent` wants one
//     string and `list` filters every item on every keystroke, which a million
//     lines can't afford, so the example keeps its own window: see Million.
//   - The filter never finishes inside a keystroke. It tests lines for a few
//     milliseconds on each tick and shows what it has found so far: see Filter.
//   - One Cmd loop, `frame`, does all of it: add the lines that are due, search
//     a little further, draw. Keys only change what the next tick draws.
const { Program, quit, frame, key, style, textinput } = require('..')

// ── the log ────────────────────────────────────────────────────────────────

const START = 1_000_000
const RATE = 2000 // lines a second
const LEVELS = ['INFO ', 'WARN ', 'ERROR']
const SERVICES = ['api', 'web', 'auth', 'jobs', 'edge', 'billing']
const METHODS = ['GET', 'GET', 'GET', 'POST', 'PUT', 'DELETE']
const PATHS = ['/v1/projects', '/v1/deployments', '/v1/teams', '/login', '/v1/domains', '/health']

const pad = (value, digits) => String(value).padStart(digits, '0')

// Lines that only ever get added to, each with its level beside it. They are
// made from a seed, so every run has the same log.
class Log {
  constructor() {
    this.lines = []
    // Each line's level, by the line's index: 0 info, 1 warn, 2 error.
    this.levels = new Uint8Array(1024)
    this._seed = 42
    this._clock = 0
  }

  _random() {
    this._seed = (Math.imul(this._seed, 1664525) + 1013904223) >>> 0
    return this._seed / 4294967296
  }

  add() {
    this._clock += 1 + Math.floor(this._random() * 3)
    const clock = this._clock
    const roll = this._random()
    const level = roll < 0.04 ? 2 : roll < 0.13 ? 1 : 0
    const status = level === 2 ? 500 + Math.floor(this._random() * 4) : level === 1 ? 429 : 200
    const ms =
      level === 0 ? 2 + Math.floor(this._random() * 80) : 200 + Math.floor(this._random() * 4000)
    const time =
      pad(Math.floor(clock / 3_600_000) % 24, 2) +
      ':' +
      pad(Math.floor(clock / 60_000) % 60, 2) +
      ':' +
      pad(Math.floor(clock / 1000) % 60, 2) +
      '.' +
      pad(clock % 1000, 3)
    const service = SERVICES[Math.floor(this._random() * SERVICES.length)]
    const method = METHODS[Math.floor(this._random() * METHODS.length)]
    const path = PATHS[Math.floor(this._random() * PATHS.length)]
    const id = Math.floor(this._random() * 0xffffff).toString(16)

    if (this.lines.length === this.levels.length) {
      const grown = new Uint8Array(this.levels.length * 2)
      grown.set(this.levels)
      this.levels = grown
    }
    this.levels[this.lines.length] = level
    this.lines.push(
      `${time} ${LEVELS[level]} ${service.padEnd(7)} ${method.padEnd(6)} ${path}/${id} ${status} ${ms}ms`
    )
  }
}

// ── the filter ─────────────────────────────────────────────────────────────

// Lines tested between looks at the clock.
const BATCH = 1024
// How many characters a query may match at one place before the search goes on
// with a failure table. That many is rare, so a usual query scans plainly.
const RESUME = 24

// A query with a capital letter matches case. Any other ignores it.
function matchesCase(query) {
  for (let index = 0; index < query.length; index++) {
    const code = query.charCodeAt(index)
    if (code >= 0x41 && code <= 0x5a) return true
  }
  return false
}

// The last query that needed a failure table, and the table: a filter tests
// line after line with one query, so only the first line builds it.
let failureQuery = ''
let failureTable = new Int32Array(0)

// Where a mismatch after `index` characters of `query` goes on from: the
// longest border of that much of it.
function failureOf(query) {
  if (query === failureQuery) return failureTable
  const table = new Int32Array(query.length)
  for (let index = 1, length = 0; index < query.length; index++) {
    const code = query.charCodeAt(index)
    while (length > 0 && code !== query.charCodeAt(length)) length = table[length - 1]
    if (code === query.charCodeAt(length)) length++
    table[index] = length
  }
  failureQuery = query
  failureTable = table
  return table
}

// The same search as findMatch's, from `at`, keeping what has matched so far
// rather than testing it again.
function resumeMatch(value, query, at) {
  const table = failureOf(query)
  const length = query.length
  let matched = 0
  for (; at < value.length; at++) {
    let code = value.charCodeAt(at)
    if (code >= 0x41 && code <= 0x5a) code += 0x20
    while (matched > 0 && code !== query.charCodeAt(matched)) matched = table[matched - 1]
    if (code === query.charCodeAt(matched) && ++matched === length) return at - length + 1
  }
  return -1
}

// Where `query` is first found in `value` at or after `from`, or -1. Without a
// capital letter it ignores the case of ASCII letters; with one, it matches
// exactly. A query that keeps matching a long way at every position goes on
// with a failure table, so the worst line and query still take time in
// proportion to their lengths and not to the product of them.
function findMatch(value, query, from = 0) {
  if (!query) return -1
  if (matchesCase(query)) return value.indexOf(query, from)
  const length = query.length
  const first = query.charCodeAt(0)
  const last = value.length - length
  const window = length < RESUME ? length : RESUME
  for (let at = Math.max(0, from); at <= last; at++) {
    let code = value.charCodeAt(at)
    if (code >= 0x41 && code <= 0x5a) code += 0x20
    if (code !== first) continue
    let index = 1
    while (index < window) {
      let next = value.charCodeAt(at + index)
      if (next >= 0x41 && next <= 0x5a) next += 0x20
      if (next !== query.charCodeAt(index)) break
      index++
    }
    if (index === length) return at
    if (index === window) return resumeMatch(value, query, at)
  }
  return -1
}

// The lines of a list that match a query, found a few milliseconds at a time
// so that typing never waits on a long list: call update() on every tick with
// the list and the query, and draw the matches found so far.
//
// The list is taken to be one that only grows, as a log does. Lines added
// since the last update are all that is tested, and a query that adds to the
// last one tests only the lines that matched it. An empty query matches every
// line, and costs nothing.
class Filter {
  constructor() {
    this.count = 0 // how many lines match, so far
    this.scanned = 0 // how many of the list's lines have been tested
    this.done = true // whether all of them have
    this.query = ''
    this._all = true
    this._found = new Int32Array(1024)
    // The last query's matches, to test again for a query that adds to it.
    this._candidates = new Int32Array(1024)
    this._candidateCount = 0
    this._candidateAt = 0
  }

  // The index in the list of the `index`th match.
  at(index) {
    return this._all ? index : this._found[index]
  }

  // Tests lines for up to `budget` milliseconds. Returns whether the matches
  // changed.
  update(lines, query, budget = 4) {
    const before = this.count
    const retargeted = query !== this.query
    if (retargeted) this._retarget(query)
    if (lines.length < this.scanned) this._restart()
    if (this._all) {
      const changed = retargeted || this.count !== lines.length
      this.count = lines.length
      this.scanned = lines.length
      this.done = true
      return changed
    }

    const deadline = Date.now() + budget
    let work = 0
    while (this._candidateAt < this._candidateCount) {
      const index = this._candidates[this._candidateAt++]
      if (findMatch(lines[index], this.query) >= 0) this._push(index)
      if (++work % BATCH === 0 && Date.now() >= deadline) {
        this.done = false
        return true
      }
    }
    while (this.scanned < lines.length) {
      const index = this.scanned++
      if (findMatch(lines[index], this.query) >= 0) this._push(index)
      if (++work % BATCH === 0 && Date.now() >= deadline) {
        this.done = false
        return true
      }
    }
    this.done = true
    return retargeted || this.count !== before
  }

  _push(index) {
    if (this.count === this._found.length) {
      const grown = new Int32Array(this._found.length * 2)
      grown.set(this._found)
      this._found = grown
    }
    this._found[this.count++] = index
  }

  _restart() {
    this.count = 0
    this.scanned = 0
    this._candidateCount = 0
    this._candidateAt = 0
  }

  _retarget(query) {
    const narrows =
      !this._all &&
      this.query !== '' &&
      query.includes(this.query) &&
      matchesCase(query) === matchesCase(this.query)
    this.query = query
    this._all = query === ''
    if (!narrows) {
      this._restart()
      return
    }
    // What matched, and what is left of the candidates being tested, are all
    // that can match now. Both are in the list's order, and stay in it.
    const left = this._candidateCount - this._candidateAt
    const size = this.count + left
    if (this._candidates.length < size) {
      const room = new Int32Array(Math.max(1024, size * 2))
      room.set(this._found.subarray(0, this.count))
      room.set(this._candidates.subarray(this._candidateAt, this._candidateCount), this.count)
      this._candidates = room
    } else {
      this._candidates.copyWithin(this.count, this._candidateAt, this._candidateCount)
      this._candidates.set(this._found.subarray(0, this.count))
    }
    this._candidateCount = size
    this._candidateAt = 0
    this.count = 0
  }
}

// ── a row ──────────────────────────────────────────────────────────────────

const LEVEL = [null, style().foreground('yellow'), style().foreground('red').bold(true)]
const MATCH = style().foreground('black').background('yellow')
const MUTED = style().faint(true)
const PROMPT = style().foreground('cyan').bold(true).render('❯')
const PLACEHOLDER = 'Filter a million lines · a capital letter matches case'
const HINT = '↑↓ pgup pgdn home end · esc clear · ctrl+c quit'
const THUMB = '┃'

// As much of a line as fits in `width` cells, as plain text: a log line has no
// styling of its own, so it can be cut here and styled after. (A real log's
// lines want their control characters taken out first.)
function fit(line, width) {
  if (line.length <= width && style.width(line) <= width) return line
  return style.truncate(line, width)
}

// One line of the log as a row: in its level's color, each match of the query
// picked out, cut to the width. Each piece is styled and closed on its own, so
// nothing has to be carried across them.
function paint(line, query, level, width) {
  const shown = fit(line, width)
  const base = LEVEL[level]
  const plain = (text) => (base ? base.render(text) : text)
  let start = findMatch(line, query)
  if (start < 0 || start >= shown.length) return plain(shown)

  let out = ''
  let at = 0
  while (start >= 0 && start < shown.length) {
    // A match the edge cuts through is picked out as far as it shows.
    const end = Math.min(start + query.length, shown.length)
    if (start > at) out += plain(shown.slice(at, start))
    out += MATCH.render(shown.slice(start, end))
    at = end
    start = findMatch(line, query, start + query.length)
  }
  return at < shown.length ? out + plain(shown.slice(at)) : out
}

// 1234567 as 1,234,567.
function commas(value) {
  const digits = String(value)
  let out = ''
  for (let index = 0; index < digits.length; index++) {
    if (index > 0 && (digits.length - index) % 3 === 0) out += ','
    out += digits[index]
  }
  return out
}

// Text cut to `width` cells, with an ellipsis where it was cut.
function ellipsis(text, width) {
  if (style.width(text) <= width) return text
  return width < 1 ? '' : style.truncate(text, width - 1) + '…'
}

// ── the app ────────────────────────────────────────────────────────────────

const FPS = 60
// The most time one tick may stand for: after a suspend, or a stopped process,
// the log picks up where it was rather than adding all it missed at once.
const STEP = 100
// Milliseconds of searching a tick. A tick is 16 of them.
const BUDGET = 6

class Million {
  constructor(opts = {}) {
    const start = opts.start ?? START
    this.rate = opts.rate ?? RATE

    this.log = new Log()
    const began = Date.now()
    for (let index = 0; index < start; index++) this.log.add()
    this.made = Date.now() - began
    this.start = start

    this.filter = new Filter()
    this.input = textinput.create({ placeholder: PLACEHOLDER }).focus()
    this.query = ''

    // The window: which match is on its first row, and whether it is being
    // kept at the end as lines arrive.
    this.offset = 0
    this.follow = true
    this.rows = 0

    this.width = 0
    this.height = 0
    this.last = null // when the last tick was
    this.owed = 0 // lines due but not yet added: the fraction a tick leaves
    this.fps = 0
    this._frames = 0
    this._since = null
    // The screen, as update() last left it.
    this.frame = ''
  }

  init() {
    return this._tick()
  }

  _tick() {
    return frame(FPS, (date) => ({ type: 'million.tick', at: date.getTime() }))
  }

  update(msg) {
    if (key.matches(msg, 'ctrl+c')) return [this, quit]

    if (msg.type === 'resize') {
      this.width = msg.width
      this.height = msg.height
      this._layout()
      this._draw()
      return [this, null]
    }

    if (msg.type === 'million.tick') {
      const delta = this.last === null ? 0 : Math.max(0, Math.min(STEP, msg.at - this.last))
      this.last = msg.at
      this.owed += (this.rate * delta) / 1000
      while (this.owed >= 1) {
        this.log.add()
        this.owed--
      }
      this.filter.update(this.log.lines, this.query, BUDGET)
      this._count(msg.at)
      this._draw()
      return [this, this._tick()]
    }

    // Keys only say what is wanted. The next tick, a sixtieth of a second
    // away at most, searches for it and draws it.
    if (msg.type !== 'key') return [this, null]
    if (key.matches(msg, 'esc')) {
      this.input.reset()
    } else if (key.matches(msg, 'up')) {
      this._scroll(-1)
    } else if (key.matches(msg, 'down')) {
      this._scroll(1)
    } else if (key.matches(msg, 'pageup')) {
      this._scroll(-Math.max(1, this.rows - 1))
    } else if (key.matches(msg, 'pagedown')) {
      this._scroll(Math.max(1, this.rows - 1))
    } else if (key.matches(msg, 'home')) {
      this._scroll(-Infinity)
    } else if (key.matches(msg, 'end')) {
      this._scroll(Infinity)
    } else {
      // Everything else is the filter's: letters are typed, not bound.
      const [input] = this.input.update(msg)
      this.input = input
    }
    this.query = this.input.value
    return [this, null]
  }

  // Moves the window. At the end it follows the lines as they arrive; anywhere
  // else it stays on the rows it shows.
  _scroll(by) {
    const end = Math.max(0, this.filter.count - this.rows)
    const from = this.follow ? end : Math.min(this.offset, end)
    this.offset = Math.max(0, Math.min(end, from + by))
    this.follow = this.offset >= end
  }

  // Ticks in the last second. Each is drawn, so these are the frames too.
  _count(now) {
    if (this._since === null) {
      this._since = now
      return
    }
    this._frames++
    if (now - this._since >= 1000) {
      this.fps = Math.round((this._frames * 1000) / (now - this._since))
      this._frames = 0
      this._since = now
    }
  }

  // The rows the log gets are what the lines above and below it leave. Those
  // are measured, not counted, so adding one to either can't push the footer
  // off the screen.
  _layout() {
    const chrome = style.height(this._header()) + style.height(this._footer())
    this.rows = Math.max(0, this.height - chrome)
  }

  _header() {
    const field = style.truncate(PROMPT + ' ' + this.input.view(), this.width)
    return field + '\n' + MUTED.render('─'.repeat(Math.max(0, this.width)))
  }

  _footer() {
    const { filter } = this
    const lines = this.log.lines.length
    const searching = filter.done
      ? ''
      : ` · searching ${Math.floor((filter.scanned * 100) / Math.max(1, lines))}%`
    const first = this.start === 1_000_000 ? 'million' : commas(this.start)
    const status = filter.query
      ? `${commas(filter.count)} of ${commas(lines)} lines${searching}`
      : `${commas(lines)} lines, the first ${first} made in ${this.made} ms`
    // The rate counts the frames of the last second: until one has passed, there is none.
    const rate = this.fps ? ` · ${Math.min(FPS, this.fps)} fps` : ''

    // The keys keep their place at the right. The status gives way to them.
    const hint = style.width(HINT)
    const room = this.width - hint - 2
    if (room < 0) return MUTED.render(style.truncate(HINT, this.width))
    const told = ellipsis(status + rate, room)
    const gap = this.width - hint - style.width(told)
    return MUTED.render(told + ' '.repeat(gap) + HINT)
  }

  // Makes the screen for the state as it stands. The only lines read are the
  // ones the window is over.
  _draw() {
    const { filter, log } = this
    const end = Math.max(0, filter.count - this.rows)
    if (this.follow || this.offset >= end) {
      this.offset = end
      this.follow = true
    }

    // Where the window is in the list: a thumb in the last column, as tall as
    // the share of the list in view and no shorter than a row, when there is
    // more than fits. The lines give it that column.
    const bar = filter.count > this.rows && this.width >= 2
    const across = bar ? this.width - 1 : this.width
    const thumb = bar ? Math.max(1, Math.round((this.rows * this.rows) / filter.count)) : 0
    const top = bar ? Math.round(((this.rows - thumb) * this.offset) / end) : 0

    const out = [this._header()]
    for (let row = 0; row < this.rows; row++) {
      const at = this.offset + row
      let line = '' // short of lines, the row is still there, empty
      if (at < filter.count) {
        const index = filter.at(at)
        line = paint(log.lines[index], filter.query, log.levels[index], across)
      }
      // Only the thumb's rows are padded out to it.
      if (row >= top && row < top + thumb) {
        line += ' '.repeat(across - style.width(line)) + THUMB
      }
      out.push(line)
    }
    out.push(this._footer())
    this.frame = out.join('\n')
  }

  // Only returns what update() left: nothing is made here.
  view() {
    return this.frame
  }
}

module.exports = { Million, Log, Filter, findMatch }

// `cells`: a log that scrolls changes every row, but a row is mostly the same
// columns of the same things, and scrolled up only the count in the footer
// moves. By cell that is 3KB a frame for 4KB, and 0.03KB for 0.24KB.
if (require.main === module) new Program(new Million(), { cells: true }).run()
