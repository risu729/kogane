// A drop-in `test` for a file whose cases share one runtime (docs/ci.md,
// Miniflare under Bun). Bun's runner cannot stop the body of a case that timed
// out: it fails the case and starts the next one while the body is still
// running against the shared store. `settledTest()` keeps each case's body and
// registers an `afterEach` that waits for it to settle, so the next case
// starts only once it has. The wait is bounded by `afterEach`'s default 5 s
// deadline: a body that has not settled by then fails its case at the hook and
// goes on running. The hook prints a rejection that arrives after the timeout:
// Bun 1.4 also reports it as an error between tests, Bun 1.5 no longer does.
//
// The runtime itself must start while the module loads (a top-level `await`),
// not in `beforeAll`: at a timeout Bun SIGTERMs every process a hook or a case
// spawned and leaves the ones spawned at load, but only in a run that does not
// isolate its files, so a parallel run needs `--no-isolate`
// (test/bun-timeout-kill.test.ts). Seeding may stay in `beforeAll`. Bun loads
// one file, runs its cases and its `afterAll`, and only then loads the next,
// so a file's runtime is disposed before the next file starts its own.
//
//   const { mf, env } = await startPipeline();
//   const test = settledTest();
//   afterAll(() => mf.dispose());
import { afterEach, test as bunTest } from "bun:test";

type Callable = (...args: unknown[]) => unknown;

// Modifiers that are themselves a `test`, and the ones that return one.
const MODIFIERS = new Set(["only", "skip", "todo", "failing", "serial"]);
const FACTORIES = new Set(["if", "skipIf", "todoIf", "failingIf", "serialIf", "each"]);
// The wrapper keeps one body at a time, so a concurrent case would overwrite
// a sibling's body and the next case would start while that one still runs;
// cases sharing one runtime run one after another instead.
const REFUSED = new Set(["concurrent", "concurrentIf"]);

/** Call once at the top level of a test file, before its cases. */
export function settledTest(): typeof bunTest {
  let body: unknown;
  let settled = true;
  afterEach(async () => {
    const running = body;
    const late = !settled;
    body = undefined;
    try {
      await running;
    } catch (error) {
      // A body settled before this hook failed its case with this rejection.
      // A late one belongs to a case that timed out and is shown nowhere else.
      if (late) console.error("settledTest: a timed-out case rejected late:", error);
    }
  });
  const keep = (fn: Callable): Callable => {
    const kept = function (this: unknown, ...args: unknown[]) {
      const running = fn.apply(this, args);
      body = running;
      settled = !(running instanceof Promise);
      if (running instanceof Promise) {
        const settle = () => {
          if (body === running) settled = true;
        };
        running.then(settle, settle);
      }
      return running;
    };
    // Bun reads a case's arity to decide whether to pass `done`.
    Object.defineProperty(kept, "length", { value: fn.length });
    return kept;
  };
  const wrap = <F extends Callable>(register: F, owner: unknown): F =>
    new Proxy(register, {
      apply: (target, _self, args: unknown[]) =>
        Reflect.apply(
          target,
          owner,
          args.map((arg) => (typeof arg === "function" ? keep(arg as Callable) : arg)),
        ),
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key);
        if (typeof key !== "string" || typeof value !== "function") return value;
        if (REFUSED.has(key))
          return () => {
            throw new Error(
              `settledTest: test.${key} is not supported; settled cases run serially`,
            );
          };
        if (MODIFIERS.has(key)) return wrap(value as Callable, target);
        if (FACTORIES.has(key))
          return (...args: unknown[]) =>
            wrap(Reflect.apply(value as Callable, target, args) as Callable, target);
        return value;
      },
    });
  return wrap(bunTest as unknown as Callable, undefined) as unknown as typeof bunTest;
}
