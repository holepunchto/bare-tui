# Building apps with bare-tui

Guidance for an AI (or human) building a terminal app **on top of** bare-tui.
This is not API reference — the [README](README.md) and [`docs/`](docs) cover
that, and each shipped component's source is short and meant to be read. This
file captures the patterns and traps that show up once an app grows past a
single screen. The [`examples/claude-code.js`](examples/claude-code.js) demo
exercises most of them in one place; reach for it as a worked reference.

## The shape of every app

bare-tui is [The Elm Architecture](https://guide.elm-lang.org/architecture/):

- **model** — a class holding all state. Mutating `this` is idiomatic.
- **`init() -> Cmd | null`** — the first command to run (timers, IO, a spinner).
- **`update(msg) -> [model, Cmd]`** — fold one message into new state. Return
  `[this, cmd]`; a bare `this` means "no command".
- **`view() -> string`** — render state to a string. **Keep it pure.** Do not
  mutate state, start work, or rebuild caches in `view()` — it can be called
  more than once per logical change, and side effects there cause flicker and
  heisenbugs. Compute in `update()`, render in `view()`.

Everything that happens is a message. Keystrokes, resizes, timer fires, async
results — all arrive through `update`. If you find yourself reaching for a
callback or an `await` inside `update`, you want a **Cmd** instead (below).

## Composing components (the thing you'll do constantly)

A component is just a model. To embed one: hold it as a field, route messages
into it, and thread its returned Cmd back up.

```js
update(msg) {
  if (msg.type === 'spinner.tick') {
    const [s, cmd] = this.spinner.update(msg)
    this.spinner = s
    return [this, cmd]          // thread the child's Cmd up to the Program
  }
  ...
}
```

In a larger app you'll have many components. Two rules keep this sane:

- **Gate input on focus.** Only the focused component should consume keys. The
  built-ins already no-op when unfocused (`textinput`, `autocomplete`, …), so
  you can broadcast a key to several and only the focused one reacts — but for
  your own components, follow the same contract.
- **Route by message type first, then broadcast the rest.** Handle the messages
  _you_ own (keys you bind, your own tagged msgs), then forward everything else
  to the active child. Don't try to demultiplex every key at the top level.

When you build your own component, copy the closest built-in and keep its
conventions: a `create()` factory, `update -> [model, cmd]` / `view -> string`,
ignore unrelated messages, gate on a `focused` flag, define keymaps with
`key.binding`, stay style-agnostic, and do animation/IO through Cmds.

## Commands, async, and the stale-result trap

A `Cmd` is `() => Msg | Promise<Msg> | null`. The runtime runs it _off_ the
update path and feeds the result back as a message. This is how you do timers,
network, disk, or worker IPC without blocking the UI. `init`/`update` return
Cmds; results come back as messages.

The trap that bites every non-trivial app: **an async result can arrive after
the state it was for is gone** — the user cancelled, navigated away, restarted
the operation, or a newer request superseded it. If you blindly apply it, you
get flicker, double-application, or a "ghost" of cancelled work.

The fix is a **generation/run id**. Stamp each operation with an id, capture
that id _when you issue the Cmd_, and ignore results whose id is stale:

```js
// issuing — capture the CURRENT id in the closure, do NOT read this.runId at fire time
_tick(ms) {
  const id = this.runId
  return tick(ms, () => ({ type: 'agent.advance', id }))
}

// handling — drop anything from a superseded run
if (msg.type === 'agent.advance') {
  if (msg.id !== this.runId) return [this, null]   // stale: cancelled or restarted
  ...
}

// cancelling/restarting — just bump the id; in-flight Cmds become stale
_interrupt() { this.runId++; this.busy = false; ... }
```

Capturing `id` at _issue_ time is the whole point — if your closure reads
`this.runId` at _fire_ time, a cancel that bumped the id will make the stale
result look current. The shipped `spinner` uses exactly this pattern
(`id` + monotonic `tag`) so a second spinner's ticks or a late/duplicate tick
can't double-drive its loop. Mirror it for your own loops.

Other Cmd notes:

- `batch(a, b)` runs Cmds concurrently; `sequence(a, b)` runs them in order.
- `repaint` forces a full repaint. You need it only when something outside the
  renderer has drawn to the terminal; resize, `suspend` and (with `focus: true`)
  focus-in already repaint on their own.
- `tick(ms, fn)` is a relative delay; `every(ms, fn)` aligns to the wall clock
  so repeated timers don't drift; `frame(fps, fn)` paces an animation (see
  below). Re-issue from `update` to repeat.
- Errors thrown in a Cmd arrive as `{ type: 'error', error }` — handle them in
  `update` rather than letting the loop crash.

## Animation

A frame clock is a re-issued `frame`. Each frame is due a period after the last
one was due, so the loop neither drifts nor bunches up, and a loop that has
fallen behind gets its next frame at once:

```js
_tick() {
  return frame(60, (date) => ({ type: 'app.frame', at: date.getTime() }))
}
```

- **Move the scene by elapsed time, not by tick count.** Frames run late (a slow
  frame, a busy terminal). Advance by `msg.at - this.last` — with `last`
  starting out `null`, or the first frame moves by `NaN` — and clamp it (100ms
  is plenty) so a `suspend` or a stopped process doesn't play out all at once
  on return.
- **Make the picture in `update`, and have `view` return the string.** `view()`
  runs for every Msg that gets a frame, including the ones that changed
  nothing. Rebuilding a screen of pixels there, or even re-joining its rows,
  is paid on every keystroke and pointer report.
- **Leave `fps` alone.** The Program draws a Msg the moment nothing else is
  queued, and only limits the rate, so a 60Hz loop gets all 60 of its frames.
  `fps: 0` is for tests: it renders once per Msg, so a paste of 250 characters
  is 250 full renders.
- **`every` is for the wall clock, not for frames.** It waits for the next
  boundary, so a frame that takes 18ms at 60fps is drawn 30 times a second,
  where `frame` manages 53. Keep it for a clock face or a once-a-second sample.
- **A loop you can stop needs the run id** from the section above: `frame`
  can't be cancelled, so the tick in flight when you pause still lands.

## Layout that survives the diff renderer

The renderer only repaints lines that changed, and components like `viewport`
emit a **fixed number of lines** every frame. This is fast, but it means
**layout stability matters**: if the number or position of lines shifts when it
doesn't need to, you get visible reflow and flicker.

Concrete consequences for a larger app:

- **Compute fixed regions from the window size.** On `resize`, derive your
  layout: e.g. `bodyHeight = totalHeight - headerHeight - footerHeight`, and
  size the scrolling component to `bodyHeight`. Everything flows from the
  `{ type: 'resize', width, height }` message.
- **Measure your chrome, don't count it.** `headerHeight`/`footerHeight` are
  tempting to hardcode as a line-count constant (`height - 6`, `height - 4`).
  That constant silently goes stale the moment you add a line to the header,
  the footer, or a border — and the whole view then renders **one line taller
  than the terminal**. The renderer trims the overflow rather than let it
  scroll the screen, so this no longer corrupts the display, but the bottom row
  of your layout just silently vanishes (usually the footer, which is the last
  place you'd look). Render the header/footer first and measure the real height
  with `style.height(box)` instead of a hand-counted number:
  ```js
  _layout() {
    this.headerH = style.height(this._header())
    this.footerH = style.height(this._footer())
    this.body.height = Math.max(3, this.height - this.headerH - this.footerH)
  }
  ```
  This only works if `_header()`/`_footer()` don't themselves depend on
  `body.height` — keep the dependency one-directional (chrome sizes the body,
  never the reverse).
- **Don't let transient UI resize the layout.** A dropdown, toast, or hint that
  appears on a keystroke should not push the rest of the screen around. Prefer
  to **overlay** it onto a region you already reserved rather than inserting
  lines. (The demo floats its command menu over the bottom rows of the
  transcript instead of inserting it above the input — so opening the menu never
  shifts anything.)
- **Pin widths with `.width(n)`.** A bordered box sized to its content jitters
  as content changes; a box pinned to the pane width keeps its right border on
  the screen edge. Short/blank lines pad out to the width.

## Pictures: the canvas

For what text can't say — a chart, a heat map, a gradient — draw on a `canvas`:
pixels two to a cell, with text over them ([docs](docs/canvas.md)). It is a leaf
like any other block: `view()` is exactly `height` lines of `width` cells, so it
joins with the `style` helpers and can't push the layout around.

- **Draw in `update`, keep the string.** `canvas.view()` builds the whole
  picture on every call. Call it once where you draw, store the result, and
  return that from `view()`.
- **Size it from the layout.** On `resize`, measure the chrome, `setSize` the
  canvas to what is left, and redraw: a new size starts the picture again.
- **Only pictures need pixels.** A table, a list or a status line beside a
  chart is still a `table`, a `list` or a styled string, joined next to the
  canvas. Draw text _on_ the canvas only where it sits over the picture
  (labels, axes, a tooltip).
- **Text on a canvas is plain.** `text()` takes a string and an ink and drops
  escape sequences, so another component's styled output can't be written onto
  it. Join it beside the canvas instead.
- **Shade through `pixels`.** A picture that colors every pixel every frame
  should write the `Int32Array` directly; `set()` is a call per pixel.
- **Colors are numbers** (`0xRRGGBB`), not the names and `#hex` strings `style`
  takes, and they are written as 24-bit color.
- **A picture that moves wants `cells: true`.** Every row of it changes every
  frame, and the renderer rewrites a changed row whole.
  `new Program(model, { cells: true })` has it rewrite only the cells that
  differ: a third to a half of the bytes, which is the frame rate on a slow
  terminal or over ssh. A row with an emoji, a wide glyph or an escape that
  isn't plain styling is still rewritten whole.
- **Then fewer colors, if it is still too much.** A glow or a slow gradient is
  a new color in every cell on every frame. `canvas.create({ levels: 32 })`
  writes 32 shades a channel rather than 256, so most of those cells stay put:
  less than half the bytes again. It changes the picture slightly (long dark
  gradients band; `dither: true` trades that for a fine pattern), so decide it
  by looking. Dither only together with `cells: true`.

## Text, width, and ANSI (measure visible cells, never `.length`)

Once you add color and borders, naive string math breaks. bare-tui's `style`
measures **visible width** — it ignores ANSI escapes and counts wide glyphs
(CJK, most emoji) as two cells.

- **Use `style.width(s)` / `style.truncate(s, n)` for any layout math**, not
  `s.length` or `s.slice`. A string with color codes has a `.length` far larger
  than what the user sees.
- **`viewport` truncates with a naive slice.** Its `view()` does
  `line.slice(0, width)`, which will cut an ANSI escape in half if your content
  is styled. If your viewport content contains color, **leave `width = 0`** and
  pre-wrap/pre-truncate the content yourself (ANSI-aware) before `setContent`.
- **Order of wrapping vs. styling is a real bug source.** If you word-wrap text
  and _then_ apply inline styling per line, a styled span that straddles a line
  break leaks its markers (`**bold**` → a stray `**`) or bleeds its SGR onto the
  rest of the line. Options, cheapest first: (a) keep styled spans unbreakable
  during wrap — the demo pins the spaces inside `**…**`/`` `…` `` to a
  non-breaking space so `wrap` won't split them, then styles and restores; or
  (b) wrap on plain text and re-open/close the active SGR at each line boundary.
  Either way, decide deliberately — don't wrap styled text and hope.

## Scrolling, focus, and "busy" state

For any app with a scrolling transcript/log plus a live input:

- **Follow-the-bottom.** Track a `follow` flag = "is the viewport at the
  bottom". On new content, `gotoBottom()` only while following; when the user
  scrolls up, stop following so you don't yank them back down. Re-enable follow
  when they scroll back to the bottom (or on a new submit).
- **Disable input while working.** When a long operation is running, route only
  scroll and interrupt keys; ignore text input. Show a distinct "busy" footer so
  it's obvious the field is inert. Re-focus the input when the operation ends or
  is interrupted.
- **Handle the global keys first.** Match `ctrl+c` (and your interrupt key)
  before routing to children, so a stuck child can't swallow the escape hatch. A
  common idiom: `ctrl+c` interrupts when busy, quits when idle. Use
  `key.matches(msg, …)` — it's null- and type-safe, so you don't have to guard
  `msg.type === 'key'` first.
- **Terminal focus is not component focus.** Everything above is about which of
  _your_ widgets owns the keys. `new Program(model, { focus: true })` is a
  different axis: the terminal reports whether its _window_ has the OS's
  attention, as `{ type: 'focus', focused }`. Three rules if you use it:
  **assume you start focused** (reports are transitions — nothing is sent until
  the focus changes), **never gate startup on one** (plenty of terminals never
  send any: Terminal.app, `screen`, and tmux without `focus-events on`), and if
  you pause an animation on blur, **re-issue its tick Cmd on focus** — a stopped
  tick loop never restarts itself, and the tick that was in flight when you
  blurred will still land, so stamp it with the run-id pattern above or you'll
  end up with two loops driving one spinner.

## Testing headlessly (do this — it's a first-class path)

bare-tui runs with no real terminal. Drive a `Program` with injected streams and
assert on what it renders:

```js
const { PassThrough, Writable } = require('bare-stream')
const program = new Program(model, { input, output, isTTY: true, width: 80, height: 24, fps: 0 })
```

- **`fps: 0` renders synchronously per update** — exactly one frame per Msg,
  so the frames are deterministic. The default paces them instead: it folds
  Msgs that are queued together into one frame, and holds the rest to the
  frame rate. That is what an app wants and a test doesn't.
- **Assert on `stripAnsi(output)`** for visible text; unit-test components by
  calling `update(msg)` and checking state or `view()` directly.
- **The output is a diff stream, not a screen buffer.** A capture accumulates
  only the lines that _changed_. So "string appeared at some point" is reliable;
  "string is absent now" is not — re-rendering identical content emits nothing,
  so you can't prove a line is gone by its absence from the capture. For
  current-screen assertions, snapshot `stripAnsi(model.view())` instead of the
  stream.
- **With `cells: true` the stream is narrower still**: the cells that changed,
  not the rows. `n=0` becoming `n=20` writes a `20`, so even "string appeared"
  stops holding. Leave it off in a test that reads the stream — pass the option
  through from where the app is started, not from the model — or assert on
  `model.view()`.
- **Mock IO by injection.** Components that touch the outside world take their
  deps as parameters (e.g. `filepicker.mock(tree)` gives an in-memory fs). Build
  your own components the same way so they're testable with zero real IO.
- A lone `esc` byte may not decode to a key without a follow-up byte; prefer a
  concrete chord (or `ctrl+c`) when scripting interrupts in tests.

## Keep the model importable, and start it from an entry file

A file that ends in `new Program(new App()).run()` can't be imported: it runs
and grabs the TTY on require. Put the model in a module that only exports it,
and start it from a small entry file:

```js
// app.js
module.exports = { App }

// main.js: what you run, and what you build
const { Program } = require('bare-tui')
const { App } = require('./app')

new Program(new App(), { mouse: true }).run()
```

Now a test can `require('./app')`, construct `App`, and drive it with injected
streams, `bare main.js` runs it, and `bare-build --format executable main.js`
makes an executable of it (see the [README](README.md#building-an-executable)).

Don't do both in one file with `if (require.main === module)`. It works under
`bare`, but in an executable the main module is the bundle the app was packed
into, so the guard is never true: the build succeeds, and the executable draws
nothing and exits 0. The examples in this repo are each a single file that
starts itself, as nothing imports them.

## Quick gotcha checklist

- Side effects in `view()` → flicker. Compute in `update`.
- `fps: 0` outside a test → every Msg pays a full render, and a paste stalls an
  animation. The default already draws a lone Msg at once.
- An animation stepped by tick count → it runs slow whenever frames are late or
  skipped. Step it by the time between ticks.
- Async result applied after cancel → ghost state. Use a run id, captured at
  issue time.
- `.length`/`.slice` on styled strings → broken layout. Use `style.width` /
  `style.truncate`.
- Styled viewport content with `width > 0` → cut escape sequences. Set
  `width = 0` and pre-wrap.
- Wrap-then-style → leaked markers / bleeding color. Keep spans unbreakable or
  re-balance SGR per line.
- Transient UI inserting lines → whole-screen reflow. Overlay onto a reserved
  region instead.
- Child component swallowing `ctrl+c` → no escape hatch. Match global keys
  first.
- Forgetting to thread a child's Cmd up → its animation/IO silently never runs.
- The start guarded by `if (require.main === module)` → an executable built
  from that file draws nothing and exits 0. Start the Program from an entry
  file that always runs.
- Pausing a loop on terminal blur without re-issuing its Cmd on focus → the
  animation never comes back (or comes back twice). Bump the run id.
- Hardcoded chrome-line count in a height formula → view renders one line
  taller than the terminal, and the renderer silently trims the bottom row off
  your layout. Measure with `style.height(box)` instead.
- A line built with `.slice()`/`.length` against the terminal width → it can
  still be far wider than it looks (escapes are free, wide glyphs cost two), and
  a `\n` smuggled in from an error message or a peer adds a whole row. Both get
  trimmed by the renderer rather than wrapping, so the symptom is content
  quietly going missing. Budget with `style.truncate` / `style.width`, and strip
  newlines out of anything you render as a single line.
- Something else wrote to the terminal (a native library logging to fd 1, a
  spawned child) → those rows are stale and the diff renderer can't know.
  `return [model, repaint]`, or `program.repaint()` from outside the loop.
