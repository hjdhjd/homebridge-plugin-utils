/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * testing/index.ts: The library's test-support entry point - the cross-cutting helpers, the guard machinery, and every shipped test double, at one subpath.
 */

/**
 * Every piece of shipped test-support surface the library offers, reachable at one entry point.
 *
 * The package publishes one subpath per concern - the log client, the explicit-resource-management polyfills, the ESLint preset - and this is the concern named test
 * support. A consumer reaches all of it through `homebridge-plugin-utils/testing`: the cross-cutting helpers defined below - the capturing logger and its entry
 * finders, the unhandled-rejection assertion, the shared poll-with-deadline and the turn-budgeted poll beside it, the macrotask yield with the `TestClock` walks built on
 * it (`advanceThroughSchedule` through a known schedule of waits, `drainClock` until nothing is pending, `advanceUntil` until a condition holds), the real-socket
 * family that reserves a port and binds and stops a loopback server, and the scratch folder an `await using` scope removes - the runtime-floor guard machinery in
 * `runtime-floor.ts` beside this file, and the test doubles that stand in for the library's own dependency-inversion boundaries.
 *
 * The doubles are aggregated here, not relocated. Each one still sits beside the production module it stands in for - `clock-double.ts` beside `clock.ts`,
 * `recording-process-double.ts` beside `record.ts`, `socket-double.ts` beside `socket.ts`, `mqtt-client-double.ts` beside `mqttClient.ts` - because a double and its
 * subject drift apart the moment they stop sharing a directory. Only their export path lives here. The helpers and the guard machinery are the other case: they have
 * no production subject to sit beside, so this directory is where they are defined rather than merely re-exported.
 *
 * The Homebridge double in `homebridge-double.ts` is defined in this directory for the same reason: its subject, the Homebridge API a plugin is handed, lives
 * outside the library. It runs on Homebridge's own `PlatformAccessory`, API and bridge service and the hap-nodejs copy Homebridge loads, and it reaches Homebridge
 * and hap-nodejs only inside `loadHomebridge`, resolving them from the caller's tree, so importing this entry point loads neither.
 *
 * Nothing in production may import from this module, and that is what the dedicated subpath buys over a category tag on the main barrel. The production/test category
 * boundary becomes structural: a production module reaching for a double names a specifier that a reader and a grep can both see is wrong, rather than one everybody
 * has to remember not to write.
 *
 * @module
 */
import { hasErrorCode, noOpLog } from "../util.ts";
import { mkdtemp, rm } from "node:fs/promises";
import type { HomebridgePluginLogging } from "../util.ts";
import type { Server } from "node:net";
import type { TestClock } from "../clock-double.ts";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { format } from "node:util";
import { join } from "node:path";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { yieldMacrotask } from "../clock.ts";

/* The shipped doubles, aggregated from their physical homes, and the guard machinery and type-level assertion helpers that live in this directory alongside the
 * helpers below. Each module is re-exported wholesale rather than symbol-by-symbol, because the module on the other side already curates what it publishes and a
 * second enumeration here would be a list to keep in sync for nothing. The assertion helpers go out through `export type *`, which publishes their types and
 * creates no runtime edge at all, because that module declares nothing else. The hardware decoder's refusal line goes out by name, because the module that holds
 * it beside the text it is built on is production code whose other exports are not test support.
 */
export * from "../clock-double.ts";
export * from "../ffmpeg/exec-process-double.ts";
export * from "../ffmpeg/fmp4-builders.ts";
export * from "../ffmpeg/fmp4-transcode-process-double.ts";
export * from "../ffmpeg/livestream-process-double.ts";
export { hardwareDecoderRefusalLine } from "../ffmpeg/process-ending.ts";
export * from "../ffmpeg/recording-process-double.ts";
export * from "../ffmpeg/rtp-demuxer-double.ts";
export * from "../ffmpeg/rtp-probe-socket-double.ts";
export * from "../ffmpeg/streaming-process-double.ts";
export * from "../http-listener-double.ts";
export * from "../logclient/socket-double.ts";
export * from "../mdns/browser-double.ts";
export * from "../mdns/message-builders.ts";
export * from "../mqtt-client-double.ts";
export * from "./homebridge-double.ts";
export * from "./runtime-floor.ts";
export type * from "./type-assertions.ts";

/**
 * Return `items[index]`, asserting the element exists. Narrows the result to `T` so test bodies can use the value without non-null assertions and without a separate
 * `assert.ok`/use pair on every access.
 *
 * Designed for `noUncheckedIndexedAccess`-strict codebases where `items[index]` is typed `T | undefined` even inside a `length`-checked block. Test helpers that walk
 * a collection and distinguish specific indices (e.g., "the first emitted record should be ..." / "the second should be ...") are the primary use case.
 *
 * @typeParam T      - The element type of `items`. Assumes `T` does not include `undefined`; if it does, the assertion cannot distinguish a valid `undefined` element
 *                     from an out-of-bounds index.
 * @param items      - The collection to index into.
 * @param index      - The index to read. Negative indices are not supported (would always fail the assertion).
 * @param description - Optional human-readable descriptor for the failure message. Defaults to `"an item"`.
 *
 * @returns The element at `index`, narrowed to `T`.
 *
 * @throws `AssertionError` if `items[index]` is `undefined` (either because the index is out of bounds or because the element itself is `undefined`).
 *
 * @example
 *
 * ```ts
 * const boxes = Array.from(parser.consume(chunk));
 *
 * assert.deepEqual(expectAt(boxes, 0, "first box").bytes, expected);
 * ```
 *
 * @category Testing
 */
export function expectAt<T>(items: readonly T[], index: number, description = "an item"): T {

  const item = items[index];

  assert.ok(item !== undefined, "expected " + description + " at index " + index.toString());

  return item;
}

/**
 * Return `value`, asserting it is neither `undefined` nor `null`. Narrows the result to `NonNullable<T>` so a test body uses the value without a cast and without a
 * non-null assertion.
 *
 * The failure message is as much the point as the narrowing is. A lookup that found nothing otherwise surfaces as a bare `TypeError` on the next property read, or
 * as a `deepEqual` against `undefined` that names neither what was being looked for nor where...this names the lookup and renders what arrived instead. The
 * narrowing falls out of `assert.ok`'s `asserts` typing applied to the compound condition, the same mechanism {@link expectAt} relies on, so the body needs no cast.
 *
 * @typeParam T       - The value's type. Assumes a `T` that is meaningfully nullable; a `T` that already excludes `undefined` and `null` leaves the assertion
 *                      unreachable and the call redundant.
 * @param value       - The value to assert on.
 * @param description - What the caller was looking for, in the grammar of "expected _____". Required rather than defaulted, because a failing index has positional
 *                      context a default descriptor can lean on and a bare nullable has none, so a default would produce a sentence that names nothing.
 *
 * @returns `value`, narrowed to `NonNullable<T>`.
 *
 * @throws `AssertionError` when `value` is `undefined` or `null`.
 *
 * @example
 *
 * ```ts
 * const entry = present(log.entries.find((candidate) => candidate.level === "warn"), "a warning about the stale segment");
 *
 * assert.match(entry.message, /segment/);
 * ```
 *
 * @category Testing
 */
export function present<T>(value: T, description: string): NonNullable<T> {

  assert.ok((value !== undefined) && (value !== null), "expected " + description + ", got " + String(value));

  return value;
}

/**
 * Return a no-op {@link HomebridgePluginLogging} implementation. Every method is present and well-typed, but discards its input - the tests that consume this fixture
 * treat logging as implementation detail and assert against behavior rather than captured log output.
 *
 * Derives from the production `noOpLog` SSOT in `util.ts` via spread, so the no-op method set has exactly one definition library-wide rather than re-declaring the
 * interface shape and per-method void-return annotations here. The spread yields a fresh object per call - the identity contract this helper's tests assert - while every
 * method is the shared, stateless no-op.
 *
 * @returns A logger whose methods are all no-ops.
 *
 * @example
 *
 * ```ts
 * import { silentLog } from "homebridge-plugin-utils/testing";
 *
 * const client = new MqttClient({ brokerUrl: "mqtt://localhost", log: silentLog(), topicPrefix: "test" });
 * ```
 *
 * @category Testing
 */
export function silentLog(): HomebridgePluginLogging {

  return { ...noOpLog };
}

/**
 * A single captured log emission from {@link capturingLog}. The tuple `(level, message, params)` mirrors what `HomebridgePluginLogging`'s methods receive; the shape is
 * narrow enough that tests can assert against it with `deepEqual` while carrying through the originating level so callers can filter by severity.
 *
 * @category Testing
 */
export interface TestLogEntry {

  /**
   * The severity the log method was called at.
   */
  level: "debug" | "error" | "info" | "warn";

  /**
   * The message passed to the log method.
   */
  message: string;

  /**
   * The remaining arguments passed to the log method alongside `message`.
   */
  params: unknown[];
}

/**
 * {@link capturingLog}'s return shape: a live {@link HomebridgePluginLogging} plus a `readonly` view of the entries captured so far. The read-only typing lets tests
 * assert against `entries` without being able to mutate them - the only code that pushes into the array is the logger methods themselves, which the factory closes
 * over in the live mutable reference.
 *
 * @category Testing
 */
export type CapturingLog = HomebridgePluginLogging & { readonly entries: readonly TestLogEntry[] };

/**
 * Return a capturing {@link HomebridgePluginLogging} implementation. Every method pushes a {@link TestLogEntry} into the logger's `entries` array; tests then assert
 * against that array to verify the class under test emitted the expected log lines at the expected severities.
 *
 * Lives here for the same reason as {@link silentLog}: the shape is identical across every test file that asserts on log output, and repeating the logger's
 * arrow-function bodies per test file is pure duplication. The `entries` view is `readonly` so tests cannot accidentally corrupt captured state mid-run; the factory
 * itself closes over the underlying mutable array so the logger methods can still push.
 *
 * @returns A logger that records every emission for later assertion.
 *
 * @example
 *
 * ```ts
 * import { capturingLog } from "homebridge-plugin-utils/testing";
 *
 * const log = capturingLog();
 *
 * classUnderTest.doSomething(log);
 *
 * assert.equal(log.entries.at(-1)?.level, "info");
 * ```
 *
 * @category Testing
 */
export function capturingLog(): CapturingLog {

  const entries: TestLogEntry[] = [];

  return {

    debug: (message: string, ...params: unknown[]): void => {

      entries.push({ level: "debug", message, params });
    },
    entries,
    error: (message: string, ...params: unknown[]): void => {

      entries.push({ level: "error", message, params });
    },
    info: (message: string, ...params: unknown[]): void => {

      entries.push({ level: "info", message, params });
    },
    warn: (message: string, ...params: unknown[]): void => {

      entries.push({ level: "warn", message, params });
    }
  };
}

/**
 * Render a captured {@link TestLogEntry} the way a real logger prints it, interpolating `params` into `message`'s format tokens.
 *
 * Plugin log calls carry their values printf-style - `log.info("Retrying in %d seconds.", 30)` - so the value a test cares about lives in `params` and never appears
 * in the captured `message` at all. Rendering is what puts it back into a single string that can be matched. This is the one rendering definition the finders below
 * compose, and it is exported on its own so a harness that wants the rendered line for an assertion shape of its own does not re-derive the render.
 *
 * @param entry - The captured entry to render.
 *
 * @returns The entry's message with its params interpolated.
 *
 * @category Testing
 */
export function formatLogEntry(entry: TestLogEntry): string {

  return format(entry.message, ...entry.params);
}

/**
 * Render every entry at `level` through {@link formatLogEntry}, in the order the entries were captured.
 *
 * Where {@link loggedAt} and {@link logCount} answer whether, and how often, a line was logged, this answers the lines themselves, so one `deepEqual` asserts the
 * exact sentences a level carries: an empty array shows nothing was logged at that level, and a list shows what was logged and that nothing else was. It takes the
 * entries array, as {@link loggedAt} does, so a caller can render a slice.
 *
 * @param entries - The captured entries to render.
 * @param level   - The severity whose entries to render.
 *
 * @returns The rendered line of every entry at `level`, in capture order.
 *
 * @example
 *
 * ```ts
 * import { capturingLog, linesAt } from "homebridge-plugin-utils/testing";
 *
 * const log = capturingLog();
 *
 * classUnderTest.reconnect(log);
 *
 * // The emission was `log.warn("Reconnecting to %s.", "the broker")`, so the value reaches the line only through the render.
 * assert.deepEqual(linesAt(log.entries, "warn"), ["Reconnecting to the broker."]);
 * ```
 *
 * @category Testing
 */
export function linesAt(entries: readonly TestLogEntry[], level: TestLogEntry["level"]): string[] {

  return entries.filter((entry) => entry.level === level).map(formatLogEntry);
}

/**
 * Report whether any entry at `level`, once rendered through {@link formatLogEntry}, contains `substring`.
 *
 * The render is what makes the match meaningful - a search of the raw `message` field misses every value that arrived as a format parameter. The level restriction is
 * part of the assertion rather than a convenience: "this was reported as an error" and "this was mentioned at debug" are different claims about the same text.
 *
 * Takes the entries array rather than the {@link CapturingLog} itself, so a caller can search a slice. `loggedAt(log.entries.slice(before), "info", "Reconnected")`
 * answers "one more line after the reconnect" without standing up a second logger, and a harness holding a bare array needs no adapter.
 *
 * @param entries   - The captured entries to search.
 * @param level     - The severity to restrict the search to.
 * @param substring - The text to look for in the rendered line.
 *
 * @returns `true` when at least one entry at `level` renders to a line containing `substring`.
 *
 * @example
 *
 * ```ts
 * import { capturingLog, loggedAt } from "homebridge-plugin-utils/testing";
 *
 * const log = capturingLog();
 *
 * classUnderTest.retry(log);
 *
 * // The emission was `log.warn("Retrying in %d seconds.", 30)`, so "30" is nowhere in the captured message...only the render finds it.
 * assert.ok(loggedAt(log.entries, "warn", "30"));
 * ```
 *
 * @category Testing
 */
export function loggedAt(entries: readonly TestLogEntry[], level: TestLogEntry["level"], substring: string): boolean {

  return entries.some((entry) => (entry.level === level) && formatLogEntry(entry).includes(substring));
}

/**
 * Count the entries at `level` whose rendered line contains `substring`, matching by the same rules as {@link loggedAt}.
 *
 * Distinct from {@link loggedAt} because "emitted exactly once" is a stronger claim than "emitted at all", and it is the one worth asserting around retry loops and
 * reconnect handlers: a path that logs its warning on every attempt satisfies a presence check and fails a count of one.
 *
 * @param entries   - The captured entries to search.
 * @param level     - The severity to restrict the count to.
 * @param substring - The text to look for in the rendered line.
 *
 * @returns The number of entries at `level` whose rendered line contains `substring`.
 *
 * @category Testing
 */
export function logCount(entries: readonly TestLogEntry[], level: TestLogEntry["level"], substring: string): number {

  return entries.filter((entry) => (entry.level === level) && formatLogEntry(entry).includes(substring)).length;
}

/**
 * Run `body` while monitoring `process`'s `unhandledRejection` channel, and assert that no rejections surface during execution. Turns Node's default
 * warn-and-continue behavior into a hard test assertion, so tests that claim "this flow does not trigger an unhandled rejection" get deterministic coverage rather
 * than relying on log inspection.
 *
 * Node emits `unhandledRejection` one turn of the event loop after a Promise rejects without a handler; the helper drains with a `setImmediate` before asserting so
 * any pending emissions surface before the check.
 *
 * @typeParam T - The resolved value type of `body`.
 * @param body  - Async body to execute under monitoring.
 *
 * @returns The body's resolved value.
 *
 * @throws `AssertionError` if `body` triggered one or more unhandled rejections.
 *
 * @example
 *
 * ```ts
 * await assertNoUnhandledRejections(async () => {
 *
 *   const resolvers = Promise.withResolvers<string>();
 *   await assert.rejects(waitWithSignal(resolvers.promise, abortedSignal));
 *   resolvers.reject(new Error("late"));
 * });
 * ```
 *
 * @category Testing
 */
export async function assertNoUnhandledRejections<T>(body: () => Promise<T>): Promise<T> {

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {

    unhandled.push(reason);
  };

  process.on("unhandledRejection", onUnhandled);

  try {

    const value = await body();

    // Drain one event-loop turn so any pending `unhandledRejection` events surface before we inspect the channel.
    await settle();

    assert.deepEqual(unhandled, [], "body triggered unhandled rejection(s)");

    return value;
  } finally {

    process.off("unhandledRejection", onUnhandled);
  }
}

/**
 * Resolve as soon as `predicate()` reads `true`, polling every `pollMs` milliseconds until a deadline `timeoutMs` out, and throw when the deadline passes with the
 * predicate still false.
 *
 * This is the one poll-with-deadline the test suites share, for the waits whose subject is a state that settles on a later tick rather than on an event a test can
 * await directly: a datagram the kernel delivers on the loopback interface, a log line a handler emits, a client's connection flag flipping once its CONNACK is
 * parsed. A deadline that fails loudly is what makes those waits honest...a fixed sleep passes on the absence of evidence, and it pays its full duration on every
 * run whether or not the state settled in the first millisecond.
 *
 * The deadline is measured on the platform's monotonic clock, through `performance.now()`, so a wall-clock step while the wait polls - a suite's mocked `Date`, or
 * the host's clock being set - neither ends the wait early nor holds it past its bound.
 *
 * @param predicate           - The condition to poll. Called immediately and then once per interval, so a state that is already settled costs no wait at all.
 * @param options             - Wait options.
 * @param options.description - What the wait is for, in the grammar of "waiting for _____". It is the whole of the failure message, so name the state rather than
 *                              the assertion.
 * @param options.pollMs      - Milliseconds between polls. Defaults to 5.
 * @param options.timeoutMs   - Maximum total wait, in milliseconds. Defaults to 1000 - a comfortable margin for localhost timing on a slow CI runner.
 *
 * @throws `Error` when `timeoutMs` elapses with the predicate still false.
 *
 * @example
 *
 * ```ts
 * await waitUntil(() => receiver.received.length >= 1, { description: "the forwarded datagram to arrive" });
 * ```
 *
 * @category Testing
 */
export async function waitUntil(predicate: () => boolean, { description, pollMs = 5, timeoutMs = 1000 }: { description: string; pollMs?: number;
  timeoutMs?: number; }): Promise<void> {

  const deadline = performance.now() + timeoutMs;

  while(!predicate()) {

    if(performance.now() >= deadline) {

      throw new Error("waitUntil: " + description + " did not hold within " + timeoutMs.toString() + " ms.");
    }

    // The poll-with-deadline pattern is intentionally sequential - we cannot batch parallel awaits when each iteration's check depends on real-elapsed time. The
    // standard ESLint guidance against `await` in loops applies to throughput-sensitive batches; this is an upper-bounded synchronization helper, not a workload.
    // eslint-disable-next-line no-await-in-loop
    await delay(pollMs);
  }
}

/**
 * Yield to the macrotask queue `turns` times, so the continuations a test has already released have run by the time it looks at what they did.
 *
 * Each turn is one {@link clock!yieldMacrotask | yieldMacrotask}, which drains the entire microtask cascade first: a chain of promise continuations - an attempt's
 * rejection, the checks that follow it, the clock registration those checks arm - comes to rest before the caller looks. One turn is the default, and it is enough for
 * any cascade that stays in promise-land; a caller names more turns only when its subject's cascade crosses more than one macrotask boundary of its own, a handshake
 * whose steps each schedule the next being the usual case. A `turns` of zero yields nothing at all.
 *
 * @param turns - How many macrotask boundaries to cross. Defaults to 1.
 *
 * @example
 *
 * ```ts
 * clock.advance(100);
 * await settle();
 *
 * assert.equal(attempts.length, 2);
 * ```
 *
 * @category Testing
 */
export async function settle(turns = 1): Promise<void> {

  for(let turn = 0; turn < turns; turn++) {

    // The yield is the whole point of the loop, so its awaits cannot be batched...each turn has to reach the queue before the next one is crossed.
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
}

/**
 * Answer whether `promise` has settled, resolved or rejected, once one {@link settle} turn has let every continuation already released run.
 *
 * This is how a test proves something is still waiting at a boundary - a deadline a millisecond short, a caller parked on a save - without awaiting the promise and
 * hanging on it. It attaches a handler for each outcome, so a rejection it observes is handled rather than reported as unhandled, and a promise that settles later
 * still reaches whoever awaits it.
 *
 * @param promise - The promise to look at.
 *
 * @returns `true` when the promise has resolved or rejected, `false` while it is still pending.
 *
 * @example
 *
 * ```ts
 * clock.advance(GRACE_MS - 1);
 *
 * assert.equal(await isSettled(ending), false, "the end is still waiting a millisecond short of the grace");
 * ```
 *
 * @category Testing
 */
export async function isSettled(promise: Promise<unknown>): Promise<boolean> {

  let settled = false;

  const mark = (): void => {

    settled = true;
  };

  void promise.then(mark, mark);
  await settle();

  return settled;
}

/**
 * Resolve as soon as `predicate()` reads `true`, yielding one macrotask turn between attempts, and throw when the turn budget is spent with the predicate still
 * false.
 *
 * This sits between the two helpers it is built from. {@link waitUntil} budgets real time and sleeps between attempts, which is what a state the kernel settles asks
 * for - a datagram delivered, a connection established. {@link settle} crosses a fixed number of turns whether or not anything changed. This one budgets macrotask
 * TURNS and yields between attempts, for a state the process settles on its own queue: a handshake whose steps each schedule the next, a cascade whose depth the
 * caller would otherwise have to write down and keep right. The budget is a ceiling that fails loudly naming the state that never arrived rather than a measurement
 * of how long anything takes...stated in turns it costs nothing on a fast run, and it still ends a run that would otherwise spin.
 *
 * @param predicate           - The condition to read. Called before the first yield, so a state that already holds costs no turn at all.
 * @param options             - Wait options.
 * @param options.description - What the wait is for, in the grammar of "waiting for _____". It is the whole of the failure message, so name the state rather than
 *                              the assertion.
 * @param options.turns       - The most macrotask turns to cross. Defaults to 100.
 *
 * @throws `Error` when the budget is spent with the predicate still false.
 *
 * @example
 *
 * ```ts
 * await settleUntil(() => broker.sessions.length === 2, { description: "both clients to finish their CONNACK handshakes" });
 * ```
 *
 * @category Testing
 */
export async function settleUntil(predicate: () => boolean, { description, turns = 100 }: { description: string; turns?: number }): Promise<void> {

  for(let turn = 0; !predicate(); turn++) {

    if(turn === turns) {

      throw new Error("settleUntil: " + description + " did not hold within " + turns.toString() + " macrotask turns.");
    }

    // Each turn has to reach the queue before the predicate is asked again, so these yields cannot be batched any more than `settle`'s own can.
    // eslint-disable-next-line no-await-in-loop
    await settle();
  }
}

/**
 * Walk `clock` through a schedule of waits, letting the queue come to rest before each step and once more after the last.
 *
 * A subject registers its next wait only after the one before it has settled, so a single advance across the whole schedule moves past deadlines that were never
 * registered and strands every wait after the first; stepping releases one wait at a time. The trailing yield lets whatever the last step released run to completion, so
 * the caller reads a finished body rather than one still mid-continuation.
 *
 * @param clock - The clock whose virtual time the walk moves.
 * @param waits - The waits to step through, in the order the subject registers them.
 *
 * @example
 *
 * ```ts
 * // An operation whose backoff schedule is 100 ms and then 200 ms, walked to completion.
 * await advanceThroughSchedule(clock, [ 100, 200 ]);
 *
 * assert.equal(clock.now(), 300);
 * ```
 *
 * @category Testing
 */
export async function advanceThroughSchedule(clock: TestClock, waits: readonly number[]): Promise<void> {

  for(const wait of waits) {

    // Each step has to let the wait it released register its successor before virtual time moves again, so these awaits are sequential by design.
    // eslint-disable-next-line no-await-in-loop
    await settle();
    clock.advance(wait);
  }

  await settle();
}

/**
 * Step `clock` to each pending deadline until nothing is pending, and answer how many steps that took.
 *
 * The bound is what separates a finished drain from a spinning one: a repeating timer never empties the list, and a suite that hangs on one is a far worse failure than
 * a suite that throws naming the limit it was given. Every step is followed by a yield before the clock is asked for the next deadline, so the continuations a step
 * released have registered their own waits before the drain decides it is finished...which is also what lets the work after the last deadline run before the count comes
 * back.
 *
 * @param clock - The clock to drain.
 * @param limit - The maximum number of steps to take. Defaults to 1000.
 *
 * @returns The number of deadlines stepped to, which is zero for a clock that had nothing pending.
 *
 * @throws `Error` when the clock still has entries pending after `limit` steps.
 *
 * @example
 *
 * ```ts
 * // A body awaiting two delays in sequence, drained to completion.
 * const steps = await drainClock(clock);
 *
 * assert.equal(steps, 2);
 * ```
 *
 * @category Testing
 */
export async function drainClock(clock: TestClock, limit = 1000): Promise<number> {

  let steps = 0;

  for(;;) {

    // Each pass has to let the continuations the last step released register their next deadline before the clock is asked for it, so these awaits are sequential too.
    // eslint-disable-next-line no-await-in-loop
    await settle();

    if(!clock.advanceToNext()) {

      return steps;
    }

    steps++;

    if(steps > limit) {

      throw new Error("drainClock: the clock still had entries pending after " + limit.toString() + " steps.");
    }
  }
}

/**
 * Step `clock` from deadline to deadline until `predicate()` reads `true`, letting the queue come to rest before every read, and throw when the step budget is spent
 * or the clock has nothing left to step to with the predicate still false.
 *
 * This is the walk for a subject that keeps arming waits and computes the ones it arms: a poll loop that re-arms after every poll, a backoff whose next wait comes
 * from a formula. {@link advanceThroughSchedule} is the walk when the test knows the schedule, but it needs every wait written down, which copies the subject's
 * timing into the test. {@link drainClock} is the walk for a subject that runs out of work, but it ends only when nothing is pending, which a poll loop never
 * reaches. This one asks the subject's state instead of its schedule, so the test names the outcome it is waiting for and leaves the timing to the subject.
 *
 * It is the virtual-time sibling of {@link settleUntil}: that one budgets macrotask turns and this one budgets clock steps. The budget is a ceiling that fails loudly
 * naming the state that never arrived rather than a measurement of how far the clock had to go...it costs nothing on a run that reaches the state early, and it
 * still ends a run whose subject would otherwise step forever. A step is the next deadline of anything on the clock, not only the subject's own waits, so a fast
 * repeating timer beside the awaited wait spends the budget on its own fires.
 *
 * Every read follows a yield, the first one included. Work an earlier advance released, and a wait a body registers only after awaiting something on its way to
 * the clock, each need one turn before the predicate or the clock can see them, so a read taken before the yield would miss the state the last step produced and
 * would find an empty clock that was about to be armed.
 *
 * Each failure names a different bug. Spending the budget means the subject kept waiting and its waits never produced the state. Finding nothing pending means the
 * subject never armed the wait the walk was meant to step through, or stopped arming it. A subject that crosses a macrotask boundary of its own before arming its
 * next wait reads the same way, because each step settles one turn, so a subject like that is stepped by hand with `advanceToNext` and `settle`.
 *
 * @param clock               - The clock whose virtual time the walk moves.
 * @param predicate           - The condition to read. Read once before the first step, so a state that already holds moves no time at all, and once after each step.
 * @param options             - Walk options.
 * @param options.description - What the walk is for, in the grammar of "waiting for _____". It is the whole of the failure message, so name the state rather than
 *                              the assertion.
 * @param options.steps       - The most clock steps to take. Defaults to 100.
 *
 * @throws `Error` when `steps` advances have run with the predicate still false.
 * @throws `Error` when the clock has nothing pending with the predicate still false.
 *
 * @example
 *
 * ```ts
 * // A poller that backs off between attempts and re-arms its wait after each one, walked until the attempt that reaches the device lands.
 * await advanceUntil(clock, () => poller.connected, { description: "the poller to reach the device" });
 *
 * assert.equal(poller.attempts, 3);
 * ```
 *
 * @category Testing
 */
export async function advanceUntil(clock: TestClock, predicate: () => boolean, { description, steps = 100 }: { description: string; steps?: number }): Promise<void> {

  let advances = 0;

  for(;;) {

    // Each pass has to let the work the last step released run before the predicate or the clock is asked, so these awaits are sequential like the drain's.
    // eslint-disable-next-line no-await-in-loop
    await settle();

    if(predicate()) {

      return;
    }

    if(advances === steps) {

      throw new Error("advanceUntil: " + description + " did not hold within " + steps.toString() + " clock steps.");
    }

    if(!clock.advanceToNext()) {

      throw new Error("advanceUntil: " + description + " did not hold, and the clock had nothing pending.");
    }

    advances++;
  }
}

// Bind `server` through the caller's own `listen` call and answer the port the kernel assigned. The "listening" waiter is registered BEFORE the bind runs, so a
// socket that binds in the same turn cannot slip past the subscription, and a bind that fails settles that same waiter on the emitter's "error" event rather than
// firing an unhandled one. The port read narrows `address()` with an assertion rather than a cast. Both public open helpers compose against this, so the bind
// shape lives in exactly one place, the way `bindLoopback` carries it for the datagram family.
async function bindAndReadPort(server: Server, bind: () => void): Promise<number> {

  const listening = once(server, "listening");

  bind();

  await listening;

  const address = server.address();

  assert.ok((address !== null) && (typeof address === "object"), "expected the listening socket to report the port the kernel chose");

  return address.port;
}

/**
 * Answer a TCP port free on loopback (`127.0.0.1`), asked of the kernel the way an ephemeral bind asks for one and released again before the caller sees it.
 *
 * An arm needs this when its subject takes a port as configuration rather than choosing one: the port has to be named in a setting before the listener exists, and a
 * hard-coded number collides the moment two files run at once. The kernel's own choice is the answer that cannot, so a throwaway server binds at port 0, the helper
 * reads back what it was given, and the server closes. The close is awaited rather than fired and forgotten, which is what shuts the release-versus-rebind window a
 * naive implementation carries...by the time the number comes back, the handle behind it is already gone.
 *
 * The bind takes loopback, because that is where a test arm's listener binds and where its client dials, and an answer is known to be free only on the address it was
 * asked on. A reservation on every address can miss a port held on loopback: macOS lets a bind on every address stand beside a bind to one address, so the kernel can
 * answer a port another socket already holds there, and a listener held to loopback then finds it in use on every attempt. A caller that binds another address asks
 * the kernel for a port there itself, by binding port 0 on that address and reading back what it was given.
 *
 * The port is free when it is answered rather than reserved for the caller: another process can take it in the gap before the caller's own bind. That is the price of
 * naming a port before binding it, and it is why a consuming arm keeps its own release in `t.after` rather than leaning on this helper for a lifetime. An arm that
 * needs a port HELD rather than named wants an occupy-and-hold helper instead, which is a different shape: that one keeps its socket.
 *
 * @returns A port the kernel chose on loopback and has released.
 *
 * @example
 *
 * ```ts
 * const port = await freePort();
 * const listener = new HttpListener({ host: "127.0.0.1", label: "test listener", log, port });
 *
 * t.after(async () => await listener[Symbol.asyncDispose]());
 *
 * // Binding begins at construction, and `ready` resolves once the listener holds the port.
 * await listener.ready;
 *
 * assert.equal(listener.boundPort, port, "the listener must take exactly the port the setting named");
 * ```
 *
 * @category Testing
 */
export async function freePort(): Promise<number> {

  const server = createServer();
  const port = await listenOnLoopback(server);

  await stopListening(server);

  return port;
}

/**
 * Bind `server` to the loopback interface at `port` and answer the port the kernel assigned, resolving once the socket is listening.
 *
 * This is the acquisition half of the loopback pair, and it is bind-only: it drains nothing and closes nothing, so the caller keeps the server's lifetime and hands
 * it to {@link stopListening} when the arm is done. A bind that fails reaches the caller as this promise's rejection carrying the kernel's own error, because the
 * waiter settles on the emitter's `"error"` event as readily as on `"listening"` - which is what a hand-rolled bind with no error listener loses, since an
 * unhandled `"error"` on a server is thrown as an uncaught exception that ends the whole file rather than the one arm.
 *
 * @param server - The server to bind. Both a `node:http` server and a plain `net.Server` satisfy the type structurally.
 * @param port   - The port to bind. Defaults to `0`, which asks the kernel for a free one - what an arm wants when it needs some port and no collision with a file
 *                 running beside it. A caller names a port instead when the fixture has to come back on the address a client is already reconnecting to.
 *
 * @returns The port the kernel assigned, which is `port` itself whenever the caller named one.
 *
 * @throws The kernel's own error when the bind fails, `EADDRINUSE` above all.
 *
 * @example
 *
 * ```ts
 * const server = createServer(handler);
 * const port = await listenOnLoopback(server);
 *
 * t.after(async () => await stopListening(server));
 *
 * const response = await request("http://127.0.0.1:" + port.toString());
 * ```
 *
 * @category Testing
 */
export async function listenOnLoopback(server: Server, port = 0): Promise<number> {

  return bindAndReadPort(server, () => void server.listen(port, "127.0.0.1"));
}

/**
 * Close `server` and resolve once its handle is released.
 *
 * The release waits on every in-flight connection ending, so an arm still holding live sockets destroys them itself before calling this...otherwise the wait lasts
 * as long as the slowest peer. A server that is already closed, or that never listened at all, RESOLVES rather than failing: that is the postcondition this helper
 * exists to reach, reported back. It is what lets an arm release a server by hand mid-body and still let its `await using` scope dispose it, where the scope's
 * second call finds nothing left to do. Every other close failure REJECTS carrying the kernel's own error, so a dispose still reports a real one.
 *
 * @param server - The server to close. Both a `node:http` server and a plain `net.Server` satisfy the type structurally.
 *
 * @throws The kernel's own error for any close failure other than a server that was not running.
 *
 * @example
 *
 * ```ts
 * const server = createServer(handler);
 *
 * await listenOnLoopback(server);
 * await stopListening(server);
 * ```
 *
 * @category Testing
 */
export async function stopListening(server: Server): Promise<void> {

  await new Promise<void>((resolve, reject) => server.close((error) => {

    // A server that is not running is already in the state this helper exists to reach, so a scope disposal arriving after a hand release finds nothing to do
    // rather than a failure. Every other close error is a real one and reaches the caller.
    if((error !== undefined) && !hasErrorCode(error, "ERR_SERVER_NOT_RUNNING")) {

      reject(error);

      return;
    }

    resolve();
  }));
}

/**
 * Build the errno-shaped error the platform and undici raise when a connection fails: an `Error` carrying a `code` beside its message, optionally over a cause.
 *
 * Every suite driving a transport or filesystem failure needs one of these, and hand-building it is an `Object.assign` and a conditional that say nothing about the
 * failure being modelled...through this factory a site says only which failure it means. The `code` is loosely typed on purpose: the platform's own `DOMException`
 * carries a numeric one, and a classifier with a branch that steps over a non-string code needs a fixture able to carry it. A cause is attached through `Error`'s
 * own options bag, so the whole chain stays walkable by the library's own cause descent - and when no cause is given none is installed at all, because an own
 * `cause` property valued `undefined` would send that descent one link further than the error actually goes.
 *
 * @typeParam T   - The code's own type, carried through to the result so a caller reads back exactly what it named rather than a widened union.
 * @param message - The message the error carries.
 * @param code    - The code to carry, either an errno string or the platform's legacy numeric form.
 * @param cause   - An optional cause, attached through `Error`'s options bag. Omitting it leaves the result with no `cause` property at all.
 *
 * @returns An `Error` carrying `code` as a `readonly` property typed `T`.
 *
 * @example
 *
 * ```ts
 * proc.stdin.emit("error", errnoError("write EPIPE", "EPIPE"));
 * ```
 *
 * @category Testing
 */
export function errnoError<T extends number | string>(message: string, code: T, cause?: unknown): Error & { readonly code: T } {

  const error = (cause === undefined) ? new Error(message) : new Error(message, { cause });

  return Object.assign(error, { code });
}

/**
 * Make a temporary folder under the system temp folder, named with `prefix`, and answer an `AsyncDisposable` carrying its path whose disposal removes the folder
 * and everything written inside it.
 *
 * A row holds the folder with `await using`, so the scope owns the removal and a row that throws cleans up as surely as one that returns...a `try`/`finally` around
 * `mkdtemp` written out at each site says the same thing every time and only has to be wrong at one of them to leak. The prefix names the suite the folder belongs
 * to, so a folder a killed run leaves behind says where it came from. The folder lives exactly as long as its scope, which suits a folder one row writes. A folder
 * a whole suite shares outlives every row, so the suite makes it through this helper in its `before` hook and disposes it in its `after` hook, the second example
 * below. The removal is forced, so a folder the row removed itself is no failure.
 *
 * @param prefix - The start of the folder's name, which `mkdtemp` completes with random characters, such as `"hbpu-clock-"`.
 *
 * @returns An `AsyncDisposable` carrying the folder's absolute path, whose disposal removes the folder recursively.
 *
 * @example
 *
 * ```ts
 * import { join } from "node:path";
 * import { makeScratchRoot } from "homebridge-plugin-utils/testing";
 * import { test } from "node:test";
 * import { writeFile } from "node:fs/promises";
 *
 * test("reads the configuration it is handed", async () => {
 *
 *   // The folder and the file written inside it are removed when the row's scope ends, whether the row returns or throws.
 *   await using scratch = await makeScratchRoot("my-plugin-config-");
 *
 *   await writeFile(join(scratch.path, "config.json"), "{}");
 * });
 * ```
 *
 * @example
 *
 * ```ts
 * import { after, before, describe } from "node:test";
 * import { makeScratchRoot } from "homebridge-plugin-utils/testing";
 *
 * describe("the cached fixtures", () => {
 *
 *   // Every row reads the folder, so it outlives each of them: the suite's before hook makes it and its after hook disposes it.
 *   let fixtures: AsyncDisposable & { readonly path: string };
 *
 *   before(async () => {
 *
 *     fixtures = await makeScratchRoot("my-plugin-fixtures-");
 *   });
 *
 *   after(async () => {
 *
 *     await fixtures[Symbol.asyncDispose]();
 *   });
 * });
 * ```
 *
 * @category Testing
 */
export async function makeScratchRoot(prefix: string): Promise<AsyncDisposable & { readonly path: string }> {

  const path = await mkdtemp(join(tmpdir(), prefix));

  return {

    path,
    async [Symbol.asyncDispose](): Promise<void> {

      await rm(path, { force: true, recursive: true });
    }
  };
}
