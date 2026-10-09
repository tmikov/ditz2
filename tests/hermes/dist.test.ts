/*
 * Copyright (c) 2026 Tzvetan Mikov
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ptySpawn, shq } from '../pty.js';

/**
 * A linked `dz`, checked as something a stranger received rather than as
 * something this checkout produced.
 *
 * Gated on the artifact's own variable, which `scripts/hermes/build.mjs` sets
 * to whatever it just linked: `$DZ_DIST` for the bytecode executable
 * (`--dist`) and `$DZ_NATIVE` for the Static Hermes one (`--native`). That is
 * narrower than the `$HERMES_NODE` gate the rest of tests/hermes/ uses, and
 * deliberately: these run exactly when there is an executable to run them
 * against, so `npm test` never needs one and a plain `npm run hermes` is not
 * slowed by a link it did not ask for.
 *
 * Both artifacts get the same behavioural checks, because the point of the
 * native build is that nothing observable changes. They are separate variables
 * rather than one, so a run can produce either or both and the report names
 * which one failed.
 *
 * Everything here runs with HERMES_NODE stripped from the environment. A
 * binary that only works because a hermes-node happens to be on the machine
 * is not the artifact this exists to produce.
 */
interface Candidate {
  label: string;
  envVar: 'DZ_DIST' | 'DZ_NATIVE';
  /**
   * Whether the executable has a container beside it to inspect. A native
   * build does not: its JavaScript lives in linked compilation units rather
   * than in bytecode payloads, so there is no `.hbb` and the two container
   * checks are not registered for it at all. Registering them and skipping
   * forever would read as a check nobody has ever seen pass.
   */
  container: boolean;
  /**
   * Whether the executable carries yoga's WebAssembly as a linked native unit.
   * Only `build-native` can: a bytecode container has nowhere to put native
   * code, so it bakes the module's bytecode instead and the tier does not
   * exist to check. Not registered for the others, for the reason above.
   */
  nativeWasm: boolean;
}

/**
 * Both candidates are always listed, so an unconfigured run reports them as
 * skipped rather than registering nothing. A file that quietly collects zero
 * tests looks identical to an empty one.
 */
const CANDIDATES: Candidate[] = [
  { label: 'bytecode', envVar: 'DZ_DIST', container: true, nativeWasm: false },
  { label: 'native', envVar: 'DZ_NATIVE', container: false, nativeWasm: true },
];

/** The caller's environment minus the runtime, plus an identity to write with. */
function env(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, DZ_AUTHOR: 'Test User <test@example.com>' };
  delete out.HERMES_NODE;
  return out;
}

/**
 * A throwaway project with the binary beside it, never inside it.
 *
 * The executable is named `dz` and the project directory it creates is also
 * named `dz`, so a binary sitting in the directory it is asked to initialise
 * collides with its own output — `ENOTDIR ... mkdir 'dz/issues'`. Found the
 * first time this was run by hand, and worth the two directories here so that
 * a future reader does not rediscover it as a bug in the binary.
 */
function scratch(src: string): { root: string; bin: string; proj: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dz-dist-'));
  const bin = path.join(root, 'bin', 'dz');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.copyFileSync(src, bin);
  fs.chmodSync(bin, 0o755);
  return { root, bin, proj };
}

function run(bin: string, args: string[], cwd: string): string {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', env: env() });
}

/** `--dump` on the container, read with the runtime rather than the binary. */
function dump(hbb: string): string {
  const hermes = process.env.HERMES_NODE;
  if (hermes === undefined || hermes === '') {
    throw new Error('reading the container needs $HERMES_NODE as well as the artifact');
  }
  return execFileSync(hermes, [`--bundle=${hbb}`, '--dump'], { encoding: 'utf8' });
}

interface UiRun { out: string; sawFrame: boolean; code: number | null }

/**
 * `dz ui` in a pty, driven to a frame and then quit, with stdout and stderr
 * collected into one string.
 *
 * Shared by the two checks below rather than written twice: they differ only
 * in `extra` and in what they assert about the same transcript.
 */
function uiRun(bin: string, proj: string, needle: string, extra: NodeJS.ProcessEnv = {}): Promise<UiRun> {
  const e = { ...env(), TERM: 'xterm-256color', COLUMNS: '100', LINES: '30', ...extra };
  const { file, args } = ptySpawn(`${shq(bin)} ui`, { cols: '100', rows: '30' });

  return new Promise<UiRun>((resolve) => {
    const child = spawn(file, args, { cwd: proj, env: e });
    let out = '';
    let sawFrame = false;
    const kill = setTimeout(() => { child.kill('SIGKILL'); }, 25_000);
    child.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      if (sawFrame || !out.includes(needle)) return;
      sawFrame = true;
      // Keyed off the frame rather than a timer, and EOF goes separately and
      // later — the same two rules run.test.ts settled on, for the same BSD
      // `script` EOT reason documented there.
      child.stdin?.write('q');
      setTimeout(() => { child.stdin?.end(); }, 500);
    });
    child.stderr?.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('exit', (code) => { clearTimeout(kill); resolve({ out, sawFrame, code }); });
  });
}

describe('a linked dz', () => {
  for (const { label, envVar, container, nativeWasm } of CANDIDATES) {
    const source = process.env[envVar] ?? '';
    const have = source !== '';
    const hbb = have ? path.join(path.dirname(source), 'dz.hbb') : '';

    if (container) describe.skipIf(!have)(`${label}: the container it was linked from`, () => {
      it('holds the terminal UI', () => {
        // The failure this whole phase exists to avoid: a binary that builds,
        // runs `dz list`, and answers `dz ui` with "the terminal UI is a
        // separate package". The scanner only finds ditz2-ui because
        // src/cli/ui.ts spells the specifier literally; revert that one line
        // and this count is zero.
        expect(dump(hbb)).toMatch(/ditz2-ui/);
      });

      it('has the WebAssembly baked in', () => {
        // Ink loads yoga's Wasm as its module graph loads, so an unbaked
        // container recompiles ~257KB at every launch. A missing WASM section
        // is what dropping --bake-wasm looks like, and it is invisible from
        // the outside except as slow startup.
        const modules = /^WASM \((\d+)\)/m.exec(dump(hbb));
        expect(modules).not.toBeNull();
        expect(Number(modules?.[1])).toBeGreaterThan(0);
      });
    });

    describe.skipIf(!have)(`${label}: on its own`, () => {
      it('initialises, adds, lists and shows with no node_modules and no runtime', () => {
        const { root, bin, proj } = scratch(source);
        try {
          run(bin, ['init', '--name', 'demo'], proj);
          expect(fs.existsSync(path.join(proj, 'dz', 'config.yaml'))).toBe(true);

          const added = run(bin, ['add', 'a packaged issue', '--type', 'task'], proj);
          const id = added.trim().split(/\s+/)[1];
          expect(id).toMatch(/^[0-9a-f-]{13}$/);
          expect(run(bin, ['list'], proj)).toContain('a packaged issue');
          expect(run(bin, ['show', id], proj)).toContain('a packaged issue');
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });

      it('keeps working when the checkout that built it is gone', () => {
        // The difference between a bundle and a binary, and the only check
        // that measures it. Everything above would pass just as happily
        // against an executable that still reached back into build-hermes/ for
        // its modules.
        //
        // It renames a tree that run.test.ts's launcher also reads, so the two
        // files must not run concurrently: build.mjs passes
        // --no-file-parallelism whenever it has an artifact, for exactly this
        // reason. Running `vitest run tests/hermes` by hand with an artifact
        // variable set and without that flag makes run.test.ts fail on a
        // missing staging tree, which looks like a broken launcher and is not.
        const { root, bin, proj } = scratch(source);
        const staging = path.resolve(path.dirname(source), '..');
        const moved = `${staging}.hidden-for-test`;
        try {
          run(bin, ['init', '--name', 'demo'], proj);
          run(bin, ['add', 'survives the staging tree', '--type', 'task'], proj);

          fs.renameSync(staging, moved);
          try {
            expect(fs.existsSync(staging)).toBe(false);
            expect(run(bin, ['list'], proj)).toContain('survives the staging tree');
          } finally {
            fs.renameSync(moved, staging);
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
    });

    describe.skipIf(!have)(`${label}: dz ui inside it`, () => {
      it('renders a frame and exits 0 when q is pressed', async () => {
        const { root, bin, proj } = scratch(source);
        try {
          run(bin, ['init', '--name', 'demo'], proj);
          run(bin, ['add', 'visible in the packaged ui', '--type', 'task'], proj);

          const r = await uiRun(bin, proj, 'visible in the packaged ui');

          expect(r.sawFrame).toBe(true);
          // The install hint is what a container missing ditz2-ui prints
          // instead of a frame, so its absence is asserted rather than left to
          // sawFrame. For the native build it is also how a module shermes
          // rejected would surface: build-native turns a rejection into a stub
          // that throws only when required, and ditz2-ui is required here and
          // nowhere else.
          expect(r.out).not.toContain('separate package');
          expect(r.code).toBe(0);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }, 40_000);
    });

    if (nativeWasm) describe.skipIf(!have)(`${label}: the WebAssembly inside it`, () => {
      it('comes from a linked native unit, not from bytecode', async () => {
        // yoga's module is the one piece of dz that is not JavaScript, and
        // build-native compiles it only if the recording reached the build. A
        // recording that is stale, empty, or silently ignored leaves an
        // artifact that still works -- it recompiles or reads bytecode at
        // every launch instead -- so nothing above would notice. These two
        // lines are what tells the two apart.
        const { root, bin, proj } = scratch(source);
        try {
          run(bin, ['init', '--name', 'demo'], proj);
          run(bin, ['add', 'laid out by a native yoga', '--type', 'task'], proj);

          const r = await uiRun(bin, proj, 'laid out by a native yoga',
            { HERMES_NODE_DEBUG_NATIVE: 'COMPILE_CACHE' });

          expect(r.sawFrame).toBe(true);
          // The positive half. Tracing is the only way to see which tier
          // served the module; `wasm native hit` is the linked table
          // answering, ahead of the container, the disk cache and a compile.
          expect(r.out).toContain('wasm native hit');
          // The negative half, and the one that needs no tracing to fire:
          // hermes-node makes every native artifact warn, unprompted, when a
          // module falls back to bytecode, because an artifact compiling Wasm
          // at run time is not the artifact it claims to be.
          expect(r.out).not.toMatch(/was not compiled natively|native unit is unavailable/);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }, 40_000);
    });
  }
});
