// Tests for Cmd/Msg ergonomics: sequence ordering (incl. nested batch + nulls),
// batch concurrency, wall-clock `every`, the `frame` clock, and the key matcher.
const { test } = require('brittle')
const { PassThrough, Writable } = require('bare-stream')
const { Program, quit, batch, sequence, every, frame, key, KeyMsg } = require('..')

// Run a model headlessly to quit, discarding rendered output.
function run(model) {
  const input = new PassThrough()
  const output = new Writable({ write: (d, e, cb) => cb() })
  return new Program(model, {
    input,
    output,
    isTTY: true,
    width: 80,
    height: 24
  }).run()
}

// A Cmd that resolves to a 'mark' Msg after `delay`ms.
const mark =
  (id, delay = 0) =>
  () =>
    new Promise((r) => setTimeout(() => r({ type: 'mark', id }), delay))

test('sequence: ordered, awaits nested batch, skips nulls', async (t) => {
  const order = []

  class Model {
    init() {
      return sequence(
        mark('a', 20), // longer delay than b...
        null, // nulls are skipped, not called
        mark('b', 5), // ...yet b must still come after a
        batch(mark('c', 15), mark('d', 0)), // both before the next step
        mark('e', 0)
      )
    }
    update(msg) {
      if (msg.type === 'mark') {
        order.push(msg.id)
        if (msg.id === 'e') return [this, quit]
      }
      return [this, null]
    }
    view() {
      return ''
    }
  }

  await run(new Model())

  t.alike(order.slice(0, 2), ['a', 'b'], 'steps ran in order despite delays')
  t.ok(order.indexOf('c') > 1 && order.indexOf('d') > 1, 'batch ran after b')
  t.is(order[order.length - 1], 'e', 'final step waited for the batch')
  t.is(order.length, 5, 'every non-null step ran exactly once')
})

test('batch: cmds run concurrently, not serially', async (t) => {
  const start = Date.now()
  let finished = 0
  let elapsed = 0

  const slow = (id) => () => new Promise((r) => setTimeout(() => r({ type: 'mark', id }), 40))

  class Model {
    init() {
      return batch(slow('x'), slow('y'))
    }
    update(msg) {
      if (msg.type === 'mark' && ++finished === 2) {
        elapsed = Date.now() - start
        return [this, quit]
      }
      return [this, null]
    }
    view() {
      return ''
    }
  }

  await run(new Model())

  t.is(finished, 2, 'both batch cmds delivered')
  t.ok(elapsed < 80, `concurrent (~40ms), not serial 80ms — was ${elapsed}ms`)
})

test('every: re-issued to produce repeated, aligned ticks', async (t) => {
  let beats = 0
  const beat = () => every(25, () => ({ type: 'beat' }))

  class Model {
    init() {
      return beat()
    }
    update(msg) {
      if (msg.type === 'beat') {
        if (++beats >= 3) return [this, quit]
        return [this, beat()]
      }
      return [this, null]
    }
    view() {
      return ''
    }
  }

  await run(new Model())
  t.is(beats, 3, 'every repeated when re-issued from update')
})

test('every: a period between whole milliseconds still ticks once per period', async (t) => {
  // 1000 / 60 is what an animation asks for. Each tick belongs to a boundary of
  // its own, so twelve of them cannot span less than ten whole periods however
  // the timers behave; a tick that fires twice in a period halves that.
  const period = 1000 / 60
  const beat = every(period, (date) => date.getTime())

  const times = []
  for (let i = 0; i < 12; i++) times.push(await beat())

  const span = times[11] - times[0]
  t.ok(span >= 10 * period, `12 ticks spanned ${span}ms, at least ${Math.ceil(10 * period)}`)
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The frame tests each use a rate of their own: a schedule is kept per rate,
// and they shouldn't inherit one another's.
test('frame: frames come a period apart, however promptly they are asked for', async (t) => {
  const period = 1000 / 50
  const next = frame(50, (date) => date.getTime())

  // Re-issued the instant each one fires, as a loop does. Each is due a period
  // after the one before, so ten cannot take less than eight periods even if
  // the first of them fires late.
  const times = []
  for (let i = 0; i < 10; i++) times.push(await next())

  const span = times[9] - times[0]
  t.ok(span >= 8 * period, `10 frames spanned ${span}ms, at least ${8 * period}`)
})

test('frame: a loop that has fallen behind gets its next frame at once', async (t) => {
  // 200ms frames. every() would hold this one back to the next boundary, up to
  // a whole period away; half a period is ample room for a timer of none.
  const next = frame(5, (date) => date.getTime())
  await next()
  await sleep(250) // a frame that took longer than its period

  const asked = Date.now()
  const waited = (await next()) - asked
  t.ok(waited < 100, `the overdue frame came after ${waited}ms`)
})

test('frame: loops at the same rate share a frame', async (t) => {
  // 250ms frames. The second loop asks 60ms after the first and gets the same
  // frame, not one of its own a period behind it.
  const stamp = (date) => date.getTime()
  await frame(4, stamp)()

  const first = frame(4, stamp)()
  await sleep(60)
  const second = frame(4, stamp)()

  const apart = Math.abs((await second) - (await first))
  t.ok(apart < 125, `the two fired ${apart}ms apart`)
})

test('key matcher: is() and key.matches()', (t) => {
  const mk = (k) => new KeyMsg({ ctrl: false, meta: false, shift: false, sequence: '', ...k })

  const ctrlC = mk({ name: 'c', ctrl: true, sequence: '\x03' })
  const up = mk({ name: 'up', sequence: '\x1b[A' })
  const enter = mk({ name: 'return', sequence: '\r' })
  const esc = mk({ name: 'escape', sequence: '\x1b' })

  t.ok(ctrlC.is('ctrl+c'), 'chord form')
  t.ok(up.is('up'), 'bare-name form')
  t.ok(enter.is('enter') && enter.is('return'), 'enter/return interchangeable')
  t.ok(esc.is('esc'), 'esc alias for escape')
  t.absent(up.is('down', 'left'), 'no false positive')

  t.ok(key.matches(ctrlC, 'q', 'ctrl+c'), 'matches any of several chords')
  t.ok(key.matches(up, key.binding({ keys: ['up', 'k'] })), 'expands a binding to its keys')
  t.absent(key.matches({ type: 'resize' }, 'q'), 'non-key Msg never matches')
  t.absent(key.matches(null, 'q'), 'null Msg is safe')
})
