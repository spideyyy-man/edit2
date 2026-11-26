import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { assertIsolated, protectedRoots } from '../src/isolation';
import { loadConfig } from '../src/config';

// Project isolation: EDIT2 must never use EDIT/EDIT1 paths (directive §3). These checks stop a
// misconfiguration at startup and catch hard-coded sibling paths before they are committed.
const root = path.resolve(__dirname, '../../..');
const [editRoot, edit1Root] = protectedRoots(root);

describe('project isolation', () => {
  it('rejects paths inside EDIT or EDIT1 and accepts EDIT2 paths', () => {
    expect(() => assertIsolated(root, { dataDir: path.join(editRoot!, 'data') })).toThrow(/Isolation violation: dataDir/);
    expect(() => assertIsolated(root, { piperPath: path.join(edit1Root!, '.piper', 'piper.exe') })).toThrow(/piperPath/);
    expect(() => assertIsolated(root, { storage: editRoot!.toUpperCase() })).toThrow(); // case-insensitive (Windows)
    // EDIT2 itself and look-alike names (EDIT2 starts with "EDIT") are fine.
    expect(() => assertIsolated(root, { dataDir: path.join(root, 'data'), x: path.join(path.dirname(root), 'EDITX', 'd'), none: '' })).not.toThrow();
  });

  it('loadConfig refuses a DATA_DIR inside a protected project', () => {
    const prev = process.env.DATA_DIR;
    process.env.DATA_DIR = path.join(editRoot!, 'data');
    try { expect(() => loadConfig()).toThrow(/Isolation violation/); }
    finally { if (prev === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prev; }
    expect(() => loadConfig()).not.toThrow();
  });

  it('no top-level entry or workspace link resolves outside EDIT2', () => {
    const entries = fs.readdirSync(root).map((n) => path.join(root, n));
    const links = fs.existsSync(path.join(root, 'node_modules/@cutroom'))
      ? fs.readdirSync(path.join(root, 'node_modules/@cutroom')).map((n) => path.join(root, 'node_modules/@cutroom', n)) : [];
    const realRoot = fs.realpathSync.native(root).toLowerCase();
    for (const e of [...entries, ...links]) {
      const real = fs.realpathSync.native(e).toLowerCase();
      expect(real.startsWith(realRoot), `${e} -> ${real}`).toBe(true);
    }
  });

  it('no tracked code or config file references a protected project path', () => {
    let files: string[];
    try { files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean); }
    catch { return; } // not a git checkout (e.g. a container build) — the runtime guard still applies
    const code = files.filter((f) => /\.(ts|tsx|mts|js|mjs|json|ps1|bat|sh|ya?ml|py)$|^\.env\.example$|Dockerfile$/.test(f) && !f.endsWith('three.min.js') && f !== 'package-lock.json');
    // "...Agents\EDIT\" or "...Agents/EDIT1/" — but not EDIT2.
    const sibling = /Automation and Agents[\\/]+EDIT1?(?![0-9A-Za-z])/i;
    const offenders = code.filter((f) => sibling.test(fs.readFileSync(path.join(root, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
