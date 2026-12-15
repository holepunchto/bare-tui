// A message field under a log that follows its end: the same app as
// examples/hello.ts in Vercel's tui, and what compare.py starts to time
// bare-tui against it.

const { Program, quit, key, style, textinput, viewport } = require('..')

class Hello {
  constructor() {
    this.messages = []
    this.input = textinput.create({ placeholder: 'Type a message' }).focus()
    this.log = viewport.create()
    this.width = 0
    this.frame = ''
  }

  init() {
    return null
  }

  update(msg) {
    if (key.matches(msg, 'ctrl+c')) return [this, quit]

    if (msg.type === 'resize') {
      this.width = msg.width
      this.log.height = Math.max(1, msg.height - 1) // the field takes a row
    } else if (key.matches(msg, 'enter')) {
      const value = this.input.value.trim()
      if (value) this.messages.push(style.truncate(value, this.width))
      this.input.reset()
      this.log.setContent(this.messages.join('\n'))
      this.log.gotoBottom()
    } else {
      const [input] = this.input.update(msg)
      this.input = input
    }

    this.frame = this.log.view() + '\n' + style.truncate(this.input.view(), this.width)
    return [this, null]
  }

  view() {
    return this.frame
  }
}

new Program(new Hello()).run()
