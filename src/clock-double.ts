/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * clock-double.ts: A reusable, controllable Clock test double - one monotonic timeline a test advances explicitly, carrying awaited delays and callback timers
 * alike, the deadlines armed on those timers included, and a wall reading beside it that a test can also step on its own.
 */

/**
 * A reusable, controllable {@link Clock} test double.
 *
 * The {@link Clock} contract in `clock.ts` exists so a consuming plugin's time-dependent code can be driven without real wall-clock waits. This module ships the fake
 * that cashes that in: a {@link TestClock} modeled on the platform's wall and monotonic clocks. On the platform, timers run on the monotonic clock, and
 * `Date.now()` is that clock plus an offset a clock step moves. The double holds a reading of each: the monotonic timeline, which {@link TestClock.advance} moves
 * forward and on which every pending entry's deadline sits, and the wall reading, which `advance` moves by the same step and {@link TestClock.stepWall} moves
 * alone. `monotonic()` returns the timeline's reading and `now()` the wall reading; `delay()` registers a pending wait that resolves only when `advance` crosses
 * its deadline, or rejects when its signal aborts - matching `node:timers/promises` `setTimeout`'s `AbortError` shape; `schedule()` registers a callback timer that
 * runs inside `advance` when its deadline is crossed, once or on repeat. A deadline from `armDeadline` is one of those callback timers: a one-shot entry that
 * aborts its signal when `advance` crosses it, with the same `TimeoutError` the platform's `AbortSignal.timeout` aborts with, and that leaves the timeline when its
 * holder disposes it. No real timers and no wall-clock are used, so a consumer's pacing, timeout, and heartbeat paths all run deterministically and instantly
 * under test.
 *
 * Every shape shares ONE timeline, which is the point: a scenario spanning a backoff wait, a liveness deadline, and a bounded call's deadline is driven by a single
 * `advance` rather than by a clock for the waits and a mock-timer harness for the deadlines, and they interleave exactly as the platform would order them.
 *
 * The wall reading moves apart from the timeline the way `Date.now()` does when the platform's clock is set: `stepWall` moves it forward or back and moves no entry,
 * so every pending wait and timer comes due exactly when it would have without the step, as on the platform. `advance` takes only a step of zero or more, because
 * monotonic time never runs backward. The readings start apart: the wall reading at the seed, and the monotonic reading at an origin far from a zero seed and
 * from present-day epoch seeds alike, so a consumer that compares a wall reading with a monotonic one misses by decades rather than by an amount a row could take for
 * a real interval. Elapsed time is a difference of monotonic readings. A step that is a whole number of 1/8192 milliseconds reads back from the origin exactly,
 * and any other step is rounded by well under a microsecond, an error that adds up across many such steps.
 *
 * An infinite span never comes due, on the production clock and its double alike: the double registers no entry for one, so an infinite delay settles only when its
 * signal aborts, an infinite callback timer never fires, and `pending`, `nextDeadline` and `advanceToNext` never meet it. A `NaN` span comes due one millisecond out,
 * as the platform fires one, so every deadline on the timeline is one `advance` can reach.
 *
 * Beside the timeline the double keeps the ledger a pacing assertion reads: `requested` is every `ms` a consumer asked for, in call order, and `advanceToNext()`
 * steps straight to the earliest pending deadline - so a suite drives a consumer's schedule by the numbers the consumer chose rather than by numbers it restates.
 *
 * The double builds on the library's own primitives rather than hand-rolling them: {@link onAbort} wires the abort listener and yields the `Disposable` that detaches
 * it, and `Promise.withResolvers` captures each pending wait's deferred. The abort listener is detached on EITHER resolution path (deadline-crossed or aborted), so no
 * listener leaks onto a long-lived signal across many short waits.
 *
 * @module
 */
import type { Clock } from "./clock.ts";
import type { Nullable } from "./util.ts";
import { onAbort } from "./util.ts";

/* Where every clock's monotonic timeline starts, whatever wall seed it was given. The origin sits decades from a zero seed and decades from any present-day epoch
 * seed, so a consumer that compares a wall reading with a monotonic one, or reads a monotonic value as absolute, misses by decades rather than by an amount a row
 * could take for a real interval. At this magnitude a JavaScript number is spaced 1/8192 of a millisecond apart, so a step that is a whole number of those reads
 * back exactly and any other step is rounded by well under a microsecond.
 */
const MONOTONIC_ORIGIN = 1000000000000;

/**
 * A single registered, not-yet-settled timeline entry, tagged by `kind` so {@link TestClock.advance} branches on the tag rather than on whichever optional fields
 * happen to be present. Every arm carries `deadline`, the monotonic reading at which the entry comes due, because one ordered list holds them all. A deadline sits
 * on the monotonic timeline alone, so a wall step leaves it where it is, as the platform leaves a timer when its clock is set.
 *
 * A `"delay"` entry settles an awaited wait: `resolve` settles the caller's promise, and `dispose` detaches the abort listener (present only when a signal was
 * supplied, absent otherwise). The matching `reject` is held by the abort handler's closure rather than stored here, since only the abort path needs it. A `"once"`
 * entry runs its `callback` and leaves the list. A `"repeat"` entry runs its `callback` and re-arms itself `interval` milliseconds past its own deadline, staying in
 * the list until its handle is disposed.
 */
type ClockEntry = { deadline: number; dispose?: Disposable; kind: "delay"; resolve: () => void } |
  { callback: () => void; deadline: number; kind: "once" } |
  { callback: () => void; deadline: number; interval: number; kind: "repeat" };

/**
 * Construct the rejection a {@link TestClock} `delay` produces when its signal aborts, matching `node:timers/promises` `setTimeout` exactly: a plain `Error` whose `name`
 * is `"AbortError"` and whose `code` is the STRING `"ABORT_ERR"`. The real primitive's rejection is a dedicated internal class (not a `DOMException`, whose `code` is the
 * numeric `20`, and there is no constructable `AbortError` global), so the double cannot match the constructor or prototype identity - it matches the observable `name`
 * and `code` a consumer branches on, which is the contract that matters.
 *
 * @returns The `AbortError`-shaped rejection.
 */
function abortError(): Error {

  const error = new Error("The operation was aborted");

  error.name = "AbortError";

  // `code` is not a standard `Error` field, so assign it through an indexed widening rather than declaring a one-off subclass. The STRING value is what the real
  // `node:timers/promises` rejection carries and what a consumer's `error.code === "ABORT_ERR"` check reads.
  (error as Error & { code: string }).code = "ABORT_ERR";

  return error;
}

/* Whether `ms` is an infinite span, which never comes due on the double, as it never elapses on the production clock. The double registers no entry for one, so the
 * timeline never holds an infinite deadline: `nextDeadline` would answer one, and `advanceToNext` would ask `advance` for an infinite step, which it refuses. The test
 * is an equality rather than a finiteness check, because negative infinity is a negative span the next `advance` flushes and `NaN` comes due one millisecond out.
 */
function neverElapses(ms: number): boolean {

  return ms === Infinity;
}

/* The span an entry comes due after. A `NaN` span comes due one millisecond out, as the platform's timers fire one, because a `NaN` deadline compares false against
 * every reading: registered first it would hold `nextDeadline` at `NaN`, and `advanceToNext` would ask `advance` for a `NaN` step, which it refuses, stranding every
 * later wait. Every other span is taken as asked.
 */
function dueIn(ms: number): number {

  return Number.isNaN(ms) ? 1 : ms;
}

/**
 * A controllable {@link Clock} double modeled on the platform's wall and monotonic clocks: a monotonic timeline carrying awaited delays and callback timers, and a
 * wall reading beside it. `monotonic()` returns the timeline's reading and `now()` the wall reading; `delay()` registers a pending wait that resolves only when
 * {@link TestClock.advance} crosses its deadline (in ascending-deadline order), or rejects with an `AbortError` (matching `node:timers/promises` `setTimeout` -
 * `name` `"AbortError"`, `code` `"ABORT_ERR"`, NOT the signal's reason) when its signal aborts; `schedule()` registers a callback timer that `advance` runs when it
 * crosses that deadline, once or on repeat; {@link TestClock.stepWall} moves the wall reading alone, as setting the clock moves `Date.now()` on the platform, and
 * moves no entry. No real timers or wall-clock are used. An infinite span registers nothing and never comes due, as on the production clock, so an infinite delay
 * settles only when its signal aborts and an infinite callback timer never fires.
 *
 * A callback and an awaited delay settle at different moments, which a test that observes both has to account for: a callback runs SYNCHRONOUSLY inside `advance`,
 * while an awaited delay's continuation runs on a later microtask, so a callback firing at the same deadline as a delay observes the state `advance` has reached
 * rather than the state the awaiting code will later see.
 *
 * Neither reading is the platform's. The wall reading starts at `start` (default `0`), so a suite that seeds a present-day epoch reads a plausible `Date.now()`, and
 * the monotonic reading starts at an origin of its own, decades from a zero seed and from present-day epoch seeds alike, so a consumer that mixes a wall reading
 * with a monotonic one, or reads a monotonic value as absolute, fails visibly rather than by a margin a row could take for a real interval. A consumer measures
 * elapsed time as a difference of monotonic readings, and reads the wall clock for what it is: a time of day that a step can move forward or back.
 *
 * @example
 *
 * ```ts
 * import { TestClock } from "homebridge-plugin-utils/testing";
 *
 * const clock = new TestClock();
 *
 * const waited = clock.delay(100);
 * using heartbeat = clock.schedule(() => beat(), 25, { repeat: true });
 *
 * // Setting the wall clock back an hour moves no deadline, as setting the clock moves no timer on the platform.
 * clock.stepWall(-3600000);
 *
 * // Nothing resolves and nothing fires until the timeline crosses each deadline.
 * clock.advance(100);
 *
 * await waited;
 * ```
 *
 * @see Clock
 *
 * @category Testing
 */
export class TestClock implements Clock {

  /**
   * Every `ms` a {@link TestClock.delay} or {@link TestClock.schedule} call asked for, in call order, a deadline's span among them through the `schedule` call it is
   * armed on, each as asked. A request lands here before any entry is registered and whatever later becomes of it, so a delay the clock crossed, one whose signal
   * aborted mid-wait, one whose signal was already aborted, a cancelled callback timer, a deadline its holder released, and an infinite span that registers no entry
   * at all appear. That is the ledger a suite does its cadence arithmetic against - a history that dropped the entries which never came due would understate exactly
   * the loops worth asserting on. Delays, callback timers, and deadlines share it, so a clock driving several timers at once is read BY VALUE (`requested.includes(...)`,
   * a count of a given window) rather than at a fixed index, since the interleaving depends on what the consumer armed when.
   */
  public readonly requested: number[] = [];

  // The monotonic timeline, which every entry's deadline sits on. It starts at the origin, far from any wall seed, and `advance` alone moves it, never backward, so a
  // later reading less an earlier one is always the time that passed between them.
  #monotonic: number;

  // The registered, not-yet-settled entries: delays and callback timers on one list. A delay or a one-shot leaves this list exactly once - when `advance` crosses its
  // deadline, when its signal aborts, or when its handle is disposed - via `#remove`, which splices by identity so a mixed settle-and-cancel sequence never strands or
  // mis-removes an entry. A repeat stays until its handle is disposed.
  readonly #pending: ClockEntry[] = [];

  // The wall reading `now()` returns. It starts at the seed, `advance` moves it by the same step as the timeline, and `stepWall` moves it alone, forward or back, which
  // moves no deadline because none sits on this reading.
  #wall: number;

  /**
   * Construct a clock whose wall reading starts at `start` (default `0`) and whose monotonic timeline starts at an origin of its own, decades from a zero seed and from
   * present-day epoch seeds alike, so a consumer that compares one reading with the other misses by decades. `advance` then moves the monotonic and wall readings
   * alike by its step, and `stepWall` moves the wall reading alone.
   *
   * @param start - The initial wall reading, in milliseconds: `0`, or a present-day epoch for a consumer that reads `now()` as a date. Defaults to `0`.
   *
   * @throws `RangeError` when `start` is `NaN` or infinite, because every reading the clock gives is finite.
   */
  public constructor(start = 0) {

    if(!Number.isFinite(start)) {

      throw new RangeError("TestClock.constructor: the start is a finite number of milliseconds.");
    }

    this.#monotonic = MONOTONIC_ORIGIN;
    this.#wall = start;
  }

  /**
   * Let `ms` milliseconds pass: move the monotonic timeline and the wall reading by the same step, as the platform's clocks move together while time passes, then
   * resolve every delay and run every callback timer whose deadline the timeline has reached. `advance(0)` moves neither reading but STILL flushes any already-due
   * entry (a `delay(0)`, a zero-delay callback timer, or an entry with a non-positive `ms`), so a zero or negative window is never a lost wakeup. The step is zero or
   * more, because monotonic time never runs backward; a wall clock set back, or set forward without time passing, is {@link TestClock.stepWall}'s step, which moves
   * no entry. A step that is not a whole number of 1/8192 milliseconds reads back from the timeline's origin rounded by well under a microsecond.
   *
   * Due entries settle in ASCENDING deadline order; entries that share a deadline keep their FIFO registration order, because each pass snapshots before any removal and
   * the numeric sort is stable - matching how the platform fires equal-deadline timers in scheduling order. A delay is removed by identity and has its abort listener
   * detached before it resolves, so the resolve path leaks no listener; a one-shot is removed before its callback runs; a repeat re-arms from its own deadline and stays.
   *
   * A callback runs synchronously inside this call, so it observes the clock mid-pass and may register or cancel entries. Anything it arms that is ALREADY due
   * fires within this same `advance`, which also means a callback that re-arms a zero-delay one-shot on every fire spins here just as it would on the platform -
   * neither ever terminates. The mechanism differs, though: the platform defers each re-armed timer to a later event-loop turn, yielding control between fires,
   * while this loop re-snapshots and fires already-due entries synchronously within the same call, with no yield point until the chain is exhausted.
   *
   * @param ms - The time that passes, in milliseconds: zero or more, and small enough that both readings stay finite.
   *
   * @throws `RangeError` when `ms` is negative or `NaN`, or would carry either reading past the largest finite number, before the monotonic or the wall reading
   * moves or anything settles.
   */
  public advance(ms: number): void {

    // Refuse the step before anything moves, so a refused call leaves the monotonic and wall readings and every entry as they were. A backward step is a wall-clock
    // step, which `stepWall` takes without moving any entry. The rule is on the readings rather than the step, because a reading that reaches Infinity, from one
    // infinite step or from finite steps that overflow, leaves every later arm at Infinity, where `advanceToNext` reads its step as `NaN`, and a `NaN` step leaves
    // a timeline no deadline ever compares as reached.
    if((ms < 0) || !Number.isFinite(this.#monotonic + ms) || !Number.isFinite(this.#wall + ms)) {

      throw new RangeError("TestClock.advance: a step is zero or more milliseconds and keeps both readings finite, and stepWall moves the wall clock forward or back.");
    }

    // The monotonic and wall readings move by the step, and the entries are settled against the monotonic timeline alone, as the platform's timers are.
    this.#monotonic += ms;
    this.#wall += ms;

    // Settle in passes rather than in one sweep, because a callback can arm an already-due entry from inside its own fire (a watchdog re-arm at an elapsed window, a
    // zero-delay one-shot). Each pass re-snapshots, so those entries settle in this same advance; the loop ends the first time a pass finds nothing due.
    for(;;) {

      // Snapshot the due entries BEFORE mutating `#pending`, then sort them into deadline order. Filtering off a live array while removing from it would shift indices
      // and strand entries; the snapshot first decouples the iteration from the removal. The sort is a stable numeric comparator, so equal deadlines preserve FIFO order.
      const due = this.#pending.filter((entry) => entry.deadline <= this.#monotonic).sort((a, b) => a.deadline - b.deadline);

      if(due.length === 0) {

        return;
      }

      for(const entry of due) {

        /* Re-check each entry at fire time rather than trusting the snapshot, because the snapshot is a plan a callback earlier in the same pass can invalidate. Two
         * things can have changed. A sibling callback may have disposed this entry, so the membership test keeps a cancelled timer from firing anyway. And a callback
         * that ran a nested `advance` may already have settled this entry and pushed a repeat's deadline past the timeline's reading, so the due test keeps that repeat
         * from firing a second time for one window.
         */
        if(!this.#pending.includes(entry) || (entry.deadline > this.#monotonic)) {

          continue;
        }

        switch(entry.kind) {

          case "delay": {

            // Remove by identity first so a re-entrant observer sees the correct `pending` count, then detach the abort listener (present only when this delay had a
            // signal) so the resolve path leaves no listener on a long-lived signal, then settle the caller's promise.
            this.#remove(entry);
            entry.dispose?.[Symbol.dispose]();
            entry.resolve();

            break;
          }

          case "once": {

            // A one-shot leaves the list before it runs, so its callback and anything that callback triggers read `pending` without it, and disposing the handle
            // afterwards finds nothing left to remove.
            this.#remove(entry);
            entry.callback();

            break;
          }

          case "repeat": {

            // Re-arm from the entry's OWN deadline rather than from the current time, so a long advance fires a repeat once per elapsed interval instead of once per
            // advance and the cadence never drifts. The re-arm lands BEFORE the callback runs, so a callback that disposes its own handle cancels the next fire.
            entry.deadline += entry.interval;
            entry.callback();

            break;
          }
        }
      }
    }
  }

  /**
   * Advance the clock to the earliest pending deadline and settle everything due there - the step a consumer's next real timer firing would produce. Delays and
   * callback timers are equal candidates for that deadline. A clock with nothing pending answers `false` and moves neither reading, and an infinite span registers no
   * entry, so a clock holding only infinite waits and timers answers `false` as well and the step is never an infinite one.
   *
   * The step is `Math.max(0, deadline - monotonic())`, measured on the monotonic timeline every deadline sits on, so a wall step taken since an entry was armed
   * changes nothing about when the step lands, and the wall reading moves by the same step. An entry that is already due - a `delay(0)`, or an entry with a negative
   * `ms` - is flushed through {@link TestClock.advance}'s zero path rather than reached backward for. Entries sharing the earliest deadline settle together within
   * the one step, in {@link TestClock.advance}'s own order, since `advance` stays the single place an entry settles. A whole schedule drains with
   * `while(clock.advanceToNext()) { ... }`: each pass settles one deadline's worth of entries, and the loop ends when nothing is left - though a repeating timer never
   * empties the list, so a drain loop over one of those needs its own bound.
   *
   * @returns `true` when a deadline was stepped to, `false` when nothing was pending.
   */
  public advanceToNext(): boolean {

    const deadline = this.nextDeadline;

    if(deadline === null) {

      return false;
    }

    // Clamp the step at zero. An already-due entry needs `advance(0)`, which flushes it without moving the clock; the raw difference would be a backward step
    // to a deadline the timeline has already passed, which `advance` refuses.
    this.advance(Math.max(0, deadline - this.#monotonic));

    return true;
  }

  /**
   * Register a delay that resolves when the monotonic timeline reaches `this.monotonic() + ms`, or rejects with an `AbortError` (matching `node:timers/promises`) if
   * `init.signal` aborts first. The deadline sits on the timeline alone, so a {@link TestClock.stepWall} step forward or back leaves the wait due exactly `ms` after it
   * was asked for, as the platform leaves a timer when its clock is set. A non-positive `ms` yields a deadline at or before the timeline's reading, which the very
   * next {@link TestClock.advance} (including `advance(0)`) flushes. A `NaN` `ms` comes due one millisecond out, as the platform fires one. An infinite `ms`
   * registers no entry, as the production clock arms no timer for one, so the wait never comes due: it rejects when `init.signal` aborts and never settles without
   * a signal.
   *
   * A pre-aborted signal rejects on the executor's microtask exactly as `systemClock` does (NOT a synchronous throw): {@link onAbort} fires the handler inline, which
   * removes any entry the call registered and rejects, so the entry never lingers in `pending`. In every case the call's `ms` is recorded in {@link TestClock.requested}.
   *
   * @param ms   - The delay, in milliseconds. May be zero or negative (flushed by the next `advance`), or infinite (never due).
   * @param init - Optional init options. A supplied `signal` rejects the wait with an `AbortError` when it aborts.
   *
   * @returns A promise that resolves when the deadline is crossed, or rejects with an `AbortError` if the signal aborts first.
   */
  public delay(ms: number, init?: { signal?: AbortSignal }): Promise<void> {

    const { promise, reject, resolve }: PromiseWithResolvers<void> = Promise.withResolvers();
    const entry: ClockEntry = { deadline: this.#monotonic + dueIn(ms), kind: "delay", resolve };

    // Record the request before the entry is registered, so the history covers every call rather than only the calls that survive registration: a pre-aborted
    // signal removes its entry within this very call, and a wait a consumer asked for belongs to its cadence whether or not the wait ever came due.
    this.requested.push(ms);

    /* Register the entry FIRST so a pre-aborted signal's inline `onAbort` handler (below) can find and remove it. `onAbort` runs the handler synchronously when the
     * signal is already aborted, so for a pre-aborted signal the entry is pushed and then immediately removed-and-rejected within this call - settling on the
     * executor's microtask, identical to `systemClock`. When no signal is supplied, `dispose` stays undefined and the entry only ever leaves via `advance`. An
     * infinite span registers nothing, because it never comes due, so its abort handler's removal finds nothing and the rejection is the only way the wait settles.
     */
    if(!neverElapses(ms)) {

      this.#pending.push(entry);
    }

    if(init?.signal !== undefined) {

      entry.dispose = onAbort(init.signal, () => {

        this.#remove(entry);
        reject(abortError());
      });
    }

    return promise;
  }

  /**
   * Return the monotonic reading: the timeline every deadline sits on, starting at the origin and moved by {@link TestClock.advance} alone, never backward. A
   * {@link TestClock.stepWall} step never moves it, so a later reading less an earlier one is the time that passed between them, as on the platform, and that
   * difference is how a consumer measures elapsed time. The origin sits decades from a zero seed and from present-day epoch seeds alike, so a reading compared
   * with `now()`, or read as an absolute value, misses by decades. A step that is not a whole number of 1/8192 milliseconds reads back from the origin rounded by
   * well under a microsecond.
   *
   * @returns The monotonic reading, in milliseconds.
   */
  public monotonic(): number {

    return this.#monotonic;
  }

  /**
   * Return the wall reading: the seed, moved by every {@link TestClock.advance} step and by every {@link TestClock.stepWall} step, forward or back. It is a time of day a
   * step can move, so a consumer reads it for a timestamp and measures elapsed time as a difference of {@link TestClock.monotonic} readings instead.
   *
   * @returns The wall reading, in milliseconds.
   */
  public now(): number {

    return this.#wall;
  }

  /**
   * Register a callback timer that {@link TestClock.advance} runs when the monotonic timeline reaches its deadline: once at `this.monotonic() + ms`, or every `ms` from
   * that point when `init.repeat` is set. The deadline sits on the timeline alone, so a {@link TestClock.stepWall} step forward or back moves no fire, as the platform
   * moves no timer when its clock is set. The callback runs synchronously inside `advance`, not on a microtask, so a test reads its effects immediately after the
   * advance returns.
   *
   * A repeat floors BOTH its first deadline and its period at one millisecond, because the platform's `setInterval` floors a zero or negative period the same way - a
   * repeat seeded from a raw zero would otherwise fire once per pass rather than once per elapsed millisecond. A one-shot's non-positive `ms` is uncoerced, matching
   * `delay`, so it comes due at or before the timeline's reading and the very next `advance` (including `advance(0)`) flushes it. A `NaN` `ms` comes due one millisecond
   * out, a one-shot and a repeat's period alike, matching `delay` and the platform, which fires a `NaN` timer after one millisecond. The call's `ms` is recorded in
   * {@link TestClock.requested} as asked, before any coercion.
   *
   * A virtual timeline has no ceiling: a window past the platform timer's is registered as asked and comes due when `advance` reaches it, which is what the production
   * clock's chained arms deliver past the same boundary, so a consumer scheduling against a distant boundary runs one code path under the production clock and its
   * double. An infinite window registers no entry and never comes due, a one-shot and a repeat alike, as the production clock arms no timer for one.
   *
   * `init.unref` is accepted and ignored. A virtual timeline has no process to hold open, and the platform's unref decides only whether a pending timer keeps the
   * process alive rather than anything about when the timer fires, so a timer armed with the flag comes due on `advance` exactly as one armed without it. Accepting
   * it is what lets a consumer that sets the policy in production run its rows against this double without a second code path.
   *
   * @param callback - The function to run when the timer fires.
   * @param ms       - The timer's window, in milliseconds.
   * @param init     - Optional init options. `repeat` arms a repeating timer rather than a one-shot; `unref` is accepted and ignored.
   *
   * @returns A handle whose `[Symbol.dispose]` cancels the timer by removing its entry from the timeline. Disposing after a one-shot has fired, disposing a second
   * time, and disposing an infinite window's handle, which registered no entry, find nothing to remove and do nothing.
   */
  public schedule(callback: () => void, ms: number, init?: { repeat?: boolean; unref?: boolean }): Disposable {

    const span = dueIn(ms);
    const interval = Math.max(1, span);

    // Record the request as asked, before the `NaN` reading and the repeat floor, so the ledger reads back the window the consumer chose rather than the one the
    // platform would enforce.
    this.requested.push(ms);

    const entry: ClockEntry = (init?.repeat ?? false) ? { callback, deadline: this.#monotonic + interval, interval, kind: "repeat" } :
      { callback, deadline: this.#monotonic + span, kind: "once" };

    // An infinite window registers nothing, because it never comes due, so the handle below finds nothing to remove and its disposal does nothing.
    if(!neverElapses(ms)) {

      this.#pending.push(entry);
    }

    return { [Symbol.dispose]: (): void => this.#remove(entry) };
  }

  /**
   * Step the wall reading by `ms`, forward or back, as setting the platform's clock steps `Date.now()` - the network time sync after a host boots, or an operator
   * setting the time by hand. The step moves no entry: every pending delay and callback timer sits on the monotonic timeline, which a wall step never touches, so
   * each comes due exactly when it would have without the step, as on the platform. Nothing settles here, not even an entry that is already due, and `monotonic()`,
   * `pending`, `nextDeadline` and `requested` read the same afterwards; the next {@link TestClock.advance} settles whatever is due.
   *
   * @param ms - The step, in milliseconds: negative to set the wall clock back, and small enough that the wall reading stays finite.
   *
   * @throws `RangeError` when `ms` is `NaN`, or would carry the wall reading past the largest finite number, before the wall reading moves.
   */
  public stepWall(ms: number): void {

    // A wall reading that is not finite is one no later step could bring back to a time of day, whether one infinite step or finite steps that overflow carried it
    // there, so the step is refused before the reading moves.
    if(!Number.isFinite(this.#wall + ms)) {

      throw new RangeError("TestClock.stepWall: a step is a number of milliseconds that keeps the wall reading finite.");
    }

    this.#wall += ms;
  }

  /**
   * The earliest deadline among the registered entries that have not yet settled - delays and callback timers alike - on the monotonic timeline, and `null` when
   * nothing is pending. A test reads it against {@link TestClock.monotonic}, never against `now()`, to assert WHEN a consumer's next wait or next timer comes due:
   * `clock.nextDeadline - clock.monotonic()` is how far off it is, and a wall step leaves that difference as it was. {@link TestClock.pending} answers how many of
   * them are outstanding.
   *
   * @returns The earliest pending deadline, on the monotonic timeline, or `null` when nothing is pending.
   */
  public get nextDeadline(): Nullable<number> {

    // One pass, seeded from the list itself rather than from a sentinel bound, so the empty case falls out as null instead of as an infinity every caller would
    // have to recognize and translate.
    let earliest: Nullable<number> = null;

    for(const entry of this.#pending) {

      if((earliest === null) || (entry.deadline < earliest)) {

        earliest = entry.deadline;
      }
    }

    return earliest;
  }

  /**
   * The number of registered entries that have not yet settled, counting pending delays and armed callback timers together. A test reads this to assert a consumer
   * registered its waits and timers and later cleared them (no leak). A repeating timer counts once and keeps counting until its handle is disposed. A deadline is
   * one of these one-shots: it counts here until the clock crosses it or its holder disposes it, so a deadline whose holder released it when its work settled has
   * left the count. An infinite span registers no entry, so it never counts here.
   *
   * @returns The count of outstanding entries.
   */
  public get pending(): number {

    return this.#pending.length;
  }

  // Remove `entry` from `#pending` by identity. A guarded `indexOf` + `splice` makes a second removal (an abort that races a resolve, a handle disposed after its
  // one-shot fired) a safe no-op and never removes the wrong entry, so `#pending` stays consistent across any settle-and-cancel interleaving.
  #remove(entry: ClockEntry): void {

    const index = this.#pending.indexOf(entry);

    if(index !== -1) {

      this.#pending.splice(index, 1);
    }
  }
}
