# Compiling `dz` to native code

`dz` normally ships as a single executable whose payload is Hermes *bytecode*:
`npm run hermes:dist` compiles the staged tree with `--build-bundle` and links
it with `--build-exe`. The binary is native; the application inside it is not.

Static Hermes can compile the JavaScript itself to machine code, and — since
hermes-node's native-Wasm work landed — yoga's WebAssembly along with it. `npm
run hermes:native` does both, producing `build-hermes/dist/dz-native`.

```bash
export HERMES_NODE=/path/to/hermes-node
npm run hermes:native            # → build-hermes/dist/dz-native
npm run hermes:dist -- --native  # both artifacts, so they can be compared
```

Nothing in `src/` or `ui/` is involved. `build-native` walks the same
`require()` graph `--build-bundle` walks and takes the same entry, the same
staging tree, the same Wasm record and the same kit; only the payload step
differs. The one thing ditz2 had to do for it was already done for bundling:
`src/cli/ui.ts` spells `'ditz2-ui'` literally, because a computed specifier is
invisible to either scanner.

## What you need that `--dist` does not

None of it is in this repository, and all of it is easy to get wrong.

**1. A hermes-node with the `build-native` subcommand.** It landed on
`work-static-compile` on 2026-09-14 and is not on `master`. `hermes-node
build-native --help` is the test; a build without it fails with an unknown
verb.

**2. A kit containing `shermes`.** The `hermes-node-kit` target builds and
copies it in, so `cmake --build <build> --target hermes-node-kit` is enough,
but a kit cut before that change has no `shermes` and `build-native` cannot
run.

**3. A kit and a binary cut from the same revision.** hermes-node compares them
and refuses a mismatch outright:

```
error: kit … was cut from hermes-node 0.0.2-17-g36a3c69, but this is
       hermes-node 0.0.2-20-gfd7c138-dirty
note: re-cut the kit with: cmake --build <build dir> --target hermes-node-kit
```

Re-cutting the kit alone can leave it *newer* than the binary, which fails the
same way in reverse. Build both:

```bash
cmake --build <build dir> --target hermes-node hermes-node-kit
```

The script finds the kit beside the binary (`<dirname $HERMES_NODE>/../kit`);
`$HERMES_KIT` overrides that.

**4. For native WebAssembly, a revision from 2026-10-09 or later.** Nothing in
this repository selects it, and no flag turns it on: `--bake-wasm` *became*
native compilation in `build-native` on that date, where before it baked the
recording's bytecode. An older `build-native` therefore still builds, and still
produces a working `dz`, with yoga's module as container bytecode instead. The
build's own output is how you tell which you got — a native build prints a
`wasm: native …` line per module.

## What is handled for you

**Compile-flag parity.** `shermes` defaults ES6 block scoping and async
generators *off* where the bytecode compiler turns them on, and with block
scoping off a `let`-in-loop closure captures the wrong binding with no
diagnostic anywhere. `build-native` passes `-Xes6-block-scoping`,
`-Xasync-generators`, `-parse-ts` and `-transform-ts` itself, so this script
passes no `shermes` flags at all. Do not add any without reading
`lib/build-native/native_compile.cpp` first.

**The Wasm record, and why it is re-made every build.** Static discovery cannot
find yoga's module: the bytes exist only once the program has run, so
`scripts/hermes/build.mjs` loads the staged UI bundle headlessly under
`--record-wasm` first and hands the recording to the build. hermes-node stamps
it with the runtime's `git describe` and refuses a recording from a different
one, so caching it is not an option — and a recording in the older **v1**
format, which kept only bytecode, is refused outright by a native build,
because compiling needs the module's source bytes. `--dump-wasm` shows what was
captured; for `dz` it is one module, 71,736 bytes of WebAssembly, whose bytecode
is 255,584:

```
record: build-hermes/wasm-record.bin   format v2
build version: 0.0.2-45-gbe8c7ac-dirty  MATCH
WASM (1)
  [0] 255584 bytes  sha256:31d7f3c29a1c86fb
SOURCES (1)
  [0] 71736 bytes  sha256:7ba9c9483c8c38a4
```

**A missing recording is not a build error**, in either mode, which is the one
failure here that stays quiet. A `build-native` with no `--bake-wasm` at all
links and runs and renders a UI — it just compiles yoga at every launch, and
says so on stderr once per process:

```
warning: WebAssembly module 7ba9c9483c8c38a4 was not compiled natively
         (it is not in the recording); falling back to bytecode
```

That warning is unprompted and unconditional, and it is what
`tests/hermes/dist.test.ts` watches for.

## What it costs and what it buys

Measured on this machine, Linux x86-64, Release, at hermes-node
`0.0.2-45-gbe8c7ac`, with all three artifacts built from one staging tree and
one recording, back to back, with `$HERMES_NODE` unset while running them.
Medians of 9 runs for the commands and of 7 for the UI; `dz ui` is timed from
spawn to the first frame containing an issue title, through a pty.

| | `dz` (bytecode) | `dz-native`, `--bytecode-wasm` | `dz-native` |
| --- | --- | --- | --- |
| size | 17.0 MB | 34.8 MB | **36.5 MB** |
| build | 2.2 s | 60.3 s | **60.6 s** |
| build peak RSS | 121 MB | 722 MB | 722 MB |
| `dz --version` | 20.9 ms | 21.1 ms | 19.2 ms |
| `dz list`, 1 issue | 21.7 ms | 22.3 ms | 20.4 ms |
| `dz list`, 1500 issues | 1213 ms | 1011 ms | 1024 ms |
| `dz grep`, 1500 issues | 1217 ms | 1019 ms | 1034 ms |
| `dz ui` first frame, 1 issue | **45 ms** | 214 ms | 210 ms |
| `dz ui` first frame, 1500 issues | **1253 ms** | 1651 ms | 1660 ms |

**Native WebAssembly is nearly free to build and buys nothing here.** It adds
1,725,176 bytes to the executable and 0.3 s to a 60 s build: yoga's module is
only 71,736 bytes and it compiles as one job in the same pool as the 143
JavaScript ones, so `--jobs` hides it. (The comparison is hermes-parser's
768,303-byte module, which cost hermes-node's own measurement 171 s on its own
and could not be parallelised.) At run time the two native columns differ by
under 1% everywhere, in both directions — there was no compile left to remove,
because the bytecode build already baked the module into the container, and
`dz`'s layout work is too small for the execution speed of the module to show.
hermes-parser's 24% gain came from a Wasm-heavy workload, and `dz ui` laying
out thirty rows is not one.

**Native JavaScript helps the batch commands and hurts the UI.** `list` and
`grep` over 1500 issues gain 11-16%, as they did when this was first measured.
But `dz ui` reaches its first frame **4.6× slower** — 210 ms against 45 ms on a
one-issue project, and still ~400 ms behind at 1500 — identically with and
without native Wasm, so it is the JavaScript. This was not measured the first
time round; `dz ui` only ever got a pass/fail check. The cause is not
established. The suspicion is the UI's module graph, which is most of the 143
units and is required only on `dz ui`: a native unit's initialization is not
obviously cheaper than deserializing lazily-compiled bytecode, and 165 ms of
fixed cost appearing on exactly the command that pulls in React, Ink and yoga
fits that. Worth confirming before anyone treats native compilation as a
startup optimisation.

So: still **not worth shipping for `dz`**. Doubling the binary to make the
interactive command four times slower to start is a bad trade even where the
batch commands gain, and native Wasm, while free, changes nothing either way.
It is recorded because it is cheap to reproduce, and because `dz` has an open
issue about `list` and `grep` getting slow at scale: if that work happens,
these numbers are the baseline to beat.

## How it is verified

`tests/hermes/dist.test.ts` checks both artifacts with the same behavioural
tests, gated on `$DZ_DIST` and `$DZ_NATIVE`, which the build script sets to
whatever it just linked. The point of the native build is that nothing
observable changes, so the checks are shared rather than duplicated.

Two of them only apply to the bytecode build: a native executable has no `.hbb`
beside it to inspect, because its JavaScript lives in linked compilation units
rather than bytecode payloads, so the container checks are not registered for
it.

The `dz ui` check matters most for the native path. `build-native` turns a
module `shermes` rejects into a stub that throws only when required, rather
than failing the build. `ditz2-ui` is required by `dz ui` and nowhere else, so
a rejection there would otherwise stay hidden behind a binary that passes every
other test.

**One check is native-only**, and it is the one that tells a native Wasm tier
from a bytecode one: with `HERMES_NODE_DEBUG_NATIVE=COMPILE_CACHE` set, `dz ui`
must trace `wasm native hit` and must not print the fallback warning above.
Nothing else distinguishes them — every other check passes against an artifact
that recompiles yoga at every launch. Both halves have been made to fail: a
build with `--bytecode-wasm` traces `wasm container hit` instead, and a build
with no recording at all traces `wasm native miss` and prints the warning.

The three `not packaging` warnings both builds emit are benign and identical:
`bufferutil` and `utf-8-validate` are `ws`'s optional native speedups, which it
try/catches and which are not installed, and `react-devtools-core` is marked
external on purpose and reachable only from Ink's dead `isDev()` branch.
