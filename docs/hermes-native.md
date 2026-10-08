# Compiling `dz` to native code

`dz` normally ships as a single executable whose payload is Hermes *bytecode*:
`npm run hermes:dist` compiles the staged tree with `--build-bundle` and links
it with `--build-exe`. The binary is native; the application inside it is not.

Static Hermes can compile the JavaScript itself to machine code. `npm run
hermes:native` does that, producing `build-hermes/dist/dz-native`.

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

None of it is in this repository, and all three are easy to get wrong.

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

## What is handled for you

**Compile-flag parity.** `shermes` defaults ES6 block scoping and async
generators *off* where the bytecode compiler turns them on, and with block
scoping off a `let`-in-loop closure captures the wrong binding with no
diagnostic anywhere. `build-native` passes `-Xes6-block-scoping`,
`-Xasync-generators`, `-parse-ts` and `-transform-ts` itself, so this script
passes no `shermes` flags at all. Do not add any without reading
`lib/build-native/native_compile.cpp` first.

**The Wasm record.** yoga's WebAssembly is not native-compiled — it is baked in
exactly as it is for the bytecode build, and `build-native` accepts
`--bake-wasm`. The record is stamped with the runtime's `git describe` and
rejected by a hermes-node that does not match, so the script re-records on
every build. A stale record silently bakes nothing, and the only symptom is a
slower launch.

## What it costs and what it buys

Measured on this machine, Linux x86-64, Release, both artifacts from the same
staging tree at hermes-node `0.0.2-27-gaf1ea9c`. `dz` is the bytecode build,
`dz-native` the Static Hermes one. Timings are the best of 8-12 runs with
`HERMES_NODE` unset.

| | bytecode | native |
| --- | --- | --- |
| size | 16.1 MiB | **33.0 MiB** (2.05×) |
| build | seconds | **~2 min** (143 modules through generated C at `-O3`) |
| `dz --version` | 43 ms | 40 ms |
| `dz list`, 4 issues | 43 ms | 44 ms |
| `dz list`, 1500 issues | 2373 ms | **2105 ms** (−11%) |
| `dz grep`, 1500 issues | 1181 ms | **951 ms** (−19%) |

**Startup does not improve.** That matches hermes-node's own measurement, which
found no measurable startup difference at either 22 or 1,541 modules. The
startup win `dz` already has came from baking the WebAssembly, not from how the
JavaScript is compiled.

The gain appears only where there is real work: roughly 10-20% on `list` and
`grep` over 1500 issues, with identical output. So this is **not** worth
shipping for `dz` as it stands — doubling the binary for 11% on an operation
nobody runs at that scale is a bad trade. It is recorded because it is cheap to
reproduce, and because `dz` has an open issue about `list` and `grep` getting
slow at scale: if that work happens, these numbers are the baseline to beat.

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

The three `not packaging` warnings both builds emit are benign and identical:
`bufferutil` and `utf-8-validate` are `ws`'s optional native speedups, which it
try/catches and which are not installed, and `react-devtools-core` is marked
external on purpose and reachable only from Ink's dead `isDev()` branch.
