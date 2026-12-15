// The least a program can do, for compare.py: say that it has started, in the
// bytes that end a frame, and stay up to be measured. What this takes is the
// runtime's, and nothing bare-tui does can go under it.

console.log('\x1b[?2026l')

setTimeout(() => {}, 10000)
