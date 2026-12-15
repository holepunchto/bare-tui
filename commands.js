// Commands (Cmd) are how a model asks the runtime to perform a side effect
// without doing it inline. A Cmd is just `() => Msg | Promise<Msg> | null`: the
// runtime calls it off the update path and feeds whatever Msg it returns back
// into update(). This keeps update() pure and makes async work (timers, IO,
// worker IPC) testable.
//
// update() returns `[model, cmd]`. `cmd` may be a single Cmd, an array of Cmds
// (run concurrently — see batch), a sequence marker (run in order — see
// sequence), or null for "do nothing".
const { quitMsg, repaintMsg } = require('./messages')

// `quit` is itself a Cmd: return it from update() to tear down and exit, e.g.
//   return [model, quit]
function quit() {
  return quitMsg()
}

// Force a full repaint of the screen on the next frame:
//   return [model, repaint]
// The renderer normally rewrites only the rows whose text changed, which is
// what makes it fast — but it also means it cannot know when something else has
// drawn over the screen. Reach for this after spawning something that writes to
// the same terminal, or whenever the display might have been disturbed.
function repaint() {
  return repaintMsg()
}

// Run several Cmds concurrently. The runtime expands arrays, so batch is just a
// null-filtering spread — but naming it documents intent at the call site.
function batch(...cmds) {
  return cmds.flat().filter(Boolean)
}

// Run several Cmds one after another, waiting for each to resolve before
// starting the next. The runtime recognises the `__seq` marker.
function sequence(...cmds) {
  return { __seq: cmds.flat().filter(Boolean) }
}

// Resolve to a Msg after `ms`, measured from when the Cmd runs. `fn(date)` maps
// the fire time to a Msg; pass no fn for a plain timer. Re-issue it from
// update() to repeat. Use this for relative delays / debounces.
function tick(ms, fn) {
  return () =>
    new Promise((resolve) => {
      setTimeout(() => resolve(fn ? fn(new Date()) : null), ms)
    })
}

// Suspend the TUI, run an async function with the terminal handed back to the
// shell, then resume and repaint. Use it to drop into an external program that
// needs the real terminal — an editor ($EDITOR), a pager, a sub-shell:
//
//   return [model, suspend(async () => {
//     await runEditor(file)              // owns the TTY while it runs
//     return { type: 'edited', file }    // delivered to update() after resume
//   })]
//
// The runtime detaches the terminal (drops raw mode, leaves the alt-screen,
// releases stdin) before calling fn and re-attaches + repaints after it
// settles. Whatever Msg fn resolves to is dispatched once the TUI is back.
function suspend(fn) {
  return { __suspend: fn }
}

// Like tick, but aligned to wall-clock boundaries: every(1000, ...) fires on
// each whole second rather than one second after it happened to start. Keeps
// repeated timers from drifting. Re-issue from update() to keep it going.
//
// It resolves once per boundary and never ahead of it. Timers count whole
// milliseconds, so the wait is rounded up, and one that still comes back early
// waits out the rest: a Cmd that resolved just short of its boundary would be
// re-issued with a sliver of the period still to run, and fire again at once.
// (For an animation use frame(), below: a boundary missed is a frame lost.)
function every(ms, fn) {
  if (!(ms > 0)) ms = 1
  return () =>
    new Promise((resolve) => {
      const now = Date.now()
      let due = (Math.floor(now / ms) + 1) * ms
      if (due <= now) due += ms // rounding left the boundary behind us

      const check = () => {
        const left = due - Date.now()
        // Short by less than a period is a timer that came back early. Short
        // by more is the clock stepping back, which is not worth waiting out.
        if (left > 0 && left < ms) setTimeout(check, Math.ceil(left))
        else resolve(fn ? fn(new Date()) : null)
      }
      setTimeout(check, Math.ceil(due - now))
    })
}

// The next frame of an animation, for a loop that re-issues it from update():
//
//   _tick() {
//     return frame(60, (date) => ({ type: 'app.frame', at: date.getTime() }))
//   }
//
// Frames are due a period apart, counted from when the last one was due rather
// than from when it fired or when this was asked for, so they neither drift nor
// bunch up. A loop that has fallen behind — its frame took longer than the
// period — gets the next one at once, and the count starts again from there.
// That is the difference from every(): waiting for the next boundary turns an
// 18ms frame at 60fps into 30 frames a second, where this gives 53.
//
// The schedule is kept per rate, here rather than by the caller, so the Cmd
// stays a plain function, and loops at the same rate tick together and are
// drawn as one frame.
const schedules = new Map() // period -> when the last frame handed out is due

function frame(fps, fn) {
  const period = fps > 0 ? 1000 / fps : 1000 / 60
  return () =>
    new Promise((resolve) => {
      const now = Date.now()
      let due = schedules.get(period) ?? 0
      if (due <= now) {
        // The last frame has gone out: the next is a period on from it, or now
        // if that has passed as well.
        due = Math.max(due + period, now)
      } else if (due - now > period) {
        // Nothing is ever due more than a period out. The clock stepped back.
        due = now + period
      }
      // Otherwise another loop is already waiting on this frame; join it.
      schedules.set(period, due)

      const check = () => {
        const left = due - Date.now()
        // As in every(): a timer back early waits out the rest, and a clock
        // stepping back is not waited for.
        if (left > 0 && left < period) setTimeout(check, Math.ceil(left))
        else resolve(fn ? fn(new Date()) : null)
      }
      setTimeout(check, Math.max(0, Math.ceil(due - now)))
    })
}

module.exports = { quit, repaint, batch, sequence, tick, every, frame, suspend }
