/** Environment variables a test sets, restored once it is over. */

import type { TestContext } from "node:test";

/** What each variable held before a test first set it. */
type Originals = Map<string, string | undefined>;

const originalsByTest = new WeakMap<TestContext, Originals>();

/** Sets an environment variable until `t` is over; then it gets back the value it had before `t` first set it. */
export function useEnvironmentVariable(t: TestContext, name: string, value: string): void {
	const originals = originalsOf(t);
	if (!originals.has(name)) originals.set(name, process.env[name]);
	process.env[name] = value;
}

/** Puts back a variable's earlier value, unsetting it if it had none. */
export function restoreEnvironmentVariable(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/**
 * The originals of `t`, all put back by one hook once it is over: `t.after`
 * hooks run in the order they were added, so with a hook per call, a variable
 * set twice would end at the value it was first set to.
 */
function originalsOf(t: TestContext): Originals {
	const existing = originalsByTest.get(t);
	if (existing) return existing;
	const originals: Originals = new Map();
	originalsByTest.set(t, originals);
	t.after(() => {
		for (const [name, original] of originals) restoreEnvironmentVariable(name, original);
	});
	return originals;
}
