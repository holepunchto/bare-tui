# canvas

A picture you draw yourself: pixels, two to a cell, with text over them. Static
like [progress](progress.md): there are no messages to route. Draw into it from
`update` and put `view()` in your layout.

[← all components](../README.md#components)

## Usage

```js
const { canvas, style } = require('bare-tui')

const chart = canvas.create({ width: 40, height: 10 }) // 40 × 20 pixels

// in update, when the data changes:
chart.clear()
chart.fill(0, 0, 40, 20, 0x0a0a0a) // a ground
values.forEach((value, x) => {
  for (let y = 19; y > 19 - value; y--) chart.set(x, y, 0x52a8ff)
})
chart.text(1, 0, 'Requests', { fg: 0xffffff, bold: true })
this.picture = chart.view()

// in view:
style.joinHorizontal(style.position.top, sidebar, this.picture)
```

A cell is either two pixels, one above the other — drawn as a half block, `▀`,
in the upper pixel's color on the lower's — or a glyph. So a canvas of `width` ×
`height` cells is a picture of `width` × `height * 2` pixels, each about square.

`view()` is always exactly `height` lines of exactly `width` cells, whatever was
drawn, so it joins with `style.joinHorizontal` / `joinVertical` like any other
block and never moves the layout around it.

## Options

| Option   | Default | Description                                                |
| -------- | ------- | ---------------------------------------------------------- |
| `width`  | `0`     | Cells across, which is also pixels across                  |
| `height` | `0`     | Rows of cells: half the pixels down                        |
| `levels` | `256`   | Shades of each channel the pixels are written in, 2 to 256 |
| `dither` | `false` | Dither between those shades, to keep a gradient smooth     |

## Colors

A color is a number, `0xRRGGBB`, so pixels can be mixed and compared cheaply.
They are written as 24-bit color, which wants a truecolor terminal.

- `canvas.NONE` — no color: the terminal's own, for a pixel, a glyph or its
  ground.
- `canvas.rgb(red, green, blue)` → color, from channels of 0–255.
- `canvas.mix(from, to, share)` → the color `share` of the way from one to the
  other, 0 to 1.

## API

Every drawing method returns the canvas, so calls chain.

### Pixels

`x` runs across and `y` down, in pixels. A position between pixels is the pixel
it falls in, and anything off the canvas is ignored.

- `set(x, y, color, alpha = 1)` — colors a pixel. With `alpha` under 1 the color
  is blended over what is there; a pixel nothing was drawn on blends as black,
  so fill a ground first if yours is another color.
- `fill(x, y, width, height, color)` — colors a rectangle of pixels.
- `pixel(x, y)` → the color there, or `canvas.NONE`.
- `pixels` — the pixels themselves, an `Int32Array` with `width` to a row and
  `height * 2` rows: `pixels[y * width + x]`. Writing to it is the way to shade
  every pixel of a frame without a call for each. `setSize` replaces it.

### Text

`x` and `row` are in cells.

- `text(x, row, string, ink, clip)` — one line of text, from a cell rightward,
  in place of the pixels of the cells it covers.
  - `ink` is `{ fg, bg, bold, faint, italic, underline, reverse, strikethrough }`,
    all optional. Without a `bg` the text stands on the picture: its ground is
    the color of the pixels it covers. `bg: canvas.NONE` is the terminal's.
  - `clip` is `{ x, y, width, height }` in cells, and keeps the text inside a
    panel.

Text takes the cells it measures and no others. A wide glyph (CJK, most emoji)
takes two, or becomes a space where only one is left; escape sequences, newlines
and other control characters are dropped. So `string` is plain text — to show
another component's styled output, join it beside the canvas rather than
writing it onto it.

Text stays over the picture until `clear()`: pixels drawn afterwards go under
it.

### The rest

- `clear(color = canvas.NONE)` — nothing drawn: no text, every pixel `color`.
- `setSize(width, height)` — a new size, e.g. on a resize message. The picture
  starts again, and `pixels` is a new array.
- `view()` → the picture as a string. It is made afresh on every call, so for a
  picture of any size call it where you draw, in `update`, and have your `view`
  return the string.
- `row(line, from = 0, to = width)` → one row as a string, or the cells of it
  from `from` up to `to`.

## Animating

Drive a moving picture with the `frame` command, and draw once per frame: see
[Animation](../README.md#animation).

Every row of a picture that moves changes on every frame, so start the program
with [`cells: true`](../README.md#rewriting-cells-rather-than-rows): the
renderer then rewrites the cells that changed rather than each row whole.

### Fewer colors

After that, what is left to send is mostly shades that moved a little: a glow
or a slow gradient is a new color in every cell of it on every frame. Writing
the picture in fewer colors lets most of those cells stay as they are:

```js
canvas.create({ width, height, levels: 32 }) // 32 shades a channel, not 256
```

| per frame, 200×60, `cells: true` | 24-bit | `levels: 32` |
| -------------------------------- | ------ | ------------ |
| `examples/service-dashboard.js`  | 35KB   | 14KB         |
| `examples/earth.js`              | 73KB   | 26KB         |

Each pixel is written as the nearest of the shades there are. Flat color moves
by an amount nobody sees (at 32 levels, four parts in 255 at most); a long, dark
gradient shows as bands. `dither: true` trades the bands for a fine 4 × 4
pattern, which stays put from frame to frame. It costs nothing extra with
`cells: true`, but without it a dithered picture is _more_ to send than an
undithered one, since no two neighbors in a row share a color.

It is the picture that changes, so it is off unless asked for, and it can be set
at any time (`chart.levels = 32`): `pixels` and `pixel()` keep the colors they
were given, and an ink's `fg` and `bg` are always written as given.

The examples: [`examples/earth.js`](../examples/earth.js)
shades every pixel through `pixels`;
[`examples/service-dashboard.js`](../examples/service-dashboard.js) draws charts,
a heat map and all of its text on one canvas.
