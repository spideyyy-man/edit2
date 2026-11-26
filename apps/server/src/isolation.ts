import fs from 'node:fs';
import path from 'node:path';

/**
 * Project isolation boundary. EDIT2 must never read or write the sibling projects EDIT and EDIT1
 * (they share the parent folder). Every filesystem location EDIT2 is configured to use is checked
 * here at startup; a path that resolves (after following junctions/symlinks) into a protected
 * sibling stops the process instead of silently sharing its data.
 */
export const PROTECTED_SIBLINGS = ['EDIT', 'EDIT1'];

/** Absolute roots of the protected sibling projects, next to the given EDIT2 root. */
export function protectedRoots(edit2Root: string): string[] {
  const parent = path.dirname(path.resolve(edit2Root));
  return PROTECTED_SIBLINGS.map((n) => path.join(parent, n));
}

/** Resolves junctions/symlinks for the longest existing prefix, so a not-yet-created path is still checked. */
function realish(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  try { cur = fs.realpathSync.native(cur); } catch { /* keep the resolved path */ }
  return path.join(cur, ...rest);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase()); // Windows paths are case-insensitive
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Throws if any of the named paths resolves inside a protected sibling project. Empty values are ignored. */
export function assertIsolated(edit2Root: string, paths: Record<string, string | undefined>): void {
  const roots = protectedRoots(edit2Root).map(realish);
  for (const [name, p] of Object.entries(paths)) {
    if (!p) continue;
    const resolved = realish(p);
    const hit = roots.find((r) => isInside(resolved, r));
    if (hit) throw new Error(`Isolation violation: ${name} (${resolved}) is inside protected project ${hit}. EDIT2 must use its own paths.`);
  }
}
