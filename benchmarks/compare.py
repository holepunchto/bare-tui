#!/usr/bin/env python3
"""Start time, memory and size of a bare-tui app, beside Vercel's tui.

    python3 benchmarks/compare.py <a checkout of vercel-labs/tui> [--runs 30] [--samples 5]

One small app, a message field under a log, measured on this machine as:

    bare-tui, executable   benchmarks/hello.js built with bare-build
    bare-tui, bare         the same file run by the bare runtime
    tui, scriptc           their examples/hello.ts compiled with their scriptc
    tui, Node              the same file run by node

and, to say which part of a number is the runtime's and which is bare-tui's,
three programs that do less and less: hello.js, load.js (bare-tui loaded,
nothing drawn) and floor.js (nothing at all).

How it measures is their benchmarks/pty-measure.py, kept the same so the numbers
can sit beside theirs: the program is started in a pty in raw mode, and the
start time is the time from before the spawn to the read that brings the end of
a frame (the end of a synchronized update, ESC [ ? 2026 l). One thing differs.
bare-tui draws an empty frame before it knows the size of the window, so for the
apps the frame that counts is the first one after the app's own text has been
written, for them as for us.

Needs python3, `bare` and `bare-build` on the path, and `node` for their half.
Everything it builds goes in build/benchmarks. It prints markdown.
"""
import argparse
import errno
import fcntl
import json
import os
import platform
import pty
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
import tty

FRAME_END = b"\x1b[?2026l"
# What both hellos show before a key is pressed, "Type a message", less the
# first letter: bare-tui draws its cursor over that one, in bytes of its own.
PLACEHOLDER = b"ype a message"
CLK = os.sysconf("SC_CLK_TCK")

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(REPO, "build", "benchmarks")
HOST = {"linux": "linux", "darwin": "darwin"}.get(sys.platform, sys.platform) + "-" + {
    "x86_64": "x64",
    "aarch64": "arm64",
    "arm64": "arm64",
}.get(platform.machine(), platform.machine())


# ── measuring, after benchmarks/pty-measure.py ──


def spawn(command, env, cols, rows):
    master, slave = pty.openpty()
    tty.setraw(slave)
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    started = time.perf_counter_ns()
    process = subprocess.Popen(
        command,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        env=env,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave)
    return master, process, started


def kill(master, process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        process.wait(timeout=2)
    except Exception:
        pass
    try:
        os.close(master)
    except OSError:
        pass


def shown(out, needle):
    """Whether a frame has ended, and after the needle if there is one."""
    after = 0
    if needle is not None:
        after = out.find(needle)
        if after < 0:
            return False
    return out.find(FRAME_END, after) >= 0


def first_frame(command, env, needle=None, cols=120, rows=40, timeout=15.0):
    """Milliseconds from before the spawn to the frame, and the bytes read."""
    master, process, started = spawn(command, env, cols, rows)
    out = bytearray()
    try:
        deadline = time.time() + timeout
        while time.time() < deadline:
            ready, _, _ = select.select([master], [], [], 0.05)
            if master in ready:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                out.extend(chunk)
                if shown(out, needle):
                    return (time.perf_counter_ns() - started) / 1e6, bytes(out)
        raise RuntimeError(f"no frame from {command[-1]} within {timeout}s: {bytes(out[:200])!r}")
    finally:
        kill(master, process)


def sample(command, env, needle=None, cols=120, rows=40, warm=0.5, duration=2.0, timeout=15.0):
    """Peak resident KB, and CPU percent over `duration` once it has settled."""
    master, process, _ = spawn(command, env, cols, rows)
    out = bytearray()
    stop = threading.Event()

    def drain():
        while not stop.is_set():
            ready, _, _ = select.select([master], [], [], 0.05)
            if master in ready:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                out.extend(chunk)

    thread = threading.Thread(target=drain, daemon=True)
    thread.start()
    try:
        deadline = time.time() + timeout
        while time.time() < deadline and not shown(out, needle):
            time.sleep(0.01)
        if not shown(out, needle):
            raise RuntimeError(f"no frame from {command[-1]} within {timeout}s")
        time.sleep(warm)
        before = cpu_seconds(process.pid)
        began = time.perf_counter()
        time.sleep(duration)
        elapsed = time.perf_counter() - began
        cpu = (cpu_seconds(process.pid) - before) / elapsed * 100.0
        rss = peak_rss_kb(process.pid)
        return rss, cpu
    finally:
        stop.set()
        thread.join(timeout=0.5)
        kill(master, process)


def cpu_seconds(pid):
    fields = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
    return (int(fields[11]) + int(fields[12])) / CLK


def peak_rss_kb(pid):
    for line in open(f"/proc/{pid}/status"):
        if line.startswith("VmHWM:"):
            return int(line.split()[1])
    return 0


# ── the numbers ──


def median(values):
    return sorted(values)[len(values) // 2]


def spread(values, digits=1, unit="ms"):
    return f"{median(values):.{digits}f} {unit} ({min(values):.{digits}f}–{max(values):.{digits}f})"


def megabytes(count):
    return f"{count / 1e6:.2f} MB"


def interleaved(rounds, subjects, measure):
    """Each subject `rounds` times, a different one first each round."""
    values = {name: [] for name in subjects}
    names = list(subjects)
    for index in range(rounds):
        turn = index % len(names)
        for name in names[turn:] + names[:turn]:
            values[name].append(measure(name))
    return values


def directory_bytes(path):
    total = 0
    for folder, _, files in os.walk(path):
        for name in files:
            total += os.path.getsize(os.path.join(folder, name))
    return total


def libraries(path):
    """The shared libraries a binary loads, by name, with where each is."""
    found = {}
    for line in output(["ldd", path]).stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[1] == "=>" and parts[2].startswith("/"):
            found[parts[0]] = os.path.realpath(parts[2])
    return found


def output(command, cwd=None):
    try:
        return subprocess.run(command, cwd=cwd, capture_output=True, text=True, timeout=300)
    except OSError as error:
        if error.errno != errno.ENOEXEC:
            raise
        # A script with no first line saying what runs it, which a shell would run.
        return subprocess.run(["sh", *command], cwd=cwd, capture_output=True, text=True, timeout=300)


def build_ours(name):
    result = output(
        ["bare-build", "--format", "executable", "--name", name, "--out", BUILD, f"benchmarks/{name}.js"],
        cwd=REPO,
    )
    path = os.path.join(BUILD, HOST, name)
    if result.returncode != 0 or not os.path.exists(path):
        raise SystemExit(f"bare-build could not build benchmarks/{name}.js:\n{result.stderr or result.stdout}")
    return path


def bare_in_executable():
    """The version of Bare that bare-build puts in an executable."""
    source = os.path.join(BUILD, "version")
    os.makedirs(source, exist_ok=True)
    with open(os.path.join(source, "version.js"), "w") as file:
        file.write("console.log(Bare.version)\n")
    built = output(
        ["bare-build", "--format", "executable", "--name", "version", "--base", source, "--out", BUILD, "version.js"],
        cwd=source,
    )
    if built.returncode != 0:
        return "unknown"
    return output([os.path.join(BUILD, HOST, "version")]).stdout.strip()


def main():
    parser = argparse.ArgumentParser(description="bare-tui beside Vercel's tui: start, memory, size")
    parser.add_argument("vercel", help="a checkout of github.com/vercel-labs/tui")
    parser.add_argument("--runs", type=int, default=30, help="starts of each program (30)")
    parser.add_argument("--samples", type=int, default=5, help="memory samples of each program (5)")
    args = parser.parse_args()

    vercel = os.path.abspath(args.vercel)
    their_hello = os.path.join(vercel, "examples", "hello.ts")
    if not os.path.exists(their_hello):
        raise SystemExit(f"{vercel} is not a checkout of vercel-labs/tui: no examples/hello.ts")

    os.makedirs(BUILD, exist_ok=True)
    unpack = os.path.join(BUILD, "tmp")  # where the executables unpack their addons
    shutil.rmtree(unpack, ignore_errors=True)
    os.makedirs(unpack)
    env = dict(os.environ)
    env.setdefault("TERM", "xterm-256color")
    env["TMPDIR"] = unpack

    # `bare` on the path is a node script that starts the runtime: time the runtime.
    bare = output(["bare", "-e", "console.log(Bare.argv[0])"]).stdout.strip()
    bare_version = output([bare, "-e", "console.log(Bare.version)"]).stdout.strip()
    node = output(["node", "-p", "process.execPath"]).stdout.strip()
    node_version = output([node, "--version"]).stdout.strip()

    exe = {name: build_ours(name) for name in ("hello", "load", "floor")}
    exe_version = bare_in_executable()

    scriptc = os.path.join(vercel, "node_modules", ".bin", "scriptc")
    native = {}
    reason = ""
    for strip in (False, True):
        path = os.path.join(BUILD, "vercel-hello-strip" if strip else "vercel-hello")
        if os.path.exists(path):
            os.remove(path)
        built = output([scriptc, "build", "examples/hello.ts", *(["--strip"] if strip else []), "-o", path], cwd=vercel)
        if built.returncode == 0 and os.path.exists(path):
            native[strip] = path
        else:
            reason = (built.stderr or built.stdout).strip().split(". ")[0]

    apps = {
        "bare-tui, executable": [exe["hello"]],
        "bare-tui, bare": [bare, os.path.join(REPO, "benchmarks", "hello.js")],
    }
    if True in native:
        apps["tui, scriptc"] = [native[True]]
    apps["tui, Node"] = [node, their_hello]

    rungs = {}
    for name in ("floor", "load", "hello"):
        rungs[f"{name}, executable"] = [exe[name]]
        rungs[f"{name}, bare"] = [bare, os.path.join(REPO, "benchmarks", f"{name}.js")]
    # floor.js as node would run it, for scale.
    rungs["floor, node"] = [node, "-e", "console.log('\\x1b[?2026l'); setTimeout(() => {}, 10000)"]

    def needle(name):
        return None if name.startswith(("floor", "load")) else PLACEHOLDER

    # The first start of an executable unpacks its addons: time it apart, with
    # nowhere to have unpacked to before.
    cold = []
    for _ in range(5):
        fresh = tempfile.mkdtemp(dir=BUILD)
        cold.append(first_frame(apps["bare-tui, executable"], {**env, "TMPDIR": fresh}, PLACEHOLDER)[0])
        shutil.rmtree(fresh, ignore_errors=True)

    for name, command in {**apps, **rungs}.items():  # once each, uncounted
        first_frame(command, env, needle(name))
    unpacked = sum(
        directory_bytes(os.path.join(unpack, name)) for name in os.listdir(unpack) if name.startswith("hello-")
    )

    start = interleaved(args.runs, apps, lambda name: first_frame(apps[name], env, PLACEHOLDER)[0])
    steps = interleaved(args.runs, rungs, lambda name: first_frame(rungs[name], env, needle(name))[0])
    memory = interleaved(args.samples, apps, lambda name: sample(apps[name], env, PLACEHOLDER))
    floors = interleaved(args.samples, rungs, lambda name: sample(rungs[name], env, needle(name)))

    cpu = "unknown"
    for line in open("/proc/cpuinfo"):
        if line.startswith("model name"):
            cpu = line.split(":", 1)[1].strip()
            break

    print("# bare-tui beside Vercel's tui")
    print()
    print(f"- {cpu}, {platform.system()} {platform.release()}, a 120×40 pty")
    print(f"- bare-tui, executable: Bare {exe_version}, built by {output(['bare-build', '--version']).stdout.strip() or 'bare-build'}")
    print(f"- bare-tui, bare: Bare {bare_version} ({bare})")
    print(f"- tui, Node: {node_version} ({node})")
    if True in native:
        print("- tui, scriptc: built with the scriptc in their checkout, --strip")
    else:
        print(f"- tui, scriptc: not measured, as their scriptc would not build ({reason})")
    print(f"- {args.runs} starts and {args.samples} memory samples of each, taken in turn; medians, with the least and the most")
    print()

    print("## Start to the first frame that shows the app")
    print()
    print("| | median (least–most) |")
    print("| --- | --- |")
    for name in apps:
        print(f"| {name} | {spread(start[name])} |")
        if name == "bare-tui, executable":
            print(f"| bare-tui, executable, its first run (unpacks its addons) | {spread(cold)} |")
    print()

    print("## Peak resident memory, and CPU while idle")
    print()
    print("| | peak resident | idle CPU |")
    print("| --- | --- | --- |")
    for name in apps:
        rss = [value[0] / 1000 for value in memory[name]]
        idle = [value[1] for value in memory[name]]
        print(f"| {name} | {spread(rss, 1, 'MB')} | {median(idle):.1f}% |")
    print()

    print("## Size on disk")
    print()
    print("| | size |")
    print("| --- | --- |")
    print(f"| bare-tui, executable | {megabytes(os.path.getsize(exe['hello']))} |")
    print(f"| … of which the app and its modules (over floor.js) | {megabytes(os.path.getsize(exe['hello']) - os.path.getsize(exe['floor']))} |")
    print(f"| … and the addons it unpacks to the temp dir | {megabytes(unpacked)} |")
    print(f"| the bare runtime, for `bare hello.js` | {megabytes(os.path.getsize(os.path.realpath(bare)))} |")
    for strip in (False, True):
        if strip in native:
            print(f"| tui, scriptc{', --strip' if strip else ''} | {megabytes(os.path.getsize(native[strip]))} |")
    print(f"| node, for `node hello.ts` | {megabytes(os.path.getsize(os.path.realpath(node)))} |")
    # A node from a package manager keeps much of itself in shared libraries.
    # Count the ones the bare-tui executable does without.
    ours = libraries(exe["hello"])
    extra = sum(os.path.getsize(path) for name, path in libraries(node).items() if name not in ours)
    if extra > 0:
        print(f"| … and the libraries it loads that the executable does not | {megabytes(extra)} |")
    print()

    print("## Whose time and memory it is")
    print()
    print("floor.js does nothing, load.js loads bare-tui, hello.js draws.")
    print()
    print("| | start, executable | start, bare | peak resident, executable | peak resident, bare |")
    print("| --- | --- | --- | --- | --- |")
    for name in ("floor", "load", "hello"):
        cells = [spread(steps[f"{name}, {how}"]) for how in ("executable", "bare")]
        cells += [spread([value[0] / 1000 for value in floors[f"{name}, {how}"]], 1, "MB") for how in ("executable", "bare")]
        print(f"| {name}.js | " + " | ".join(cells) + " |")
    print()
    rss = [value[0] / 1000 for value in floors["floor, node"]]
    print(f"For scale, node doing as little as floor.js: {spread(steps['floor, node'])}, {spread(rss, 1, 'MB')}.")
    print()

    json.dump(
        {"start": start, "cold": cold, "steps": steps, "memory": memory, "floors": floors},
        open(os.path.join(BUILD, "compare.json"), "w"),
    )


if __name__ == "__main__":
    main()
