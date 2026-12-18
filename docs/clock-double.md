[**homebridge-plugin-utils**](README.md)

***

[Home](README.md) / clock-double

# clock-double

A reusable, controllable [Clock](clock.md#clock) test double.

The [Clock](clock.md#clock) contract in `clock.ts` exists so a consuming plugin's time-dependent code can be driven without real wall-clock waits. This module ships the fake
that cashes that in: a [TestClock](#testclock) modeled on the platform's wall and monotonic clocks. On the platform, timers run on the monotonic clock, and
`Date.now()` is that clock plus an offset a clock step moves. The double holds a reading of each: the monotonic timeline, which [TestClock.advance](#advance) moves
forward and on which every pending entry's deadline sits, and the wall reading, which `advance` moves by the same step and [TestClock.stepWall](#stepwall) moves
alone. `monotonic()` returns the timeline's reading and `now()` the wall reading; `delay()` registers a pending wait that resolves only when `advance` crosses
its deadline, or rejects when its signal aborts - matching `node:timers/promises` `setTimeout`'s `AbortError` shape; `schedule()` registers a callback timer that
runs inside `advance` when its deadline is crossed, once or on repeat. A deadline from `armDeadline` is one of those callback timers: a one-shot entry that
aborts its signal when `advance` crosses it, with the same `TimeoutError` the platform's `AbortSignal.timeout` aborts with, and that leaves the timeline when its
holder disposes it. No real timers and no wall-clock are used, so a consumer's pacing, timeout, and heartbeat paths all run deterministically and instantly
under test.

Every shape shares ONE timeline, which is the point: a scenario spanning a backoff wait, a liveness deadline, and a bounded call's deadline is driven by a single
`advance` rather than by a clock for the waits and a mock-timer harness for the deadlines, and they interleave exactly as the platform would order them.

The wall reading moves apart from the timeline the way `Date.now()` does when the platform's clock is set: `stepWall` moves it forward or back and moves no entry,
so every pending wait and timer comes due exactly when it would have without the step, as on the platform. `advance` takes only a step of zero or more, because
monotonic time never runs backward. The readings start apart: the wall reading at the seed, and the monotonic reading at an origin far from a zero seed and
from present-day epoch seeds alike, so a consumer that compares a wall reading with a monotonic one misses by decades rather than by an amount a row could take for
a real interval. Elapsed time is a difference of monotonic readings. A step that is a whole number of 1/8192 milliseconds reads back from the origin exactly,
and any other step is rounded by well under a microsecond, an error that adds up across many such steps.

An infinite span never comes due, on the production clock and its double alike: the double registers no entry for one, so an infinite delay settles only when its
signal aborts, an infinite callback timer never fires, and `pending`, `nextDeadline` and `advanceToNext` never meet it. A `NaN` span comes due one millisecond out,
as the platform fires one, so every deadline on the timeline is one `advance` can reach.

Beside the timeline the double keeps the ledger a pacing assertion reads: `requested` is every `ms` a consumer asked for, in call order, and `advanceToNext()`
steps straight to the earliest pending deadline - so a suite drives a consumer's schedule by the numbers the consumer chose rather than by numbers it restates.

The double builds on the library's own primitives rather than hand-rolling them: [onAbort](util.md#onabort) wires the abort listener and yields the `Disposable` that detaches
it, and `Promise.withResolvers` captures each pending wait's deferred. The abort listener is detached on EITHER resolution path (deadline-crossed or aborted), so no
listener leaks onto a long-lived signal across many short waits.

## Testing

### TestClock

A controllable [Clock](clock.md#clock) double modeled on the platform's wall and monotonic clocks: a monotonic timeline carrying awaited delays and callback timers, and a
wall reading beside it. `monotonic()` returns the timeline's reading and `now()` the wall reading; `delay()` registers a pending wait that resolves only when
[TestClock.advance](#advance) crosses its deadline (in ascending-deadline order), or rejects with an `AbortError` (matching `node:timers/promises` `setTimeout` -
`name` `"AbortError"`, `code` `"ABORT_ERR"`, NOT the signal's reason) when its signal aborts; `schedule()` registers a callback timer that `advance` runs when it
crosses that deadline, once or on repeat; [TestClock.stepWall](#stepwall) moves the wall reading alone, as setting the clock moves `Date.now()` on the platform, and
moves no entry. No real timers or wall-clock are used. An infinite span registers nothing and never comes due, as on the production clock, so an infinite delay
settles only when its signal aborts and an infinite callback timer never fires.

A callback and an awaited delay settle at different moments, which a test that observes both has to account for: a callback runs SYNCHRONOUSLY inside `advance`,
while an awaited delay's continuation runs on a later microtask, so a callback firing at the same deadline as a delay observes the state `advance` has reached
rather than the state the awaiting code will later see.

Neither reading is the platform's. The wall reading starts at `start` (default `0`), so a suite that seeds a present-day epoch reads a plausible `Date.now()`, and
the monotonic reading starts at an origin of its own, decades from a zero seed and from present-day epoch seeds alike, so a consumer that mixes a wall reading
with a monotonic one, or reads a monotonic value as absolute, fails visibly rather than by a margin a row could take for a real interval. A consumer measures
elapsed time as a difference of monotonic readings, and reads the wall clock for what it is: a time of day that a step can move forward or back.

#### Example

```ts
import { TestClock } from "homebridge-plugin-utils/testing";

const clock = new TestClock();

const waited = clock.delay(100);
using heartbeat = clock.schedule(() => beat(), 25, { repeat: true });

// Setting the wall clock back an hour moves no deadline, as setting the clock moves no timer on the platform.
clock.stepWall(-3600000);

// Nothing resolves and nothing fires until the timeline crosses each deadline.
clock.advance(100);

await waited;
```

#### See

Clock

#### Implements

- [`Clock`](clock.md#clock)

#### Constructors

##### Constructor

```ts
new TestClock(start?): TestClock;
```

Construct a clock whose wall reading starts at `start` (default `0`) and whose monotonic timeline starts at an origin of its own, decades from a zero seed and from
present-day epoch seeds alike, so a consumer that compares one reading with the other misses by decades. `advance` then moves the monotonic and wall readings
alike by its step, and `stepWall` moves the wall reading alone.

###### Parameters

| Parameter | Type | Default value | Description |
| ------ | ------ | ------ | ------ |
| `start?` | `number` | `0` | The initial wall reading, in milliseconds: `0`, or a present-day epoch for a consumer that reads `now()` as a date. Defaults to `0`. |

###### Returns

[`TestClock`](#testclock)

###### Throws

`RangeError` when `start` is `NaN` or infinite, because every reading the clock gives is finite.

#### Properties

| Property | Modifier | Type | Default value | Description |
| ------ | ------ | ------ | ------ | ------ |
| <a id="requested"></a> `requested` | `public readonly` | `number`[] | `[]` | Every `ms` a [TestClock.delay](#delay) or [TestClock.schedule](#schedule) call asked for, in call order, a deadline's span among them through the `schedule` call it is armed on, each as asked. A request lands here before any entry is registered and whatever later becomes of it, so a delay the clock crossed, one whose signal aborted mid-wait, one whose signal was already aborted, a cancelled callback timer, a deadline its holder released, and an infinite span that registers no entry at all appear. That is the ledger a suite does its cadence arithmetic against - a history that dropped the entries which never came due would understate exactly the loops worth asserting on. Delays, callback timers, and deadlines share it, so a clock driving several timers at once is read BY VALUE (`requested.includes(...)`, a count of a given window) rather than at a fixed index, since the interleaving depends on what the consumer armed when. |

#### Accessors

##### nextDeadline

###### Get Signature

```ts
get nextDeadline(): Nullable<number>;
```

The earliest deadline among the registered entries that have not yet settled - delays and callback timers alike - on the monotonic timeline, and `null` when
nothing is pending. A test reads it against [TestClock.monotonic](#monotonic), never against `now()`, to assert WHEN a consumer's next wait or next timer comes due:
`clock.nextDeadline - clock.monotonic()` is how far off it is, and a wall step leaves that difference as it was. [TestClock.pending](#pending) answers how many of
them are outstanding.

###### Returns

[`Nullable`](util.md#nullable)\<`number`\>

The earliest pending deadline, on the monotonic timeline, or `null` when nothing is pending.

##### pending

###### Get Signature

```ts
get pending(): number;
```

The number of registered entries that have not yet settled, counting pending delays and armed callback timers together. A test reads this to assert a consumer
registered its waits and timers and later cleared them (no leak). A repeating timer counts once and keeps counting until its handle is disposed. A deadline is
one of these one-shots: it counts here until the clock crosses it or its holder disposes it, so a deadline whose holder released it when its work settled has
left the count. An infinite span registers no entry, so it never counts here.

###### Returns

`number`

The count of outstanding entries.

#### Methods

##### advance()

```ts
advance(ms): void;
```

Let `ms` milliseconds pass: move the monotonic timeline and the wall reading by the same step, as the platform's clocks move together while time passes, then
resolve every delay and run every callback timer whose deadline the timeline has reached. `advance(0)` moves neither reading but STILL flushes any already-due
entry (a `delay(0)`, a zero-delay callback timer, or an entry with a non-positive `ms`), so a zero or negative window is never a lost wakeup. The step is zero or
more, because monotonic time never runs backward; a wall clock set back, or set forward without time passing, is [TestClock.stepWall](#stepwall)'s step, which moves
no entry. A step that is not a whole number of 1/8192 milliseconds reads back from the timeline's origin rounded by well under a microsecond.

Due entries settle in ASCENDING deadline order; entries that share a deadline keep their FIFO registration order, because each pass snapshots before any removal and
the numeric sort is stable - matching how the platform fires equal-deadline timers in scheduling order. A delay is removed by identity and has its abort listener
detached before it resolves, so the resolve path leaks no listener; a one-shot is removed before its callback runs; a repeat re-arms from its own deadline and stays.

A callback runs synchronously inside this call, so it observes the clock mid-pass and may register or cancel entries. Anything it arms that is ALREADY due
fires within this same `advance`, which also means a callback that re-arms a zero-delay one-shot on every fire spins here just as it would on the platform -
neither ever terminates. The mechanism differs, though: the platform defers each re-armed timer to a later event-loop turn, yielding control between fires,
while this loop re-snapshots and fires already-due entries synchronously within the same call, with no yield point until the chain is exhausted.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ms` | `number` | The time that passes, in milliseconds: zero or more, and small enough that both readings stay finite. |

###### Returns

`void`

###### Throws

`RangeError` when `ms` is negative or `NaN`, or would carry either reading past the largest finite number, before the monotonic or the wall reading
moves or anything settles.

##### advanceToNext()

```ts
advanceToNext(): boolean;
```

Advance the clock to the earliest pending deadline and settle everything due there - the step a consumer's next real timer firing would produce. Delays and
callback timers are equal candidates for that deadline. A clock with nothing pending answers `false` and moves neither reading, and an infinite span registers no
entry, so a clock holding only infinite waits and timers answers `false` as well and the step is never an infinite one.

The step is `Math.max(0, deadline - monotonic())`, measured on the monotonic timeline every deadline sits on, so a wall step taken since an entry was armed
changes nothing about when the step lands, and the wall reading moves by the same step. An entry that is already due - a `delay(0)`, or an entry with a negative
`ms` - is flushed through [TestClock.advance](#advance)'s zero path rather than reached backward for. Entries sharing the earliest deadline settle together within
the one step, in [TestClock.advance](#advance)'s own order, since `advance` stays the single place an entry settles. A whole schedule drains with
`while(clock.advanceToNext()) { ... }`: each pass settles one deadline's worth of entries, and the loop ends when nothing is left - though a repeating timer never
empties the list, so a drain loop over one of those needs its own bound.

###### Returns

`boolean`

`true` when a deadline was stepped to, `false` when nothing was pending.

##### delay()

```ts
delay(ms, init?): Promise<void>;
```

Register a delay that resolves when the monotonic timeline reaches `this.monotonic() + ms`, or rejects with an `AbortError` (matching `node:timers/promises`) if
`init.signal` aborts first. The deadline sits on the timeline alone, so a [TestClock.stepWall](#stepwall) step forward or back leaves the wait due exactly `ms` after it
was asked for, as the platform leaves a timer when its clock is set. A non-positive `ms` yields a deadline at or before the timeline's reading, which the very
next [TestClock.advance](#advance) (including `advance(0)`) flushes. A `NaN` `ms` comes due one millisecond out, as the platform fires one. An infinite `ms`
registers no entry, as the production clock arms no timer for one, so the wait never comes due: it rejects when `init.signal` aborts and never settles without
a signal.

A pre-aborted signal rejects on the executor's microtask exactly as `systemClock` does (NOT a synchronous throw): [onAbort](util.md#onabort) fires the handler inline, which
removes any entry the call registered and rejects, so the entry never lingers in `pending`. In every case the call's `ms` is recorded in [TestClock.requested](#requested).

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ms` | `number` | The delay, in milliseconds. May be zero or negative (flushed by the next `advance`), or infinite (never due). |
| `init?` | \{ `signal?`: [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal); \} | Optional init options. A supplied `signal` rejects the wait with an `AbortError` when it aborts. |
| `init.signal?` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | - |

###### Returns

[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`void`\>

A promise that resolves when the deadline is crossed, or rejects with an `AbortError` if the signal aborts first.

###### Implementation of

[`Clock`](clock.md#clock).[`delay`](clock.md#delay)

##### monotonic()

```ts
monotonic(): number;
```

Return the monotonic reading: the timeline every deadline sits on, starting at the origin and moved by [TestClock.advance](#advance) alone, never backward. A
[TestClock.stepWall](#stepwall) step never moves it, so a later reading less an earlier one is the time that passed between them, as on the platform, and that
difference is how a consumer measures elapsed time. The origin sits decades from a zero seed and from present-day epoch seeds alike, so a reading compared
with `now()`, or read as an absolute value, misses by decades. A step that is not a whole number of 1/8192 milliseconds reads back from the origin rounded by
well under a microsecond.

###### Returns

`number`

The monotonic reading, in milliseconds.

###### Implementation of

[`Clock`](clock.md#clock).[`monotonic`](clock.md#monotonic)

##### now()

```ts
now(): number;
```

Return the wall reading: the seed, moved by every [TestClock.advance](#advance) step and by every [TestClock.stepWall](#stepwall) step, forward or back. It is a time of day a
step can move, so a consumer reads it for a timestamp and measures elapsed time as a difference of [TestClock.monotonic](#monotonic) readings instead.

###### Returns

`number`

The wall reading, in milliseconds.

###### Implementation of

[`Clock`](clock.md#clock).[`now`](clock.md#now)

##### schedule()

```ts
schedule(
   callback, 
   ms, 
   init?
): Disposable;
```

Register a callback timer that [TestClock.advance](#advance) runs when the monotonic timeline reaches its deadline: once at `this.monotonic() + ms`, or every `ms` from
that point when `init.repeat` is set. The deadline sits on the timeline alone, so a [TestClock.stepWall](#stepwall) step forward or back moves no fire, as the platform
moves no timer when its clock is set. The callback runs synchronously inside `advance`, not on a microtask, so a test reads its effects immediately after the
advance returns.

A repeat floors BOTH its first deadline and its period at one millisecond, because the platform's `setInterval` floors a zero or negative period the same way - a
repeat seeded from a raw zero would otherwise fire once per pass rather than once per elapsed millisecond. A one-shot's non-positive `ms` is uncoerced, matching
`delay`, so it comes due at or before the timeline's reading and the very next `advance` (including `advance(0)`) flushes it. A `NaN` `ms` comes due one millisecond
out, a one-shot and a repeat's period alike, matching `delay` and the platform, which fires a `NaN` timer after one millisecond. The call's `ms` is recorded in
[TestClock.requested](#requested) as asked, before any coercion.

A virtual timeline has no ceiling: a window past the platform timer's is registered as asked and comes due when `advance` reaches it, which is what the production
clock's chained arms deliver past the same boundary, so a consumer scheduling against a distant boundary runs one code path under the production clock and its
double. An infinite window registers no entry and never comes due, a one-shot and a repeat alike, as the production clock arms no timer for one.

`init.unref` is accepted and ignored. A virtual timeline has no process to hold open, and the platform's unref decides only whether a pending timer keeps the
process alive rather than anything about when the timer fires, so a timer armed with the flag comes due on `advance` exactly as one armed without it. Accepting
it is what lets a consumer that sets the policy in production run its rows against this double without a second code path.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `callback` | () => `void` | The function to run when the timer fires. |
| `ms` | `number` | The timer's window, in milliseconds. |
| `init?` | \{ `repeat?`: `boolean`; `unref?`: `boolean`; \} | Optional init options. `repeat` arms a repeating timer rather than a one-shot; `unref` is accepted and ignored. |
| `init.repeat?` | `boolean` | - |
| `init.unref?` | `boolean` | - |

###### Returns

[`Disposable`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Symbol/dispose)

A handle whose `[Symbol.dispose]` cancels the timer by removing its entry from the timeline. Disposing after a one-shot has fired, disposing a second
time, and disposing an infinite window's handle, which registered no entry, find nothing to remove and do nothing.

###### Implementation of

[`Clock`](clock.md#clock).[`schedule`](clock.md#schedule)

##### stepWall()

```ts
stepWall(ms): void;
```

Step the wall reading by `ms`, forward or back, as setting the platform's clock steps `Date.now()` - the network time sync after a host boots, or an operator
setting the time by hand. The step moves no entry: every pending delay and callback timer sits on the monotonic timeline, which a wall step never touches, so
each comes due exactly when it would have without the step, as on the platform. Nothing settles here, not even an entry that is already due, and `monotonic()`,
`pending`, `nextDeadline` and `requested` read the same afterwards; the next [TestClock.advance](#advance) settles whatever is due.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `ms` | `number` | The step, in milliseconds: negative to set the wall clock back, and small enough that the wall reading stays finite. |

###### Returns

`void`

###### Throws

`RangeError` when `ms` is `NaN`, or would carry the wall reading past the largest finite number, before the wall reading moves.
