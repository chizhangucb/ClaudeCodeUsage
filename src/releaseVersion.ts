// Pure version helpers for the release watcher — no vscode import, so they run
// under `node --test` against the compiled output (see test/releaseWatcher.test.ts).

/** `v2.2.10` / `2.2.10` -> [2, 2, 10]; missing/garbage components become 0.
 * Any pre-release / build suffix is dropped (`2.3.0-rc.1` -> `2.3.0`). */
export function parseVersion(v: string): [number, number, number] {
  const clean = String(v || '').trim().replace(/^v/i, '');
  const core = clean.split(/[-+]/)[0];
  const parts = core.split('.').map((n) => parseInt(n, 10));
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/** Compare two numeric `major.minor.patch` versions. Returns true if a > b. */
export function isNewer(a: string, b: string): boolean {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) {
      return true;
    }
    if (pa[i] < pb[i]) {
      return false;
    }
  }
  return false;
}
