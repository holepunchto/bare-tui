// The earth, a color for every pixel: sunlight, clouds, city lights on the
// night side, and the requests between regions as arcs above it.
//
//   bare examples/earth.js
//
// ←/→ turn the globe, space pauses its spin, q quits. Wants a truecolor
// terminal; the side panels appear at 120 columns and up.
//
// The scene — the land and town tables, the shading and the arcs — is ported
// from examples/earth.ts in Vercel's tui (https://github.com/vercel-labs/tui),
// Copyright 2026 Vercel, Inc., Apache-2.0. What changed is everything around
// it, because bare-tui draws differently:
//
//   - A view is a string, not a grid of cells, so the example keeps its own
//     picture: two pixels to a cell (▀, upper pixel as the foreground, lower as
//     the background), a layer of text over it for the panels, and one string
//     per row made from both.
//   - The picture is made in update(), once per tick, and view() only joins the
//     rows it left. view() can run more often than the state changes.
//   - The model's tick is the frame clock, so the Program is run with `fps: 0`
//     and draws each update as it lands instead of waiting on a second clock.
//   - A terminal says when a key goes down, never when it comes up, so an
//     arrow counts as held for a moment after its last press or repeat.
const { Program, quit, key, style } = require('..')

// Land, in bands of 5° from the north pole: the longitudes each stretch of it runs between.
const LAND = [
  [],
  [-90, -20],
  [-120, -78, -72, -18, 12, 28, 55, 68, 90, 112],
  [-165, -142, -128, -75, -58, -20, 20, 30, 52, 58, 68, 160],
  [-180, -170, -165, -62, -53, -22, 13, 180],
  [-165, -93, -78, -64, -51, -41, -24, -14, 5, 180],
  [-162, -154, -135, -93, -78, -61, -7, -2, 8, 18, 21, 138, 156, 163],
  [-130, -56, -10, 1, 4, 141, 156, 160],
  [-124, -60, -59, -53, -4, 48, 53, 140, 142, 144],
  [-124, -70, -9, 28, 41, 49, 53, 132, 140, 145],
  [-123, -76, -9, -1, 2, 10, 13, 17, 20, 24, 26, 49, 54, 122, 126, 129, 136, 141],
  [-118, -78, -9, 122, 130, 136],
  [-115, -97, -83, -80, -14, 33, 35, 121],
  [-106, -97, -91, -87, -84, -75, -17, 37, 39, 59, 69, 117, 120, 121],
  [-105, -84, -74, -69, -17, 39, 42, 55, 73, 84, 94, 109, 120, 122],
  [-91, -83, -74, -62, -17, 51, 75, 80, 99, 109, 121, 125],
  [-85, -53, -13, 49, 76, 78, 80, 82, 99, 103, 115, 119, 122, 126],
  [-80, -50, 9, 46, 97, 104, 109, 118, 120, 125],
  [-81, -42, 9, 42, 99, 106, 110, 117, 119, 123, 131, 147],
  [-81, -35, 12, 39, 106, 125, 138, 148],
  [-77, -37, 13, 40, 48, 50, 125, 137, 141, 145],
  [-73, -39, 12, 40, 44, 50, 122, 146],
  [-70, -41, 14, 35, 43, 48, 114, 150],
  [-71, -48, 15, 33, 114, 153],
  [-72, -51, 17, 30, 115, 127, 133, 152],
  [-73, -57, 140, 150, 174, 178],
  [-74, -63, 145, 148, 170, 174],
  [-75, -66, 167, 170],
  [-75, -68, -61, -58],
  [],
  [-62, -57],
  [-68, -60, 45, 160],
  [-105, -62, -20, 165],
  [-155, -60, -35, 165],
  [-180, 180],
  [-180, 180]
]
const ACROSS = 180
const BANDS = 36

// The land as a grid, softened across so a coast is a slope rather than a step.
const mask = new Float64Array(ACROSS * BANDS)
for (let band = 0; band < BANDS; band++) {
  const runs = LAND[band]
  for (let column = 0; column < ACROSS; column++) {
    const longitude = -179 + column * 2
    for (let index = 0; index < runs.length; index += 2) {
      if (longitude >= runs[index] && longitude <= runs[index + 1]) mask[band * ACROSS + column] = 1
    }
  }
}
for (let pass = 0; pass < 2; pass++) {
  const before = mask.slice()
  for (let band = 0; band < BANDS; band++) {
    const row = band * ACROSS
    for (let column = 0; column < ACROSS; column++) {
      const left = before[row + ((column + ACROSS - 1) % ACROSS)]
      const right = before[row + ((column + 1) % ACROSS)]
      mask[row + column] = (left + 2 * before[row + column] + right) / 4
    }
  }
}

const REGIONS = [
  ['San Francisco', 37.8, -122.4],
  ['New York', 40.7, -74],
  ['São Paulo', -23.5, -46.6],
  ['London', 51.5, -0.1],
  ['Cape Town', -33.9, 18.4],
  ['Mumbai', 19.1, 72.9],
  ['Singapore', 1.4, 103.8],
  ['Tokyo', 35.7, 139.7],
  ['Sydney', -33.9, 151.2]
]
// Requests, as the two regions each runs between.
const ROUTES = [0, 1, 1, 3, 3, 5, 5, 6, 6, 7, 7, 0, 1, 2, 2, 4, 4, 3, 6, 8, 8, 7, 0, 8, 3, 7]
// Where people live, for the lights: latitude and longitude, in pairs.
// prettier-ignore
const TOWNS = [
  37.8, -122.4, 34, -118.2, 19.4, -99.1, 41.9, -87.6, 40.7, -74, 25.8, -80.2, 45.5, -73.6, 29.8,
  -95.4, 4.7, -74.1, -12, -77, -23.5, -46.6, -22.9, -43.2, -34.6, -58.4, 51.5, -0.1, 48.9, 2.3,
  40.4, -3.7, 52.5, 13.4, 41.9, 12.5, 55.8, 37.6, 41, 29, 30, 31.2, 6.5, 3.4, -1.3, 36.8, -26.2, 28,
  35.7, 51.4, 24.9, 67, 28.6, 77.2, 19.1, 72.9, 13, 77.6, 23.8, 90.4, 13.8, 100.5, 1.4, 103.8, -6.2,
  106.8, 22.3, 114.2, 31.2, 121.5, 39.9, 116.4, 37.6, 127, 35.7, 139.7, 14.6, 121, -33.9, 151.2,
  -37.8, 145, 50.4, 30.5, 59.9, 30.3, 33.6, -7.6, 9, 38.7, -33.9, 18.4, 43.7, -79.4
]

const RADIANS = Math.PI / 180
const TILT = 0.36
const COS_TILT = Math.cos(TILT)
const SIN_TILT = Math.sin(TILT)
// Where the sun is, from the viewer: to the left, a little above, and in front.
const SUN_X = -0.8
const SUN_Y = 0.25
const SUN_Z = 0.55
// Halfway between the sun and the viewer, for the glint on the sea.
const HALF = Math.hypot(SUN_X, SUN_Y, SUN_Z + 1)
const HALF_X = SUN_X / HALF
const HALF_Y = SUN_Y / HALF
const HALF_Z = (SUN_Z + 1) / HALF

function unitX(latitude, longitude) {
  return Math.cos(latitude * RADIANS) * Math.sin(longitude * RADIANS)
}
function unitZ(latitude, longitude) {
  return Math.cos(latitude * RADIANS) * Math.cos(longitude * RADIANS)
}

const townX = []
const townY = []
const townZ = []
for (let index = 0; index < TOWNS.length; index += 2) {
  townX.push(unitX(TOWNS[index], TOWNS[index + 1]))
  townY.push(Math.sin(TOWNS[index] * RADIANS))
  townZ.push(unitZ(TOWNS[index], TOWNS[index + 1]))
}

// What the frame being drawn shares with every pixel of it. These belong to the
// drawing, not to the model: _draw() sets every one of them before it shades.
let width = 1
let height = 1
let centerX = 0
let centerY = 0
let radius = 1
let cosTurn = 1
let sinTurn = 0
let cosDrift = 1
let sinDrift = 0
// Light added on top of the picture, a value for each pixel: the arcs and the regions' rings.
let glow = new Float32Array(1)
// Where the last point landed: across, down, and how far it faces the viewer.
const at = { x: 0, y: 0, facing: 0 }

function hash(x, y, z) {
  let value = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1274126177)
  value = Math.imul(value ^ (value >>> 13), 1274126177)
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296
}

function smooth(from, to, value) {
  const share = Math.max(0, Math.min(1, (value - from) / (to - from)))
  return share * share * (3 - 2 * share)
}

function noise(x, y, z) {
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const z0 = Math.floor(z)
  const fx = x - x0
  const fy = y - y0
  const fz = z - z0
  const sx = fx * fx * (3 - 2 * fx)
  const sy = fy * fy * (3 - 2 * fy)
  const sz = fz * fz * (3 - 2 * fz)
  const a = hash(x0, y0, z0)
  const b = hash(x0 + 1, y0, z0)
  const c = hash(x0, y0 + 1, z0)
  const d = hash(x0 + 1, y0 + 1, z0)
  const e = hash(x0, y0, z0 + 1)
  const f = hash(x0 + 1, y0, z0 + 1)
  const g = hash(x0, y0 + 1, z0 + 1)
  const h = hash(x0 + 1, y0 + 1, z0 + 1)
  const near = a + (b - a) * sx + (c - a + (a - b - c + d) * sx) * sy
  const far = e + (f - e) * sx + (g - e + (e - f - g + h) * sx) * sy
  return near + (far - near) * sz
}

function within(value, from, to, soft) {
  return smooth(from - soft, from + soft, value) * (1 - smooth(to - soft, to + soft, value))
}

// How dry a place is: the Sahara and Arabia, Australia, central Asia, and the smaller deserts.
function desert(latitude, longitude) {
  return Math.max(
    within(latitude, 14, 33, 4) * within(longitude, -17, 58, 5),
    within(latitude, -31, -19, 4) * within(longitude, 116, 146, 5),
    0.85 * within(latitude, 35, 47, 5) * within(longitude, 52, 112, 8),
    0.7 * within(latitude, 25, 37, 6) * within(longitude, -116, -103, 6),
    0.8 * within(latitude, 24, 36, 3) * within(longitude, 58, 72, 4),
    0.7 * within(latitude, -30, -17, 4) * within(longitude, 12, 25, 4),
    0.6 * within(latitude, -50, -38, 4) * within(longitude, -72, -64, 3)
  )
}

// How much land is at a place, 0 to 1, between the grid's points.
function landAt(latitude, longitude) {
  const across = (longitude + 179) / 2
  const down = Math.max(0, Math.min(BANDS - 1, (90 - latitude) / 5 - 0.5))
  const column = Math.floor(across)
  const band = Math.min(BANDS - 2, Math.floor(down))
  const fx = across - column
  const fy = down - band
  const left = (column + ACROSS) % ACROSS
  const right = (column + 1 + ACROSS) % ACROSS
  const a = mask[band * ACROSS + left]
  const b = mask[band * ACROSS + right]
  const c = mask[(band + 1) * ACROSS + left]
  const d = mask[(band + 1) * ACROSS + right]
  return a + (b - a) * fx + (c - a + (a - b - c + d) * fx) * fy
}

// A color from red, green and blue, each 0 to 1 and clamped, as 0xrrggbb.
function rgb(red, green, blue) {
  const r = Math.round(Math.max(0, Math.min(1, red)) * 255)
  const g = Math.round(Math.max(0, Math.min(1, green)) * 255)
  const b = Math.round(Math.max(0, Math.min(1, blue)) * 255)
  return (r << 16) | (g << 8) | b
}

function space(x, y, u, v, d2, time, lit) {
  const away = Math.sqrt(d2)
  // The air past the edge, brightest on the sun's side.
  const side = 0.5 + (0.5 * (u * SUN_X + v * SUN_Y)) / away
  const air = Math.max(0, Math.exp(-(away - 1) * 13) * (0.08 + 0.92 * side * side) - 0.03)
  const seed = hash(x, y, 7)
  const star =
    seed > 0.9945 ? (seed - 0.9945) * 130 * (0.5 + 0.5 * Math.sin(time * 1.7 + seed * 900)) : 0
  return rgb(star + air * 0.22 + lit * 0.45, star + air * 0.5 + lit * 0.8, star * 1.15 + air + lit)
}

// The color of one pixel, from where it is on the picture and the time in seconds.
function shade(x, y, time) {
  const u = (x + 0.5 - centerX) / radius
  const v = (centerY - y - 0.5) / radius
  const d2 = u * u + v * v
  const lit = glow[y * width + x]
  if (d2 >= 1) {
    return space(x, y, u, v, d2, time, lit)
  }
  const z = Math.sqrt(1 - d2)
  const light = u * SUN_X + v * SUN_Y + z * SUN_Z
  const day = smooth(-0.12, 0.28, light)
  // The pixel's place on the planet: the tilt undone, then the turn.
  const y1 = v * COS_TILT + z * SIN_TILT
  const z1 = -v * SIN_TILT + z * COS_TILT
  const px = u * cosTurn - z1 * sinTurn
  const pz = u * sinTurn + z1 * cosTurn
  const latitude = Math.asin(Math.max(-1, Math.min(1, y1))) / RADIANS
  const longitude = Math.atan2(px, pz) / RADIANS
  const north = Math.abs(latitude)

  const rough = noise(px * 7, y1 * 7, pz * 7)
  const amount = landAt(latitude, longitude) + (rough - 0.5) * 0.34
  const land = smooth(0.46, 0.54, amount)
  const frozen =
    latitude < -60 || latitude > 74 || (latitude > 59 && longitude > -58 && longitude < -16)
  const pack = smooth(78, 84, north + rough * 6)

  let red = 0.012
  let green = 0.075
  let blue = 0.24
  const shallow = smooth(0.18, 0.5, amount)
  red += shallow * 0.03
  green += shallow * 0.16
  blue += shallow * 0.2
  if (land > 0) {
    const dry = Math.min(
      1,
      (desert(latitude, longitude) + 0.25 * Math.exp(-(((north - 24) / 11) ** 2))) *
        (0.55 + 0.9 * noise(px * 2.3, y1 * 2.3, pz * 2.3))
    )
    const cold = smooth(48, 70, north)
    let r = 0.1 + 0.52 * dry + 0.3 * cold
    let g = 0.3 + 0.18 * dry + 0.12 * cold
    let b = 0.09 + 0.17 * dry + 0.3 * cold
    const relief = 0.75 + 0.5 * rough
    r *= relief
    g *= relief
    b *= relief
    if (frozen) {
      r = 0.86
      g = 0.9
      b = 0.95
    }
    red += (r - red) * land
    green += (g - green) * land
    blue += (b - blue) * land
  }
  red += (0.8 - red) * pack
  green += (0.86 - green) * pack
  blue += (0.93 - blue) * pack

  // Clouds, drifting a little faster than the ground turns.
  const cx = px * cosDrift - pz * sinDrift
  const cz = px * sinDrift + pz * cosDrift
  const cover =
    (noise(cx * 3.1, y1 * 5.2, cz * 3.1) +
      0.5 * noise(cx * 6.3, y1 * 10.4 + 9, cz * 6.3) +
      0.25 * noise(cx * 12.7, y1 * 21 + 4, cz * 12.7)) /
    1.75
  const cloud = smooth(0.55, 0.78, cover) * 0.85

  // A little light on the night side too, as the moon gives, so the planet keeps its shape.
  const sun = 0.035 + day * (0.3 + 0.7 * Math.max(0, light))
  const glint = Math.max(0, u * HALF_X + v * HALF_Y + z * HALF_Z) ** 240 * (1 - land) * (1 - cloud)
  let outRed = red * sun + glint * 0.75
  let outGreen = green * sun + glint * 0.7
  let outBlue = blue * sun + glint * 0.55
  outRed += (sun - outRed) * cloud
  outGreen += (sun - outGreen) * cloud
  outBlue += (sun * 1.02 - outBlue) * cloud

  // The night side: the towns' lights, and a little of the sea's own blue.
  const night = (1 - day) * (1 - day)
  if (night > 0.02) {
    outBlue += 0.02 * night
    if (land > 0.5 && !frozen) {
      let towns = 0
      for (let index = 0; index < townX.length; index++) {
        const near = px * townX[index] + y1 * townY[index] + pz * townZ[index] - 0.988
        if (near > 0) towns += near * 80
      }
      const grain = hash(Math.floor(longitude * 1.3), Math.floor(latitude * 1.3), 3)
      const scattered = grain > 0.9 && north < 58 ? 0.3 : 0
      const lights = Math.min(1, towns * grain * grain * 1.6 + scattered) * night
      outRed += lights * (1 - cloud * 0.7)
      outGreen += lights * 0.7 * (1 - cloud * 0.7)
      outBlue += lights * 0.32 * (1 - cloud * 0.7)
    }
  }

  // The air, thickest toward the edge.
  const rim = (1 - z) ** 2.2 * (0.2 + 0.8 * day)
  outRed += rim * 0.2 + lit * 0.45
  outGreen += rim * 0.48 + lit * 0.8
  outBlue += rim * 0.95 + lit
  return rgb(outRed, outGreen, outBlue)
}

// Turns a point with the planet, tips it, and puts it on the picture.
function project(x, y, z) {
  const x1 = x * cosTurn + z * sinTurn
  const z1 = -x * sinTurn + z * cosTurn
  const y2 = y * COS_TILT - z1 * SIN_TILT
  at.x = centerX + x1 * radius
  at.y = centerY - y2 * radius
  at.facing = y * SIN_TILT + z1 * COS_TILT
  return at.facing > 0
}

function place(index) {
  const [, latitude, longitude] = REGIONS[index]
  return project(
    unitX(latitude, longitude),
    Math.sin(latitude * RADIANS),
    unitZ(latitude, longitude)
  )
}

function brighten(x, y, amount) {
  const column = Math.floor(x)
  const row = Math.floor(y)
  if (column < 0 || row < 0 || column >= width || row >= height) return
  const index = row * width + column
  glow[index] = Math.max(glow[index], amount)
}

// A request on its way: the stretch of the arc behind its head, lifted off the ground.
function arc(from, to, progress) {
  const [, latitudeA, longitudeA] = REGIONS[from]
  const [, latitudeB, longitudeB] = REGIONS[to]
  const ax = unitX(latitudeA, longitudeA)
  const ay = Math.sin(latitudeA * RADIANS)
  const az = unitZ(latitudeA, longitudeA)
  const bx = unitX(latitudeB, longitudeB)
  const by = Math.sin(latitudeB * RADIANS)
  const bz = unitZ(latitudeB, longitudeB)
  const angle = Math.acos(Math.max(-1, Math.min(1, ax * bx + ay * by + az * bz)))
  const sine = Math.sin(angle)
  if (sine < 0.001) return
  const steps = Math.max(12, Math.round(angle * radius * 2.4))
  for (let step = 0; step <= steps; step++) {
    const along = step / steps
    const behind = progress - along
    if (behind < 0 || behind > 0.5) continue
    const a = Math.sin((1 - along) * angle) / sine
    const b = Math.sin(along * angle) / sine
    const lift = 1 + 0.2 * Math.sin(Math.PI * along)
    if (project((a * ax + b * bx) * lift, (a * ay + b * by) * lift, (a * az + b * bz) * lift)) {
      brighten(at.x, at.y, behind < 0.025 ? 1.3 : 0.8 * (1 - behind * 2))
    }
  }
}

// ── the picture, as text ───────────────────────────────────────────────────

const CSI = '\x1b['
const RESET = CSI + '0m'
// 0 to 255 as text, so a color costs three lookups rather than three conversions.
const BYTE = Array.from({ length: 256 }, (_, n) => String(n))

function channels(color) {
  return BYTE[color >> 16] + ';' + BYTE[(color >> 8) & 255] + ';' + BYTE[color & 255]
}

// The text layer's styles, as SGR parameters. The stage paints its own black, so
// the text over it names its colors too rather than trusting the terminal's.
const pen = (hex, bold) => (bold ? '1;' : '') + '38;2;' + channels(parseInt(hex.slice(1), 16))
const MUTED = pen('#7d8590')
const PLAIN = pen('#c9d1d9')
const BOLD = pen('#f0f6fc', true)
const SKY = pen('#7cc4ff')
const DUSK = pen('#4b62c4')
const SUNLIT = pen('#ffd27a')
const MOONLIT = pen('#6d7fd6')

// A cell filled from the left by one to seven eighths, and from the bottom by one to eight.
const EIGHTHS = ['▏', '▎', '▍', '▌', '▋', '▊', '▉']
const BARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

const count = (n) => Math.round(n).toLocaleString('en-US')

const TITLE =
  '  ' +
  style().bold(true).foreground('#7cc4ff').render('◆ edge') +
  '  ' +
  style().faint(true).render('requests between regions')
const KEYS = '  ←→ turn · space pauses · q quits'

const FPS = 30
const FRAME = 1000 / FPS
// How fast the globe turns: by itself, and with an arrow held. Radians a millisecond.
const SPIN = 0.00005
const STEER = 0.0016
// How long an arrow counts as held after its last press or repeat. It has to
// outlast the wait before a held key starts to repeat — 250 to 660ms, by the
// desktop — or the globe stalls in that gap. The price is that a tap turns for
// this long too, and a held key for this long after it's let go.
const HOLD = 700
// The most time one tick may stand for. A tick that arrives late — the process
// was stopped, the machine slept — moves the scene one step, not all at once.
const STEP = 100

class Earth {
  constructor() {
    this.width = 80
    this.height = 24
    this.turn = 0.45
    this.speed = SPIN
    this.time = 0 // the scene's clock, in milliseconds
    this.last = null // when the last tick fired
    this.due = null // when the next one should
    this.left = -1 // until when, on the scene's clock, each arrow counts as held
    this.right = -1

    // Requests a second, a sample every 200ms, and the two minutes before now.
    this.served = []
    this.total = 0
    this.sampled = 0
    for (let index = 0; index < 120; index++) this._sample(index * 200 - 24000)

    this.sunlit = 0
    this.fps = 0
    this._frames = 0
    this._since = null

    // The stage: the pixels' colors, the text over them, and the rows they
    // make. Empty until the first resize says how big it is.
    this.columns = 0
    this.lines = 0
    this.pixels = new Int32Array(0)
    this.glow = new Float32Array(0)
    this.glyph = []
    this.inks = []
    this.rows = []
  }

  init() {
    return this._tick()
  }

  // The next frame. Frames are due a fixed step apart, counted from when the
  // last was due rather than when it fired, so a timer that runs late doesn't
  // slow every frame after it. If drawing has fallen behind, the next is due at
  // once. A Cmd is only a function, so this one reads the clock when the
  // runtime calls it — after the frame is on the screen — rather than now.
  _tick() {
    const now = this.last ?? Date.now()
    this.due = this.due === null ? now + FRAME : Math.max(now, this.due + FRAME)
    const due = this.due
    return () =>
      new Promise((resolve) => {
        const wait = Math.max(1, Math.min(FRAME, due - Date.now()))
        setTimeout(() => resolve({ type: 'earth.tick', at: Date.now() }), wait)
      })
  }

  update(msg) {
    if (key.matches(msg, 'q', 'ctrl+c')) return [this, quit]

    if (msg.type === 'resize') {
      this.width = msg.width
      this.height = msg.height
      this._layout()
      this._draw()
      return [this, null]
    }

    if (msg.type === 'earth.tick') {
      const delta = this.last === null ? 0 : Math.max(0, Math.min(STEP, msg.at - this.last))
      this.last = msg.at
      this._advance(delta)
      this._count(msg.at)
      this._draw()
      return [this, this._tick()]
    }

    // The arrows only say they're down. The next tick does the turning.
    if (key.matches(msg, 'left')) this.left = this.time + HOLD
    else if (key.matches(msg, 'right')) this.right = this.time + HOLD
    else if (key.matches(msg, 'space')) this.speed = this.speed ? 0 : SPIN
    return [this, null]
  }

  _advance(delta) {
    this.turn += this.speed * delta
    if (this.time < this.left) this.turn += STEER * delta
    if (this.time < this.right) this.turn -= STEER * delta
    this.time += delta
    this.sampled += delta
    if (this.sampled >= 200) {
      this.sampled = 0
      this._sample(this.time)
    }
  }

  _sample(time) {
    this.total =
      41800 +
      5200 * Math.sin(time / 9000) +
      1900 * Math.sin(time / 1700) +
      600 * Math.sin(time / 310)
    this.served.push(this.total)
    if (this.served.length > 120) this.served.shift()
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

  // The header and footer are measured rather than counted, and the stage takes
  // the rows they leave.
  _layout() {
    const chrome = style.height(this._header()) + style.height(this._footer())
    this.columns = this.width
    this.lines = Math.max(1, this.height - chrome)
    const cells = this.columns * this.lines
    this.pixels = new Int32Array(cells * 2)
    this.glow = new Float32Array(cells * 2)
    this.glyph = new Array(cells).fill('')
    this.inks = new Array(cells).fill('')
    this.rows = new Array(this.lines).fill('')
  }

  _header() {
    return TITLE
  }

  _footer() {
    const keys = style.truncate(KEYS, this.width)
    const size = `${this.columns}×${this.lines * 2} pixels`
    // The rate counts the frames of the last second: until one has passed, there is none.
    const told = this.fps ? `${size} · ${this.fps} fps` : size
    // Where it starts once the rate shows, so the size doesn't move when it does.
    const start = this.width - style.width(`${size} · ${FPS} fps`) - 2
    const gap = start - style.width(keys)
    return style()
      .faint(true)
      .render(gap < 2 ? keys : keys + ' '.repeat(gap) + told)
  }

  // Makes the picture for the state as it stands: the light over it, a color
  // for every pixel, the text on top, then a string for each row.
  _draw() {
    if (this.lines === 0) return
    const wide = this.columns >= 120
    const seconds = this.time / 1000
    width = this.columns
    height = this.lines * 2
    glow = this.glow
    cosTurn = Math.cos(this.turn)
    sinTurn = Math.sin(this.turn)
    cosDrift = Math.cos(seconds * 0.012)
    sinDrift = Math.sin(seconds * 0.012)
    radius = Math.min(height * 0.54, width * 0.36)
    centerX = wide ? width * 0.5 - 4 : width / 2
    centerY = height * 0.56

    glow.fill(0)
    for (let route = 0; route < ROUTES.length; route += 2) {
      const progress = ((this.time / 3200 + route * 0.37) % 1) * 1.5
      arc(ROUTES[route], ROUTES[route + 1], progress)
    }
    for (let index = 0; index < REGIONS.length; index++) {
      if (!place(index) || at.facing <= 0.05) continue
      // Each region: a point, and a ring that widens and fades.
      const x = at.x
      const y = at.y
      brighten(x, y, 1.2)
      const phase = (seconds * 0.7 + index * 0.37) % 1
      const reach = 1.5 + phase * Math.max(3, radius * 0.11)
      for (let step = 0; step < 28; step++) {
        const angle = (step / 28) * Math.PI * 2
        brighten(x + Math.cos(angle) * reach, y + Math.sin(angle) * reach, (1 - phase) * 0.3)
      }
    }

    const pixels = this.pixels
    for (let y = 0, index = 0; y < height; y++) {
      for (let x = 0; x < width; x++, index++) pixels[index] = shade(x, y, seconds)
    }

    this.glyph.fill('')
    if (wide) this._panels(seconds)
    for (let line = 0; line < this.lines; line++) this.rows[line] = this._row(line)
  }

  // Writes on the text layer, from a cell rightward. What falls off the stage is dropped.
  _text(x, y, text, ink) {
    if (y < 0 || y >= this.lines) return
    for (const char of text) {
      if (x >= 0 && x < this.columns) {
        this.glyph[y * this.columns + x] = char
        this.inks[y * this.columns + x] = ink
      }
      x++
    }
  }

  // The regions down the right, the totals down the left.
  _panels(seconds) {
    const x = this.columns - 37
    const top = Math.max(1, (this.lines - REGIONS.length * 2 - 2) >> 1)
    this._text(x, top, 'Regions', MUTED)
    this.sunlit = 0
    REGIONS.forEach(([name], index) => {
      const y = top + 2 + index * 2
      place(index)
      // Whether the sun is up there, wherever the region is on the picture.
      const x1 = (at.x - centerX) / radius
      const y2 = (centerY - at.y) / radius
      const up = x1 * SUN_X + y2 * SUN_Y + at.facing * SUN_Z > 0
      if (up) this.sunlit++
      const share = 0.55 + 0.4 * Math.sin(this.time / (1900 + index * 310) + index * 1.7)
      this._text(x, y, up ? '●' : '○', up ? SUNLIT : MOONLIT)
      this._text(x + 2, y, name, at.facing > 0 ? BOLD : PLAIN)
      this._meter(x + 17, y, 11, share, up ? SKY : DUSK)
      this._text(x + 29, y, count(140 + share * 1100), MUTED)
    })

    const left = 3
    const y = Math.max(1, (this.lines - 14) >> 1)
    this._text(left, y, 'Requests / s', MUTED)
    this._text(left, y + 1, count(this.total), BOLD)
    this._sparkline(left, y + 3, 26, 3, this.served, 33000, SKY)
    this._text(left, y + 8, 'In daylight', MUTED)
    this._text(left, y + 9, `${this.sunlit} of ${REGIONS.length} regions`, BOLD)
    this._text(left, y + 11, 'Median latency', MUTED)
    this._text(left, y + 12, `${(27 + 3 * Math.sin(seconds / 5)).toFixed(1)} ms`, BOLD)
  }

  // A bar filled from the left to `value`, 0 to 1, in eighths of a cell.
  _meter(x, y, columns, value, ink) {
    const eighths = Math.round(Math.max(0, Math.min(1, value)) * columns * 8)
    const full = eighths >> 3
    const part = eighths & 7
    for (let column = 0; column < columns; column++) {
      if (column < full) this._text(x + column, y, '█', ink)
      else if (column === full && part) this._text(x + column, y, EIGHTHS[part - 1], ink)
      else this._text(x + column, y, '░', MUTED)
    }
  }

  // A number's recent history as bars, a value a column with the newest at the
  // right, rising in eighths of a cell from `min` to the largest shown.
  _sparkline(x, y, columns, lines, values, min, ink) {
    const shown = values.slice(-columns)
    const range = Math.max(...shown) - min
    if (!(range > 0)) return
    const first = x + columns - shown.length
    shown.forEach((value, column) => {
      let eighths = Math.round(((value - min) / range) * lines * 8)
      for (let line = lines - 1; line >= 0 && eighths > 0; line--) {
        this._text(first + column, y + line, BARS[Math.min(8, eighths) - 1], ink)
        eighths -= 8
      }
    })
  }

  // One row of the stage as a string: text where the text layer has any, and
  // elsewhere two pixels to the cell. A color is only named when it differs
  // from the one in force, so a run of black space costs a byte a cell — but
  // nothing carries over from the row above, because the renderer rewrites
  // rows one at a time, in any order.
  _row(line) {
    const columns = this.columns
    const pixels = this.pixels
    const cell = line * columns
    const upper = line * 2 * columns
    const lower = upper + columns
    let out = ''
    let fg = -1 // the colors in force, -1 for not known
    let bg = -1
    let written = null // the text style in force, null among the pixels
    for (let x = 0; x < columns; x++) {
      const char = this.glyph[cell + x]
      if (char) {
        const ink = this.inks[cell + x]
        if (ink !== written) {
          out += CSI + '0;' + ink + ';48;2;0;0;0m'
          written = ink
        }
        out += char
        continue
      }
      const above = pixels[upper + x]
      const below = pixels[lower + x]
      let sgr = ''
      if (written !== null) {
        sgr = '0'
        written = null
        fg = -1
        bg = -1
      }
      if (above === below) {
        // One color for the whole cell: a space on that background says it,
        // and leaves the foreground as it was.
        if (bg !== above) {
          sgr += (sgr ? ';' : '') + '48;2;' + channels(above)
          bg = above
        }
        out += sgr ? CSI + sgr + 'm ' : ' '
        continue
      }
      if (fg !== above) {
        sgr += (sgr ? ';' : '') + '38;2;' + channels(above)
        fg = above
      }
      if (bg !== below) {
        sgr += (sgr ? ';' : '') + '48;2;' + channels(below)
        bg = below
      }
      out += sgr ? CSI + sgr + 'm▀' : '▀'
    }
    return out + RESET
  }

  // Only joins what update() left: the picture is not made here.
  view() {
    if (this.rows.length === 0) return ''
    return this._header() + '\n' + this.rows.join('\n') + '\n' + this._footer()
  }
}

module.exports = { Earth }

// The model keeps the time, so the Program doesn't: fps 0 draws each update as
// it lands. Under the default 60fps frame timer a picture that takes longer
// than a frame to make is still waiting to be drawn when the next tick lands,
// and every other one is thrown away unseen.
if (require.main === module) new Program(new Earth(), { fps: 0 }).run()
