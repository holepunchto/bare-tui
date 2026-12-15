// A service's dashboard, on numbers it makes up: four metrics, the requests in
// flight, a chart, a week's heat map, the regions and the deployments.
// Everything but the text is drawn a pixel at a time, two to a cell.
//
//   bare examples/service-dashboard.js
//
// Move the pointer over the chart or the heat map, q quits. Wants a truecolor
// terminal. The layout follows the window: two metrics from 60 columns and four
// from 110, the side column from 150, the deployments from 30 rows and the
// requests in flight from 34.
//
// The scene — the drawing, the made-up numbers and the layout — is ported from
// examples/dashboard.ts in Vercel's tui (https://github.com/vercel-labs/tui),
// Copyright 2026 Vercel, Inc., Apache-2.0. What changed is what it's drawn on,
// because bare-tui has no grid of cells to write to:
//
//   - The example keeps its own: a color for every pixel, a layer of glyphs
//     over them with their own colors, and one string per row made from both
//     (see Canvas). The source dithers to 32 levels a channel; this writes the
//     24-bit color as it is.
//   - All of it is state on the model, and the picture is made in update(),
//     once per tick. view() returns the string that left.
//   - The pointer arrives as mouse Msgs (`mouse: 'all'`, for motion with no
//     button held). They only say where it is; the next tick draws it.
//   - The model's tick is the frame clock, so the Program runs with `fps: 0`.
const { Program, quit, key } = require('..')

// ── the canvas ─────────────────────────────────────────────────────────────
//
// Nothing here knows about the dashboard: it is what any picture-with-text
// screen would need.

const CSI = '\x1b['
const RESET = CSI + '0m'
// A color that isn't one: the terminal's own, for a pixel or a glyph's ground.
const NONE = -1
// 0 to 255 as text, so a color costs three lookups rather than three conversions.
const BYTE = Array.from({ length: 256 }, (_, n) => String(n))

function channels(color) {
  return BYTE[color >> 16] + ';' + BYTE[(color >> 8) & 255] + ';' + BYTE[color & 255]
}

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

// A screen of cells, each either two pixels, one above the other, or a glyph
// with a color and a ground of its own.
class Canvas {
  constructor() {
    this.resize(0, 0)
  }

  resize(columns, lines) {
    this.columns = columns
    this.lines = lines
    this.pixels = new Int32Array(columns * lines * 2)
    this.glyph = new Array(columns * lines)
    this.fg = new Int32Array(columns * lines)
    this.bg = new Int32Array(columns * lines)
    this.bold = new Uint8Array(columns * lines)
    this.clear()
  }

  clear() {
    this.pixels.fill(NONE)
    this.glyph.fill('')
  }

  // The color of a pixel, black where nothing has been drawn.
  pixel(x, y) {
    if (x < 0 || y < 0 || x >= this.columns || y >= this.lines * 2) return 0
    const color = this.pixels[y * this.columns + x]
    return color === NONE ? 0 : color
  }

  // Blends a color over a pixel.
  dot(x, y, color, alpha) {
    if (x < 0 || y < 0 || x >= this.columns || y >= this.lines * 2 || alpha <= 0) return
    const at = y * this.columns + x
    this.pixels[at] = alpha >= 1 ? color : mix(this.pixel(x, y), color, alpha)
  }

  block(left, top, right, bottom, color) {
    const columns = this.columns
    for (let y = Math.max(0, top); y < Math.min(this.lines * 2, bottom); y++) {
      for (let x = Math.max(0, left); x < Math.min(columns, right); x++) {
        this.pixels[y * columns + x] = color
      }
    }
  }

  // A glyph at a cell, in place of its pixels. NONE for either color leaves
  // the terminal's.
  put(x, row, glyph, fg, bg, bold = false) {
    x |= 0
    row |= 0
    if (x < 0 || row < 0 || x >= this.columns || row >= this.lines) return
    const at = row * this.columns + x
    this.glyph[at] = glyph
    this.fg[at] = fg
    this.bg[at] = bg
    this.bold[at] = bold ? 1 : 0
  }

  // A glyph on the picture's own color at its cell: a marker, or a hairline.
  mark(x, row, glyph, color) {
    this.put(x, row, glyph, color, this.pixel(x | 0, (row | 0) * 2))
  }

  // One line of text from a cell rightward, in an ink ({ fg, bg, bold }), kept
  // inside `clip` when there is one.
  text(x, row, value, ink, clip = null) {
    if (clip && (row < clip.y || row >= clip.y + clip.rows)) return
    const left = clip ? clip.x : 0
    const right = clip ? clip.x + clip.columns : this.columns
    for (const char of value) {
      if (x >= left && x < right) this.put(x, row, char, ink.fg, ink.bg, ink.bold)
      x++
    }
  }

  // One row as a string. A color is only named when it differs from the one in
  // force, so a run of flat panel costs a byte a cell. Every row starts from
  // the terminal's defaults and ends back at them, because the renderer
  // rewrites rows one at a time, in any order.
  row(line, from = 0, to = this.columns) {
    const columns = this.columns
    const pixels = this.pixels
    const cell = line * columns
    const upper = line * 2 * columns
    const lower = upper + columns
    let out = ''
    let fg = NONE
    let bg = NONE
    let bold = false
    for (let x = from; x < to; x++) {
      let char = this.glyph[cell + x]
      let wantFg = fg
      let wantBg
      let wantBold = bold
      if (char) {
        wantFg = this.fg[cell + x]
        wantBg = this.bg[cell + x]
        wantBold = this.bold[cell + x] === 1
      } else {
        const above = pixels[upper + x]
        const below = pixels[lower + x]
        if (above === below) {
          // One color for the whole cell: a space on that ground says it, and
          // leaves the foreground as it was.
          char = ' '
          wantBg = above
        } else if (above === NONE) {
          char = '▄'
          wantFg = below
          wantBg = NONE
          wantBold = false
        } else {
          char = '▀'
          wantFg = above
          wantBg = below
          wantBold = false
        }
      }
      let sgr = ''
      if (wantBold !== bold) {
        sgr = wantBold ? '1' : '22'
        bold = wantBold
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
    return fg === NONE && bg === NONE && !bold ? out : out + RESET
  }

  rows() {
    const out = new Array(this.lines)
    for (let line = 0; line < this.lines; line++) out[line] = this.row(line)
    return out
  }
}

// Divides a rect into rows or columns with a gap between them: a positive size
// is that many cells, a negative one a share of what's left, and the last share
// takes the rounding.
function split(rect, rows, sizes, gap = 0) {
  const total = rows ? rect.rows : rect.columns
  let fixed = gap * Math.max(0, sizes.length - 1)
  let shares = 0
  for (const size of sizes) {
    if (size >= 0) fixed += size
    else shares -= size
  }
  const left = Math.max(0, total - fixed)
  const out = []
  let at = 0
  let given = 0
  sizes.forEach((size, index) => {
    let length = size >= 0 ? size : Math.floor((left * -size) / Math.max(1, shares))
    if (size < 0) {
      given += length
      if (sizes.slice(index + 1).every((later) => later >= 0)) length += left - given
    }
    length = Math.max(0, Math.min(length, total - at))
    out.push(
      rows
        ? { x: rect.x, y: rect.y + at, columns: rect.columns, rows: length }
        : { x: rect.x + at, y: rect.y, columns: length, rows: rect.rows }
    )
    at += length + gap
  })
  return out
}

// A number that moves to a target over a set time, easing out: `to` says where
// it goes, and `at` where it is at a time. A new target starts again from where
// it is.
class Tween {
  constructor(value, duration) {
    this.value = value
    this.target = value
    this.from = value
    this.duration = duration
    this.started = -1 // -1: it starts at the next time it's asked
    this.moving = false
  }

  to(target) {
    if (target === this.target) return
    this.from = this.value
    this.target = target
    this.moving = true
    this.started = -1
  }

  at(time) {
    if (!this.moving) return this.value
    if (this.started < 0) this.started = time
    const progress = Math.min(1, (time - this.started) / this.duration)
    if (progress >= 1) {
      this.value = this.target
      this.moving = false
      return this.value
    }
    const left = 1 - Math.max(0, progress)
    this.value = this.from + (this.target - this.from) * (1 - left * left * left)
    return this.value
  }
}

// Text cut to at most `columns`, ending in an ellipsis when anything was cut.
function truncate(text, columns) {
  const chars = [...text]
  if (chars.length <= columns) return text
  return columns < 1 ? '' : chars.slice(0, columns - 1).join('') + '…'
}

// ── the scene ──────────────────────────────────────────────────────────────

const TICK = 250
const HISTORY = 256

// Grays for the surfaces and the text, and five accents that each mean one
// thing: blue for traffic, teal for the cache, green for healthy, amber for
// slow or in progress, red for errors.
const PANEL = 0x0a0a0a
const RAISED = 0x1f1f1f
const GRID = 0x1a1a1a
const WHITE = 0xffffff
const TEXT = 0xededed
const MUTED = 0xa1a1a1
const FAINT = 0x6e6e6e
const BLUE = 0x52a8ff
const TEAL = 0x0ac7b4
const GREEN = 0x62c073
const AMBER = 0xffb224
const RED = 0xff6166

// Text is written in an ink: its color, the ground it's on, and its weight.
// The ground is the panel's own color, so a word sits on the picture with no
// seam, and NONE for the header and footer, which have no picture under them.
const ink = (fg, bg = NONE, bold = false) => ({ fg, bg, bold })
const LOOK = {
  plain: ink(TEXT, PANEL),
  bold: ink(WHITE, PANEL, true),
  muted: ink(MUTED, PANEL),
  faint: ink(FAINT, PANEL),
  blue: ink(BLUE, PANEL),
  teal: ink(TEAL, PANEL),
  amber: ink(AMBER, PANEL),
  red: ink(RED, PANEL),
  green: ink(GREEN, PANEL),
  tip: ink(WHITE, RAISED, true),
  tipMuted: ink(MUTED, RAISED),
  tipBlue: ink(BLUE, RAISED),
  tipTeal: ink(TEAL, RAISED),
  title: ink(NONE, NONE, true),
  bare: ink(MUTED),
  bareFaint: ink(FAINT),
  bareGreen: ink(GREEN)
}

// A panel's ground, with its corners cut.
function panel(canvas, rect) {
  const right = rect.x + rect.columns
  const bottom = (rect.y + rect.rows) * 2
  canvas.block(rect.x, rect.y * 2, right, bottom, PANEL)
  canvas.block(rect.x, rect.y * 2, rect.x + 1, rect.y * 2 + 1, 0)
  canvas.block(right - 1, rect.y * 2, right, rect.y * 2 + 1, 0)
  canvas.block(rect.x, bottom - 1, rect.x + 1, bottom, 0)
  canvas.block(right - 1, bottom - 1, right, bottom, 0)
}

// A line's height at each pixel across, for the curve being drawn.
const heights = new Float32Array(1024)
// Where each curve's edge falls, for the cells that draw it finer than a pixel:
// an eighth of a cell at a time. Both are scratch for the draw in hand.
const edgeX = new Int32Array(4096)
const edgeY = new Float32Array(4096)
const edgeColor = new Int32Array(4096)
const edgeAbove = new Int32Array(4096)
let edgeCount = 0
// A cell filled from the bottom by one to eight eighths.
const EIGHTHS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

// The curve in `heights`: what's under it filled, brightest along its edge and
// fading down. Its first `fade` pixels across come in from nothing.
function curve(canvas, left, top, width, height, color, fill, fade = 0) {
  const bottom = top + height
  const bright = mix(color, WHITE, 0.35)
  for (let x = 0; x < width; x++) {
    const line = Math.max(top, Math.min(bottom - 0.25, heights[x] ?? bottom))
    const share = x < fade ? x / fade : 1
    // What the edge's cell has above the line: the picture as it was before this curve.
    const above = canvas.pixel(left + x, Math.floor(line))
    for (let y = Math.floor(line); y < bottom; y++) {
      const under = y + 0.5 - line
      if (under > 0) {
        const depth = under / Math.max(1, bottom - line)
        const alpha = fill * (1 - depth) ** 1.7 + 0.7 * Math.exp(-under / 1.3)
        canvas.dot(left + x, y, color, Math.min(0.96, alpha) * share)
      }
    }
    if (edgeCount < edgeX.length) {
      edgeX[edgeCount] = left + x
      edgeY[edgeCount] = line
      edgeColor[edgeCount] = mix(above, bright, share)
      edgeAbove[edgeCount] = above
      edgeCount++
    }
  }
}

// Draws the curves' edges over the picture: a block an eighth of a cell fine,
// on what's above it.
function edges(canvas) {
  for (let index = 0; index < edgeCount; index++) {
    const y = edgeY[index] / 2
    const cell = Math.floor(y)
    const filled = Math.round((1 - (y - cell)) * 8)
    // A line at the very bottom of a cell fills the one below instead.
    const row = filled > 0 ? cell : cell + 1
    const glyph = EIGHTHS[(filled > 0 ? filled : 8) - 1]
    canvas.put(edgeX[index], row, glyph, edgeColor[index], edgeAbove[index])
  }
}

// A soft round light at a point, kept inside `clip`'s pixels (left and top in,
// right and bottom out).
function glow(canvas, x, y, radius, color, strength, clip) {
  const top = Math.max(clip.top, Math.floor(y - radius))
  const bottom = Math.min(clip.bottom - 1, y + radius)
  const left = Math.max(clip.left, Math.floor(x - radius))
  const right = Math.min(clip.right - 1, x + radius)
  for (let py = top; py <= bottom; py++) {
    for (let px = left; px <= right; px++) {
      const share = 1 - Math.hypot(px - x, py + 0.5 - y) / radius
      if (share > 0) canvas.dot(px, py, color, strength * share * share)
    }
  }
}

// A thin bar, a pixel tall: its track, and what's filled of it, brighter toward its end.
function bar(canvas, left, y, width, share, color) {
  canvas.block(left, y, left + width, y + 1, RAISED)
  const filled = Math.max(0, Math.min(1, share)) * width
  for (let x = 0; x < filled; x++) {
    const tone = mix(mix(color, PANEL, 0.6), color, (x + 1) / filled)
    canvas.dot(left + x, y, tone, Math.min(0.999, filled - x))
  }
}

// Digits three pixels across and five down, a row of each in three bits.
const GLYPHS = [
  [7, 5, 5, 5, 7],
  [2, 6, 2, 2, 7],
  [7, 1, 7, 4, 7],
  [7, 1, 7, 1, 7],
  [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7],
  [7, 4, 7, 5, 7],
  [7, 1, 1, 2, 2],
  [7, 5, 7, 5, 7],
  [7, 5, 7, 1, 7]
]

// Writes a number in pixels, with its commas and its point.
function digits(canvas, left, top, value, color) {
  let x = left
  for (const char of value) {
    if (char === ',' || char === '.') {
      canvas.block(x, top + 4, x + 1, top + (char === ',' ? 6 : 5), color)
      x += 2
      continue
    }
    const glyph = GLYPHS[char.charCodeAt(0) - 0x30]
    if (glyph) {
      for (let row = 0; row < 5; row++) {
        for (let column = 0; column < 3; column++) {
          if (glyph[row] & (4 >> column)) {
            canvas.block(x + column, top + row, x + column + 1, top + row + 1, color)
          }
        }
      }
    }
    x += 4
  }
}

const commas = (value) => Math.round(value).toLocaleString('en-US')
const two = (value) => String(value).padStart(2, '0')

function metric(name, unit, color, up, places) {
  return {
    name,
    unit,
    color,
    up, // whether a rise is good news
    places,
    history: new Float32Array(HISTORY),
    shown: new Tween(0, 500),
    value: '' // what it reads this frame
  }
}

function region(name, base, period, ping) {
  return { name, base, period, ping, load: new Tween(base, 700) }
}

// A week of requests, in buckets of two hours: busy by day, quiet at the weekend.
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const BUCKETS = 12
const NOW = 7

const PROJECTS = ['storefront', 'docs', 'checkout', 'dashboard', 'auth', 'search']
const BRANCHES = ['main', 'main', 'fix-delivery-date', 'main', 'upgrade-parser', 'cache-headers']
const MESSAGES = [
  'Pass the date to formatDelivery',
  'Cache product pages for an hour',
  'Upgrade the date parser',
  "Fix the header's focus ring",
  'Add a health check for the queue',
  'Stream the search results',
  'Remove the old pricing page'
]

// Requests crossing the screen, one dot each, and what became of each.
const FLOW = 56
const SERVED = 0
const CACHED = 1
const SLOW = 2
const FAILED = 3
const FLOW_COLORS = [BLUE, TEAL, AMBER, RED]

function push(history, value) {
  history.copyWithin(0, 1)
  history[HISTORY - 1] = value
}

// The mean of a history's samples around one, some samples back: steadier than one sample.
function around(history, back) {
  let sum = 0
  for (let index = 0; index < 12; index++) sum += history[HISTORY - 1 - back - index] ?? 0
  return sum / 12
}

function stamp(tickAt) {
  const seconds = 52320 + Math.floor((tickAt * TICK) / 1000)
  return `${two(Math.floor(seconds / 3600) % 24)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`
}

function age(since) {
  const seconds = Math.floor((since * TICK) / 1000)
  return seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`
}

function warmth(value) {
  return value < 0.7
    ? mix(0x10202e, BLUE, value / 0.7)
    : mix(BLUE, 0xe6f2ff, ((value - 0.7) / 0.3) * 0.7)
}

const FPS = 60
const FRAME = 1000 / FPS
// The most time one tick may stand for: a late one moves the scene a step, not all at once.
const STEP = 100

class ServiceDashboard {
  constructor() {
    this.width = 80
    this.height = 24
    this.canvas = new Canvas()
    this.layout = null // where each part is; null until the first resize
    this.frame = '' // the picture, as update() left it for view()

    this.time = 0 // the scene's clock, in milliseconds
    this.delta = 0 // how much of it the frame being drawn stands for
    this.last = null // when the last tick fired
    this.due = null // when the next one should
    this.fps = 0
    this._frames = 0
    this._since = null
    // The pointer's cell, or -1 until it has moved.
    this.pointer = { x: -1, y: -1 }

    this.seed = 11
    this.requests = metric('Requests', 'req/s', BLUE, true, 0)
    this.cached = metric('Cache hit rate', '%', TEAL, true, 1)
    this.latency = metric('p99 latency', 'ms', AMBER, false, 0)
    this.errors = metric('Error rate', '%', RED, false, 2)
    this.metrics = [this.requests, this.cached, this.latency, this.errors]
    // The requests the cache answered, for the chart.
    this.hits = new Float32Array(HISTORY)
    this.regions = [
      region('iad1', 0.62, 17, 18),
      region('sfo1', 0.48, 24, 24),
      region('fra1', 0.71, 31, 31),
      region('hnd1', 0.38, 38, 42),
      region('gru1', 0.3, 45, 57),
      region('syd1', 0.24, 52, 63)
    ]

    this.heat = new Float32Array(DAYS.length * BUCKETS)
    for (let day = 0; day < DAYS.length; day++) {
      for (let bucket = 0; bucket < BUCKETS; bucket++) {
        const daylight = Math.max(0, Math.sin(((bucket - 2.2) / 9.5) * Math.PI))
        const week = day === 5 ? 0.5 : day === 6 ? 0.42 : 0.82 + day * 0.035
        this.heat[day * BUCKETS + bucket] = Math.min(
          1,
          (0.1 + 0.9 * daylight) * week + this._random() * 0.14
        )
      }
    }

    this.deployments = []
    this.ticks = 0
    this.clock = 0
    // How far the frame is into its tick, 0 to 1: what the charts slide by.
    this.phase = 0
    this.wander = 0
    this.spike = 0
    // What the last minute looked like, before the first frame.
    for (let index = 0; index < HISTORY + 40; index++) this._step()
    this.deployments.length = 0
    for (const before of [170, 120, 84, 52, 30, 8]) this._deploy(this.ticks - before)

    // Each dot: how far across it is, how fast it goes, the line it's on, and its kind.
    this.flowAt = new Float32Array(FLOW)
    this.flowSpeed = new Float32Array(FLOW)
    this.flowLine = new Uint8Array(FLOW)
    this.flowKind = new Uint8Array(FLOW)
    // Every request since midnight: it counts up by the request rate on every frame.
    this.served = 48_201_337
    for (let index = 0; index < FLOW; index++) this._send(index, this._random())

    // Where the chart's plot and the week's grid are in the frame being drawn,
    // and what the pointer is over in each.
    this.plot = { left: 0, top: 0, width: 0, height: 0, peak: 1, at: -1, tipX: 0, tipY: 0 }
    this.marks = { upper: 0, lower: 0, edge: 0 }
    this.scale = new Tween(2000, 600)
    this.grid = { left: 0, top: 0, days: 0, buckets: 0, day: -1, bucket: -1 }
  }

  init() {
    return this._tick()
  }

  // The next frame. Frames are due a fixed step apart, counted from when the
  // last was due rather than when it fired, so a timer that runs late doesn't
  // slow every frame after it. If drawing has fallen behind, the next is due at
  // once. The Cmd reads the clock when the runtime calls it, after the frame is
  // on the screen, rather than now.
  _tick() {
    const now = this.last ?? Date.now()
    this.due = this.due === null ? now + FRAME : Math.max(now, this.due + FRAME)
    const due = this.due
    return () =>
      new Promise((resolve) => {
        const wait = Math.max(1, Math.min(FRAME, due - Date.now()))
        setTimeout(() => resolve({ type: 'dashboard.tick', at: Date.now() }), wait)
      })
  }

  update(msg) {
    if (key.matches(msg, 'q', 'ctrl+c')) return [this, quit]

    if (msg.type === 'resize') {
      this.width = msg.width
      this.height = msg.height
      this._layout()
      this._draw(0)
      return [this, null]
    }

    if (msg.type === 'dashboard.tick') {
      const delta = this.last === null ? 0 : Math.max(0, Math.min(STEP, msg.at - this.last))
      this.last = msg.at
      this._count(msg.at)
      this._draw(delta)
      return [this, this._tick()]
    }

    // The pointer only says where it is. The next tick draws what it's over.
    if (msg.type === 'mouse') {
      this.pointer.x = msg.x
      this.pointer.y = msg.y
    }
    return [this, null]
  }

  // Frames drawn in the last second.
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

  view() {
    return this.frame
  }

  // ── the numbers ──────────────────────────────────────────────────────────

  _random() {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0
    return this.seed / 4294967296
  }

  _deploy(at) {
    const pick = Math.floor(this._random() * PROJECTS.length)
    this.deployments.unshift({
      project: PROJECTS[pick],
      branch: BRANCHES[pick],
      commit: Math.floor(this._random() * 0xfffffff)
        .toString(16)
        .padStart(7, '0'),
      message: MESSAGES[Math.floor(this._random() * MESSAGES.length)],
      at, // the tick it was queued at
      takes: 16 + Math.floor(this._random() * 22), // how many ticks it builds for
      failed: this._random() < 0.12
    })
    this.deployments.length = Math.min(this.deployments.length, 10)
  }

  // A quarter of a second of the service: a sample onto every history.
  _step() {
    const ticks = ++this.ticks
    this.wander = this.wander * 0.93 + (this._random() - 0.5) * 70
    this.spike = this.spike * 0.82 + (this._random() < 0.025 ? 45 : 0)
    const rate =
      1480 +
      220 * Math.sin(ticks / 43) +
      110 * Math.sin(ticks / 13 + 1) +
      60 * Math.sin(ticks / 5.3)
    const share = 0.72 + 0.09 * Math.sin(ticks / 29) + 0.03 * Math.sin(ticks / 7)
    push(this.requests.history, rate + this.wander)
    push(this.hits, (rate + this.wander) * share)
    push(this.cached.history, share * 100)
    push(this.latency.history, 112 + 26 * Math.sin(ticks / 23) + this.spike + this._random() * 5)
    push(
      this.errors.history,
      0.21 + 0.09 * Math.sin(ticks / 31) + this.spike / 700 + this._random() * 0.02
    )
    if (ticks % 30 === 0) this._deploy(ticks)
  }

  // A history's value some samples back from the chart's right edge, between the two nearest.
  _sample(history, back) {
    const at = Math.max(0, HISTORY - 2 + this.phase - back)
    const index = Math.floor(at)
    const from = history[index] ?? 0
    return from + ((history[index + 1] ?? from) - from) * (at - index)
  }

  _send(index, at) {
    this.flowAt[index] = at
    this.flowLine[index] = Math.floor(this._random() * 4)
    const chance = this._random()
    const failing = around(this.errors.history, 0) / 100
    const kind =
      chance < failing
        ? FAILED
        : chance < failing + 0.04
          ? SLOW
          : chance < 0.04 + around(this.cached.history, 0) / 100
            ? CACHED
            : SERVED
    this.flowKind[index] = kind
    // A slow one crawls, and one the cache answered is quickest.
    this.flowSpeed[index] =
      kind === SLOW
        ? 0.12 + this._random() * 0.08
        : kind === CACHED
          ? 0.55 + this._random() * 0.4
          : 0.3 + this._random() * 0.3
  }

  // How much of a deployment's build is done, or -1 once it's over.
  _progress(item) {
    const since = this.ticks - item.at
    return since < item.takes ? Math.max(0, (since - 3 + this.phase) / (item.takes - 3)) : -1
  }

  // ── the layout ───────────────────────────────────────────────────────────

  // Where everything goes, from the window's size alone: what there's room for
  // is shown, and the chart takes what's left.
  _layout() {
    const columns = this.width
    const rows = this.height
    this.canvas.resize(columns, rows)
    const side = columns >= 150 ? 58 : 0
    const list = rows >= 36 ? 9 : rows >= 30 ? 7 : 0
    // The requests in flight get three rows when the chart can spare them.
    const stream = rows >= 34 ? 3 : 0
    const screen = { x: 0, y: 0, columns, rows }
    const [header, top, , flow, , middle, , bottom, footer] = split(screen, true, [
      2,
      7,
      1,
      stream,
      stream ? 1 : 0,
      -1,
      list ? 1 : 0,
      list,
      1
    ])
    const inset = (rect) => ({ ...rect, x: 1, columns: Math.max(0, columns - 2) })
    const shown = columns >= 110 ? 4 : columns >= 60 ? 2 : 1
    const beside = side ? [-1, side] : [-1]
    const [chart, right] = split(inset(middle), false, beside, 1)
    const [deploys, lower] = split(inset(bottom), false, beside, 1)
    // Beside the chart, the week when the regions have room below, and the regions when they don't.
    const week = right && lower && list && right.rows >= 11 ? right : null
    const places = week ? lower : right
    this.layout = {
      header,
      footer,
      body: inset({ ...top, rows: footer.y - top.y }),
      cards: split(inset(top), false, Array(shown).fill(-1), 1),
      band: stream ? inset(flow) : null,
      chart,
      week,
      places: places && places.rows > 4 ? places : null,
      deploys: list ? deploys : null
    }
  }

  // ── the picture ──────────────────────────────────────────────────────────

  // Moves the scene on by `delta` and makes its picture: the pixels, the
  // curves' edges over them, then the text.
  _draw(delta) {
    if (!this.layout) return
    this.delta = delta
    this.time += delta
    this.clock += delta
    while (this.clock >= TICK) {
      this.clock -= TICK
      this._step()
    }
    this.phase = this.clock / TICK

    const canvas = this.canvas
    const { header, footer, body, cards, band, chart, week, places, deploys } = this.layout
    const columns = this.width
    canvas.clear()
    edgeCount = 0
    canvas.block(body.x, body.y * 2, body.x + body.columns, (body.y + body.rows) * 2, 0)

    cards.forEach((rect, index) => this._cardPixels(rect, this.metrics[index]))
    if (band) this._flowPixels(band)
    this._chartPixels(chart)
    if (week) this._heatPixels(week)
    if (places) this._regionPixels(places)
    if (deploys) this._deployPixels(deploys)
    edges(canvas)

    canvas.text(2, header.y, 'tui-web', LOOK.title)
    canvas.text(10, header.y, '/ production', LOOK.bare)
    if (columns >= 100) {
      canvas.text(26, header.y, ' Overview ', LOOK.tip)
      canvas.text(38, header.y, 'Logs', LOOK.bare)
      canvas.text(45, header.y, 'Deployments', LOOK.bare)
      canvas.text(59, header.y, 'Firewall', LOOK.bare)
    }
    // The rate counts the frames of the last second: until one has passed, there is none.
    const rate = this.fps ? `${Math.min(FPS, this.fps)} fps` : ''
    const status = 'All systems normal'
    canvas.text(columns - rate.length - 2, header.y, rate, LOOK.bareFaint)
    const live = columns - `${FPS} fps`.length - status.length - 5
    const lamp = Math.floor(this.time / 600) % 2 ? '●' : '○'
    canvas.text(live - 2, header.y, lamp, LOOK.bareGreen)
    canvas.text(live, header.y, status, LOOK.bare)

    cards.forEach((rect, index) => this._cardText(rect, this.metrics[index]))
    if (band) this._flowText(band)
    this._chartText(chart)
    if (week) this._heatText(week)
    if (places) this._regionText(places)
    if (deploys) this._deployText(deploys)
    canvas.text(2, footer.y, 'Move the pointer over a chart · q quits', LOOK.bareFaint)

    this.frame = canvas.rows().join('\n')
  }

  _cardPixels(rect, item) {
    const canvas = this.canvas
    panel(canvas, rect)
    item.shown.to(around(item.history, 0))
    const shown = item.shown.at(this.time)
    item.value = item.places ? shown.toFixed(item.places) : commas(shown)
    digits(canvas, rect.x + 2, (rect.y + 3) * 2, item.value, WHITE)
    const left = rect.x + 25
    // A column short of the card's edge, so the line stays inside its cut corners.
    const width = rect.x + rect.columns - 1 - left
    const top = (rect.y + 2) * 2
    const height = (rect.y + rect.rows) * 2 - top
    // Narrower than this, a sparkline is a few faint blocks rather than a line: leave it out.
    if (width < 8) return
    let low = Infinity
    let high = -Infinity
    for (let x = 0; x < width; x++) {
      const value = this._sample(item.history, width - 1 - x)
      low = Math.min(low, value)
      high = Math.max(high, value)
    }
    const range = Math.max(0.0001, high - low)
    for (let x = 0; x < width; x++) {
      const value = this._sample(item.history, width - 1 - x)
      heights[x] = top + height - 2 - ((value - low) / range) * (height - 4)
    }
    curve(canvas, left, top, width, height, item.color, 0.45, Math.min(10, width >> 2))
  }

  _cardText(rect, item) {
    const canvas = this.canvas
    canvas.text(rect.x + 2, rect.y + 1, item.name, LOOK.muted, rect)
    canvas.text(rect.x + 3 + item.name.length, rect.y + 1, item.unit, LOOK.faint, rect)
    const now = around(item.history, 0)
    const before = around(item.history, 48)
    const change = before ? ((now - before) / before) * 100 : 0
    const delta = `${change >= 0 ? '▲' : '▼'} ${Math.abs(change).toFixed(1)}%`
    const good = change >= 0 === item.up
    const x = rect.x + rect.columns - delta.length - 2
    canvas.text(x, rect.y + 1, delta, good ? LOOK.green : LOOK.red, rect)
  }

  // As many dots cross as the request rate says.
  _flowPixels(rect) {
    const canvas = this.canvas
    panel(canvas, rect)
    const rate = around(this.requests.history, 0)
    this.served += (rate * this.delta) / 1000
    const left = rect.x + 1
    const width = rect.columns - 2
    const top = (rect.y + 1) * 2 + 1
    // The busier it is, the more of the dots are on their way.
    const busy = Math.min(FLOW, Math.round((rate / 2400) * FLOW))
    for (let index = 0; index < busy; index++) {
      let at = this.flowAt[index] + (this.flowSpeed[index] * this.delta) / 1000
      if (at >= 1) {
        this._send(index, at - 1)
        at = this.flowAt[index]
      } else {
        this.flowAt[index] = at
      }
      const color = FLOW_COLORS[this.flowKind[index]]
      const y = top + this.flowLine[index]
      const head = left + Math.floor(at * width)
      const tail = 2 + Math.floor(this.flowSpeed[index] * 7)
      for (let back = 0; back <= tail; back++) {
        canvas.dot(head - back, y, color, back === 0 ? 1 : 0.5 * (1 - back / (tail + 1)) ** 2)
      }
    }
  }

  _flowText(rect) {
    const canvas = this.canvas
    canvas.text(rect.x + 2, rect.y, 'Live requests', LOOK.bold, rect)
    if (rect.columns > 70) {
      canvas.text(rect.x + 17, rect.y, '● served', LOOK.blue, rect)
      canvas.text(rect.x + 27, rect.y, '● cached', LOOK.teal, rect)
      canvas.text(rect.x + 37, rect.y, '● slow', LOOK.amber, rect)
      canvas.text(rect.x + 45, rect.y, '● failed', LOOK.red, rect)
    }
    const total = commas(Math.floor(this.served))
    const today = ' today'
    const right = rect.x + rect.columns - 2
    canvas.text(right - today.length, rect.y, today, LOOK.faint, rect)
    canvas.text(right - today.length - total.length, rect.y, total, LOOK.bold, rect)
  }

  _level(value) {
    const plot = this.plot
    return plot.top + plot.height - (value / plot.peak) * (plot.height - 1)
  }

  _chartPixels(rect) {
    const canvas = this.canvas
    const { plot, marks, requests, hits, pointer } = this
    panel(canvas, rect)
    plot.left = rect.x + 8
    plot.width = rect.columns - 10
    plot.top = (rect.y + 3) * 2
    plot.height = (rect.rows - 6) * 2
    plot.at = -1
    const { left, top, width, height } = plot
    if (width < 8 || height < 6) {
      plot.width = 0
      return
    }
    let most = 0
    for (let x = 0; x < width; x++) {
      most = Math.max(most, this._sample(requests.history, width - 1 - x))
    }
    this.scale.to(Math.ceil((most * 1.1) / 400) * 400)
    plot.peak = this.scale.at(this.time)
    for (let x = 0; x < width; x++) {
      heights[x] = this._level(this._sample(requests.history, width - 1 - x))
    }
    curve(canvas, left, top, width, height, BLUE, 0.38)
    for (let x = 0; x < width; x++) {
      heights[x] = this._level(this._sample(hits, width - 1 - x))
    }
    curve(canvas, left, top, width, height, TEAL, 0.34)
    const inside = { left, top, right: left + width, bottom: top + height }

    // The pointer's column, or one that drifts until the pointer has moved.
    let at = pointer.x - left
    if (pointer.x < 0) {
      at = Math.round(width * (0.5 + 0.32 * Math.sin(this.time / 2600)))
    } else if (at < 0 || at >= width || pointer.y * 2 < top || pointer.y * 2 >= top + height) {
      at = -1
    }
    marks.edge = this._level(this._sample(requests.history, 0))
    const pulse = 4 + 2 * Math.sin(this.time / 300)
    glow(canvas, left + width - 1, marks.edge, pulse, BLUE, 0.8, inside)
    if (at < 0) return
    plot.at = at
    marks.upper = this._level(this._sample(requests.history, width - 1 - at))
    marks.lower = this._level(this._sample(hits, width - 1 - at))
    glow(canvas, left + at, marks.upper, 4, WHITE, 0.45, inside)
    glow(canvas, left + at, marks.lower, 4, WHITE, 0.45, inside)
    plot.tipX = at + 28 < width ? left + at + 3 : left + at - 26
    plot.tipY = Math.max(rect.y + 3, Math.min(rect.y + rect.rows - 8, (marks.upper >> 1) - 5))
    canvas.block(plot.tipX, plot.tipY * 2, plot.tipX + 24, (plot.tipY + 4) * 2, RAISED)
  }

  _chartText(rect) {
    const canvas = this.canvas
    const { plot, marks, requests, hits, ticks } = this
    canvas.text(rect.x + 2, rect.y + 1, 'Edge requests', LOOK.bold, rect)
    canvas.text(rect.x + 17, rect.y + 1, 'per second', LOOK.faint, rect)
    const legend = rect.x + rect.columns - 27
    if (legend > rect.x + 30) {
      canvas.text(legend, rect.y + 1, '●', LOOK.blue)
      canvas.text(legend + 2, rect.y + 1, 'Requests', LOOK.muted)
      canvas.text(legend + 13, rect.y + 1, '●', LOOK.teal)
      canvas.text(legend + 15, rect.y + 1, 'Cache hits', LOOK.muted)
    }
    const { left, top, width, height } = plot
    if (width === 0) return
    for (let line = 0; line < 4; line++) {
      const y = (top + Math.round(((height * line) / 4) * 0.5) * 2) / 2
      const label = `${((plot.peak * (4 - line)) / 4000).toFixed(1)}k`
      canvas.text(left - label.length - 1, y, label, LOOK.faint)
    }
    // A time under every tenth second, sliding with the chart.
    const axis = { x: left, y: rect.y + rect.rows - 2, columns: width, rows: 1 }
    for (let back = 0; back < width; back++) {
      const tickAt = ticks - 1 - back
      if (tickAt % 40 === 0 && back >= 3 && width - 1 - back >= 4) {
        canvas.text(left + width - 5 - back, axis.y, stamp(tickAt), LOOK.faint, axis)
      }
    }
    canvas.mark(left + width - 1, marks.edge >> 1, '●', WHITE)
    if (plot.at < 0) return
    // The pointer's hairline, a dot on each curve, and what they read.
    for (let row = top / 2; row < (top + height) / 2; row++) {
      canvas.mark(left + plot.at, row, '│', 0x6f6f8c)
    }
    canvas.mark(left + plot.at, marks.upper >> 1, '●', WHITE)
    canvas.mark(left + plot.at, marks.lower >> 1, '●', WHITE)
    const back = width - 1 - plot.at
    const total = this._sample(requests.history, back)
    const answered = this._sample(hits, back)
    const x = plot.tipX
    const y = plot.tipY
    for (let row = y; row < y + 4; row++) canvas.text(x, row, ' '.repeat(24), LOOK.tip)
    canvas.text(x + 2, y, stamp(ticks - 1 - back), LOOK.tipMuted)
    canvas.text(x + 2, y + 1, '●', LOOK.tipBlue)
    canvas.text(x + 4, y + 1, 'Requests', LOOK.tipMuted)
    canvas.text(x + 16, y + 1, commas(total).padStart(6), LOOK.tip)
    canvas.text(x + 2, y + 2, '●', LOOK.tipTeal)
    canvas.text(x + 4, y + 2, 'Cache hits', LOOK.tipMuted)
    canvas.text(x + 16, y + 2, commas(answered).padStart(6), LOOK.tip)
    canvas.text(x + 4, y + 3, 'Hit rate', LOOK.tipMuted)
    canvas.text(x + 16, y + 3, `${((answered / total) * 100).toFixed(1)}%`.padStart(6), LOOK.tip)
  }

  _heatPixels(rect) {
    const canvas = this.canvas
    const { grid, pointer } = this
    panel(canvas, rect)
    grid.days = Math.max(0, Math.min(DAYS.length, Math.floor((rect.rows - 5) / 2)))
    grid.buckets = Math.max(0, Math.min(BUCKETS, Math.floor((rect.columns - 8) / 4)))
    grid.left = rect.x + 7
    grid.top = (rect.y + 3) * 2
    grid.day = -1
    grid.bucket = -1
    const first = DAYS.length - grid.days
    for (let row = 0; row < grid.days; row++) {
      for (let bucket = 0; bucket < grid.buckets; bucket++) {
        const x = grid.left + bucket * 4
        const y = grid.top + row * 4
        const day = first + row
        const today = day === DAYS.length - 1
        if (today && bucket > NOW) {
          canvas.block(x, y, x + 3, y + 3, GRID)
          continue
        }
        let color = warmth(this.heat[day * BUCKETS + bucket])
        if (today && bucket === NOW) {
          color = mix(color, WHITE, 0.3 + 0.3 * Math.sin(this.time / 300))
        }
        if (
          pointer.x >= x &&
          pointer.x < x + 3 &&
          pointer.y * 2 >= y - 1 &&
          pointer.y * 2 < y + 3
        ) {
          grid.day = day
          grid.bucket = bucket
          color = mix(color, WHITE, 0.45)
        }
        canvas.block(x, y, x + 3, y + 3, color)
      }
    }
    // Less to more, in the title's row, unless the pointer's cell reads there.
    if (grid.day < 0 && rect.columns >= 50) {
      const left = rect.x + rect.columns - 22
      for (let step = 0; step < 5; step++) {
        const x = left + step * 3
        canvas.block(x, (rect.y + 1) * 2, x + 2, (rect.y + 2) * 2, warmth(step / 4))
      }
    }
  }

  _heatText(rect) {
    const canvas = this.canvas
    const grid = this.grid
    canvas.text(rect.x + 2, rect.y + 1, 'Requests by hour', LOOK.bold, rect)
    const first = DAYS.length - grid.days
    const right = rect.x + rect.columns
    if (grid.day >= 0) {
      const value = this.heat[grid.day * BUCKETS + grid.bucket]
      const note = `${DAYS[grid.day]} ${two(grid.bucket * 2)}:00 · ${(value * 9.6).toFixed(1)}M`
      canvas.text(right - note.length - 2, rect.y + 1, note, LOOK.muted, rect)
    } else if (rect.columns >= 50) {
      canvas.text(right - 27, rect.y + 1, 'less', LOOK.faint, rect)
      canvas.text(right - 6, rect.y + 1, 'more', LOOK.faint, rect)
    }
    for (let row = 0; row < grid.days; row++) {
      canvas.text(rect.x + 2, rect.y + 3 + row * 2, DAYS[first + row], LOOK.faint, rect)
    }
    const below = rect.y + 3 + grid.days * 2
    for (let bucket = 0; bucket < grid.buckets; bucket += 3) {
      canvas.text(grid.left + bucket * 4, below, two(bucket * 2), LOOK.faint, rect)
    }
  }

  _regionPixels(rect) {
    panel(this.canvas, rect)
    this.regions.forEach((place, index) => {
      const row = rect.y + 2 + index
      if (row >= rect.y + rect.rows - 1) return
      const load = place.base + 0.2 * Math.sin(this.ticks / place.period + index)
      place.load.to(Math.max(0.05, Math.min(0.97, load)))
      const value = place.load.at(this.time)
      const color = value > 0.8 ? RED : value > 0.66 ? AMBER : BLUE
      bar(this.canvas, rect.x + 8, row * 2 + 1, rect.columns - 24, value, color)
    })
  }

  _regionText(rect) {
    const canvas = this.canvas
    canvas.text(rect.x + 2, rect.y + 1, 'Regions', LOOK.bold, rect)
    const note = 'load · latency'
    canvas.text(rect.x + rect.columns - note.length - 2, rect.y + 1, note, LOOK.faint, rect)
    this.regions.forEach((place, index) => {
      const row = rect.y + 2 + index
      if (row >= rect.y + rect.rows - 1) return
      const value = place.load.at(this.time)
      const right = rect.x + rect.columns
      canvas.text(rect.x + 2, row, place.name, LOOK.plain, rect)
      canvas.text(right - 14, row, `${Math.round(value * 100)}%`.padStart(4), LOOK.muted, rect)
      const ping = `${Math.round(place.ping + value * 14)} ms`
      canvas.text(right - ping.length - 2, row, ping, LOOK.faint, rect)
    })
  }

  _deployPixels(rect) {
    panel(this.canvas, rect)
    this.deployments.slice(0, rect.rows - 3).forEach((item, index) => {
      const done = this._progress(item)
      if (done >= 0 && rect.columns > 100) {
        const y = (rect.y + 2 + index) * 2 + 1
        bar(this.canvas, rect.x + rect.columns - 28, y, 16, done, AMBER)
      }
    })
  }

  _deployText(rect) {
    const canvas = this.canvas
    canvas.text(rect.x + 2, rect.y + 1, 'Deployments', LOOK.bold, rect)
    const wide = rect.columns > 100
    const right = rect.x + rect.columns
    this.deployments.slice(0, rect.rows - 3).forEach((item, index) => {
      const y = rect.y + 2 + index
      const since = this.ticks - item.at
      if (this._progress(item) >= 0) {
        // A build's dot breathes between amber and the panel.
        const breath = Math.round((0.35 + 0.65 * (0.5 - 0.5 * Math.cos(this.time / 220))) * 8) / 8
        canvas.text(rect.x + 2, y, '●', ink(mix(PANEL, AMBER, breath), PANEL), rect)
        canvas.text(rect.x + 4, y, since < 3 ? 'Queued' : 'Building', LOOK.amber, rect)
      } else if (item.failed) {
        canvas.text(rect.x + 2, y, '✕ Error', LOOK.red, rect)
      } else {
        canvas.text(rect.x + 2, y, '● Ready', LOOK.green, rect)
      }
      canvas.text(rect.x + 14, y, item.project, LOOK.plain, rect)
      const told = age(since)
      canvas.text(right - told.length - 2, y, told, LOOK.faint, rect)
      if (wide) {
        canvas.text(rect.x + 27, y, item.branch, LOOK.blue, rect)
        canvas.text(rect.x + 47, y, item.commit, LOOK.faint, rect)
        // Up to a gap before the build's bar, cut with an ellipsis rather than mid-word.
        canvas.text(rect.x + 57, y, truncate(item.message, rect.columns - 90), LOOK.muted, rect)
      }
    })
  }
}

module.exports = { ServiceDashboard, Canvas }

// The model keeps the time, so the Program doesn't: fps 0 draws each update as
// it lands. `mouse: 'all'` reports the pointer moving with no button held.
if (require.main === module) {
  new Program(new ServiceDashboard(), { fps: 0, mouse: 'all' }).run()
}
