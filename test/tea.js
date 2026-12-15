// Headless lifecycle test for the tea runtime.
//
// There's no real terminal in CI, so we inject in-memory streams and pass
// `isTTY: true` to force the full escape-sequence path. We then write raw key
// bytes into the input and assert on what the renderer emitted — proving the
// whole loop: setup -> init -> render -> key/update -> render -> quit ->
// restore.
const { test } = require('brittle')
const { PassThrough, Writable } = require('bare-stream')
const { Program, quit, KeyMsg } = require('..')

function captureStream() {
  const chunks = []
  const stream = new Writable({
    write(data, enc, cb) {
      chunks.push(Buffer.from(data))
      cb()
    }
  })
  stream.text = () => Buffer.concat(chunks).toString('utf8')
  return stream
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 15))

test('tea lifecycle: setup, key updates, quit, restore', async (t) => {
  const input = new PassThrough()
  const output = captureStream()

  class Model {
    constructor() {
      this.n = 0
      this.width = 0
    }
    init() {
      return null
    }
    update(msg) {
      if (msg.type === 'resize') this.width = msg.width
      if (msg.type === 'key') {
        if (String(msg) === 'q') return [this, quit]
        if (msg.name === 'up') this.n++
      }
      return [this, null]
    }
    view() {
      return `n=${this.n} w=${this.width}`
    }
  }

  const program = new Program(new Model(), {
    input,
    output,
    isTTY: true,
    width: 80,
    height: 24
  })
  const done = program.run()

  input.write(Buffer.from('\x1b[A')) // up
  await settle()
  input.write(Buffer.from('\x1b[A')) // up
  await settle()
  input.write(Buffer.from('q')) // quit
  const model = await done

  const out = output.text()

  t.is(model.n, 2, 'two up-presses folded into state')
  t.is(model.width, 80, 'initial window size delivered to model')
  t.ok(out.includes('\x1b[?1049h'), 'entered alternate screen on start')
  t.ok(out.includes('n=2'), 'final state rendered')
  t.ok(out.includes('\x1b[?25h'), 'cursor shown again on teardown')
  t.ok(out.includes('\x1b[?1049l'), 'left alternate screen on teardown')
})

test('tea: `cells` reaches the renderer, and is off without it', async (t) => {
  // The option only matters if the Program hands it on. With it, a counter
  // going from 0 to 1 writes the one cell that changed, at its column; without
  // it, the row.
  class Model {
    constructor() {
      this.n = 0
    }
    init() {
      return null
    }
    update(msg) {
      if (msg.type === 'key' && String(msg) === 'q') return [this, quit]
      if (msg.type === 'key' && msg.name === 'up') this.n++
      return [this, null]
    }
    view() {
      return `n=${this.n} of 9`
    }
  }

  const run = async (opts) => {
    const input = new PassThrough()
    const output = captureStream()
    const program = new Program(new Model(), {
      input,
      output,
      isTTY: true,
      width: 40,
      height: 5,
      fps: 0,
      ...opts
    })
    const done = program.run()
    input.write(Buffer.from('\x1b[A')) // up
    await settle()
    input.write(Buffer.from('q'))
    await done
    return output.text()
  }

  const byCell = await run({ cells: true })
  t.ok(byCell.includes('n=0 of 9'), 'the first frame is whole')
  t.ok(byCell.includes('\x1b[1;3H1\x1b[?2026l'), 'then the cell that changed, and no more')
  t.absent(byCell.includes('n=1'), 'so the row is not in the stream')

  const byRow = await run({})
  t.ok(byRow.includes('n=1 of 9'), 'by default the row is written whole')
})

test('tea: ctrl+c surfaces as a key (app decides to quit)', async (t) => {
  const input = new PassThrough()
  const output = captureStream()
  let sawCtrlC = false

  class Model {
    init() {
      return null
    }
    update(msg) {
      if (msg.type === 'key' && String(msg) === 'ctrl+c') {
        sawCtrlC = true
        return [this, quit]
      }
      return [this, null]
    }
    view() {
      return 'waiting'
    }
  }

  const program = new Program(new Model(), { input, output, isTTY: true })
  const done = program.run()

  input.write(Buffer.from('\x03')) // ctrl+c
  await done

  t.ok(sawCtrlC, 'ctrl+c delivered to update as a key chord')
})

test('tea: teardown does not cascade a stream error', async (t) => {
  // Regression: the input used to be input.pipe(decoder). streamx has no
  // unpipe, so destroying one end on teardown destroyed the other with a
  // synthetic "closed before/prematurely" error. We forward bytes manually now.
  const input = new PassThrough()
  const output = captureStream()
  let streamError = null
  input.on('error', (err) => {
    streamError = err
  })

  class Model {
    update(msg) {
      if (msg.type === 'key' && String(msg) === 'q') return [this, quit]
      return [this, null]
    }
    view() {
      return 'x'
    }
  }

  const program = new Program(new Model(), { input, output, isTTY: true })
  const done = program.run()
  input.write(Buffer.from('q'))
  await done
  await settle()

  // Simulate the owned-input teardown of a real TTY: closing input must not
  // reach back into the decoder the program already detached.
  input.destroy()
  await settle()

  t.is(streamError, null, 'no premature-close error during/after teardown')
})

test('tea: suspend hands off the terminal, then resumes and repaints', async (t) => {
  const input = new PassThrough()
  const output = captureStream()
  let suspendedDuringFn = null

  class Model {
    constructor() {
      this.edited = null
    }
    update(msg) {
      if (msg.type === 'key' && String(msg) === 's') {
        return [
          this,
          {
            __suspend: async () => {
              await Promise.resolve()
              suspendedDuringFn = program._suspended
              return { type: 'edited', value: 'hi' }
            }
          }
        ]
      }
      if (msg.type === 'edited') {
        this.edited = msg.value
        return [this, null]
      }
      if (msg.type === 'key' && String(msg) === 'q') return [this, quit]
      return [this, null]
    }
    view() {
      return 'edited=' + (this.edited || '-')
    }
  }

  const model = new Model()
  const program = new Program(model, { input, output, isTTY: true })
  const done = program.run()

  input.write(Buffer.from('s')) // suspend
  await settle()
  input.write(Buffer.from('q')) // quit
  const final = await done

  const out = output.text()
  const enters = out.split('\x1b[?1049h').length - 1
  const leaves = out.split('\x1b[?1049l').length - 1
  t.ok(suspendedDuringFn, 'program was suspended while the fn ran')
  t.is(final.edited, 'hi', 'the suspend result reached update() after resume')
  t.ok(enters >= 2, 'alt-screen re-entered on resume')
  t.ok(leaves >= 2, 'alt-screen left on suspend (and again on teardown)')
  t.ok(out.includes('edited=hi'), 'repainted with the post-resume state')
})

test('tea: restores the terminal even when update throws', async (t) => {
  const input = new PassThrough()
  const output = captureStream()

  class Boom {
    update(msg) {
      if (msg.type === 'key') throw new Error('boom')
      return [this, null]
    }
    view() {
      return 'x'
    }
  }

  const program = new Program(new Boom(), { input, output, isTTY: true })
  const done = program.run()
  input.write(Buffer.from('x')) // triggers the throw

  let error = null
  try {
    await done
  } catch (err) {
    error = err
  }

  const out = output.text()
  t.ok(error && /boom/.test(error.message), 'run() rejects with the error')
  t.ok(out.includes('\x1b[?25h'), 'cursor shown again despite the throw')
  t.ok(out.includes('\x1b[?1049l'), 'left alternate screen despite the throw')
})

test('tea: renders coalesce — many Msgs collapse into few frames', async (t) => {
  const input = new PassThrough()
  const output = captureStream()

  class Counter {
    constructor() {
      this.n = 0
    }
    update(msg) {
      if (msg.type === 'bump') this.n++
      if (msg.type === 'key') return [this, quit]
      return [this, null]
    }
    view() {
      return 'n=' + this.n
    }
  }

  const program = new Program(new Counter(), { input, output, isTTY: true, fps: 60 })

  // Spy on the renderer to count actual writes.
  let renders = 0
  const realRender = program.renderer.render.bind(program.renderer)
  program.renderer.render = (view) => {
    renders++
    return realRender(view)
  }

  const done = program.run()
  // A burst within a single frame: these should collapse to one flush.
  for (let i = 0; i < 20; i++) program.send({ type: 'bump' })
  program.send({ type: 'quit' })
  await done

  t.ok(renders <= 3, `20 updates coalesced into ${renders} frames`)
  t.ok(output.text().includes('n=20'), 'final state still rendered')
})

// The frame pacing tests below ask *when* a frame goes out, so they watch the
// renderer directly (the capture stream sees a write a turn later) and step the
// loop without letting a timer fire.
class Bumps {
  constructor() {
    this.n = 0
  }
  update(msg) {
    if (msg.type === 'bump') this.n++
    return [this, null]
  }
  view() {
    return 'n=' + this.n
  }
}

function paced(opts) {
  const program = new Program(new Bumps(), {
    input: new PassThrough(),
    output: captureStream(),
    isTTY: true,
    ...opts
  })
  const views = []
  const render = program.renderer.render.bind(program.renderer)
  program.renderer.render = (view) => {
    views.push(view)
    return render(view)
  }
  return { program, views, done: program.run() }
}

// Long enough for the loop to take every Msg already queued; no timer can fire.
async function turn() {
  for (let i = 0; i < 50; i++) await null
}

const bump = { type: 'bump' }

test('tea: a Msg on its own is drawn at once, not a frame later', async (t) => {
  const { program, views, done } = paced()
  await settle()
  const before = views.length

  program.send(bump)
  await turn()

  t.is(views.length, before + 1, 'one frame, with no timer in the way')
  t.is(views[views.length - 1], 'n=1')

  program.quit()
  await done
})

test('tea: Msgs that arrive together are drawn together, at once', async (t) => {
  const { program, views, done } = paced()
  await settle()
  const before = views.length

  for (let i = 0; i < 3; i++) program.send(bump)
  await turn()

  t.is(views.length, before + 1, 'one frame for the three')
  t.is(views[views.length - 1], 'n=3', 'and it is the whole burst, not its first Msg')

  program.quit()
  await done
})

test('tea: Msgs arriving faster than the frame rate wait for the next frame', async (t) => {
  // 200ms frames, so a slow machine cannot drift into the next one mid-test.
  const { program, views, done } = paced({ fps: 5 })
  await settle()

  // The schedule keeps one frame in hand, so after a pause as many as two Msgs
  // in a row are drawn at once. Whichever of these two is held, a third is.
  for (let i = 0; i < 2; i++) {
    program.send(bump)
    await turn()
  }
  const before = views.length

  program.send(bump)
  await turn()
  program.send(bump)
  await turn()
  t.is(views.length, before, 'held: the next frame is not due')

  await new Promise((resolve) => setTimeout(resolve, 400))
  t.is(views.length, before + 1, 'and drawn together when it is')
  t.is(views[views.length - 1], 'n=4')

  program.quit()
  await done
})

test('tea: a clock stepping backwards does not hold a frame', async (t) => {
  const now = Date.now
  t.teardown(() => {
    Date.now = now
  })

  const { program, views, done } = paced()
  await settle()

  program.send(bump)
  await turn()

  // The next frame is now due a few ms into what has just become the future.
  Date.now = () => now() - 60 * 60 * 1000
  program.send(bump)
  await turn()
  Date.now = now

  t.is(views[views.length - 1], 'n=2', 'drawn without waiting an hour for the clock')

  program.quit()
  await done
})

test('KeyMsg.is compares the whole chord', (t) => {
  const key = (name, mods = {}) =>
    new KeyMsg({ name, sequence: '', ctrl: false, meta: false, shift: false, ...mods })

  t.ok(key('up').is('up'))
  t.ok(key('up', { ctrl: true }).is('ctrl+up'))
  t.absent(key('up', { ctrl: true }).is('up'), 'a modifier makes a different chord')
  t.absent(key('up', { shift: true }).is('up'))
  t.absent(key('up').is('ctrl+up'))

  t.ok(key('escape').is('esc'), 'esc is an alias of escape')
  t.ok(key('escape').is('escape'))
  t.ok(key('return').is('enter'), 'enter is an alias of return')
  t.ok(key('return').is('return'))
  t.ok(key('escape', { ctrl: true }).is('ctrl+esc'), 'aliases apply inside a chord')

  // The decoder reports a lone Esc as meta; only \x1b\x1b is alt+escape.
  const lone = key('escape', { sequence: '\x1b', meta: true })
  t.is(lone.toString(), 'escape', 'a lone esc is not alt+escape')
  t.ok(lone.is('esc'))
  t.absent(lone.is('alt+esc'))
  t.ok(key('escape', { sequence: '\x1b\x1b', meta: true }).is('alt+esc'), 'esc esc is alt+escape')

  // The decoder reports Shift+G as name 'g' with shift set.
  const G = key('g', { sequence: 'G', shift: true })
  t.is(G.toString(), 'G', 'a shifted letter is its capital')
  t.ok(G.is('G'))
  t.absent(G.is('g'), 'G is not g')
  t.absent(key('g', { sequence: 'g' }).is('G'), 'g is not G')
  t.ok(key('g', { sequence: '\x1bG', meta: true, shift: true }).is('alt+G'))

  t.ok(key('c', { ctrl: true }).is('q', 'ctrl+c'), 'any of several chords')
  t.absent(key('c', { ctrl: true }).is('c'), 'ctrl+c is not c')
})
