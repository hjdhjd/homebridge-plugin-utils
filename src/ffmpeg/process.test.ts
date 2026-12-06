/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/process.test.ts: Unit tests for the FfmpegProcess base class - spawn-on-construction, composed signal lifecycle, ready/exited promises, reason-based teardown,
 * the ending callbacks, derived getters, startup timeout, AsyncDisposable semantics, and the further output pipes a subclass asks for.
 */
import type { CapturingLog, TestLogEntry } from "../testing/index.ts";
import type { FfmpegEnding, FfmpegEndingVerdict, FfmpegProcessExitInfo } from "./process.ts";
import { HbpuAbortError, composeSignals } from "../util.ts";
import { capturingLog, errnoError, expectAt, hardwareDecoderRefusalLine, linesAt, logCount, settle } from "../testing/index.ts";
import { describe, mock, test } from "node:test";
import type { Clock } from "../clock.ts";
import { FfmpegOptions } from "./options.ts";
import { FfmpegProcess } from "./process.ts";
import type { Readable } from "node:stream";
import { TestClock } from "../clock-double.ts";
import assert from "node:assert/strict";
import { captureUncaughtExceptions } from "./process-parity.helpers.ts";
import { makeCodecs } from "./codecs.helpers.ts";
import { once } from "node:events";
import { text } from "node:stream/consumers";

// Overrides accepted by {@link makeOptions}. Narrow keys cover only the fields FfmpegProcess actually reads, so tests can exercise individual branches (e.g.,
// `verbose: true` to cover the live-log path) without reconstructing the full options shape each time.
interface TestOptionsOverrides {

  clock?: Clock;
  debug?: boolean;
  ffmpegExec?: string;
  verbose?: boolean;
}

// Construct a real `FfmpegOptions` backed by a `makeCodecs` codec snapshot. `ffmpegExec` defaults to `process.execPath` so every test resolves to the running
// Node binary; hardware flags are both `false` because `FfmpegProcess` doesn't read them and software-only configs exercise the live-log / spawn plumbing that this
// suite cares about. Using the real constructor means the test reads hit the real getters on the real class - stub drift is impossible.
function makeOptions(logger: CapturingLog = capturingLog(), overrides: TestOptionsOverrides = {}): FfmpegOptions {

  return new FfmpegOptions({

    clock: overrides.clock,
    codecSupport: makeCodecs({

      ffmpegExec: overrides.ffmpegExec ?? process.execPath,
      ffmpegVersion: "test",
      verbose: overrides.verbose ?? false
    }),
    debug: overrides.debug ?? false,
    hardwareDecoding: false,
    hardwareTranscoding: false,
    log: logger,
    name: (): string => "test"
  });
}

// Inline Node script - produces a single stderr line, then exits with the given code after an optional delay. Used throughout the suite as a deterministic stand-in for
// FFmpeg's "emit to stderr, run briefly, exit" shape.
function stderrThenExit(exitCode = 0, delayMs = 10, message = "hello"): string[] {

  const script = "process.stderr.write(" + JSON.stringify(message + "\n") + "); setTimeout(() => process.exit(" + exitCode.toString() + "), " + delayMs.toString() + ");";

  return [ "-e", script ];
}

// Inline Node script - emits a stderr line, then idles indefinitely. Used to exercise abort-while-running flows. The child is kept alive by a long-lived interval so the
// parent's abort is the only way for it to exit.
function stderrThenIdle(message = "ready"): string[] {

  return [ "-e", "process.stderr.write(" + JSON.stringify(message + "\n") + "); setInterval(() => {}, 100000);" ];
}

// Inline Node script - writes NOTHING to stderr and idles. Used to exercise the startup-timeout path.
function silentIdle(): string[] {

  return [ "-e", "setInterval(() => {}, 100000);" ];
}

// Inline Node script - writes NOTHING to stderr and exits at once with code 0. Stands in for a silent child that ends inside its startup window.
function silentExit(): string[] {

  return [ "-e", "process.exit(0);" ];
}

describe("FfmpegProcess - construction and readiness", () => {

  test("spawns on construction and resolves ready on first stderr output", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle("booting"), signal: t.signal });

    // If construction did not spawn, this await would never resolve. A short timer in the body would also hang.
    await proc.ready;

    assert.equal(proc.aborted, false);
    assert.equal(proc.hasError, false);
    assert.equal(proc.isTimedOut, false);
    assert.ok(proc.stderrLog.includes("booting"));
  });

  test("exited resolves with clean exit info when the child exits with code 0", async () => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenExit(0, 10) });

    const exit: FfmpegProcessExitInfo = await proc.exited;

    assert.equal(exit.exitCode, 0);
    assert.equal(exit.exitSignal, null);

    // After a natural clean exit, signal aborts with reason "closed" - hasError must be false.
    assert.equal(proc.aborted, true);
    assert.equal(proc.hasError, false);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "closed" });
  });

  test("exited resolves with non-zero code and signal.reason names the failure", async () => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenExit(3, 10) });

    const exit = await proc.exited;

    assert.equal(exit.exitCode, 3);
    assert.equal(exit.exitSignal, null);

    assert.equal(proc.hasError, true);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "failed" });
  });

  test("stderrLog accumulates lines across chunks and preserves them after exit", async () => {

    // Multi-line stderr output, all before exit.
    const script = [ "-e",
      "process.stderr.write(\"alpha\\nbeta\\n\"); process.stderr.write(\"gamma\\n\"); setTimeout(() => process.exit(0), 10);" ];

    await using proc = new FfmpegProcess(makeOptions(), { args: script });

    await proc.exited;

    assert.deepEqual(proc.stderrLog.slice(0, 3), [ "alpha", "beta", "gamma" ]);
  });

  test("args are captured immutably at construction - caller-side mutations do not leak", async () => {

    const logger = capturingLog();
    const args = [ "-e", "process.stderr.write(\"x\\n\"); setTimeout(() => process.exit(1), 20);" ];
    const expected = [...args];

    await using proc = new FfmpegProcess(makeOptions(logger), { args });

    // Freezing a copy of the caller's args at assignment means later caller-side mutation cannot leak into the stored `args` or into teardown logging.
    args.push("SHOULD-NEVER-APPEAR");

    await proc.exited;

    // Assert the stored vector positively as well: a view answering with an empty array would satisfy the negative log assertion below while telling a caller nothing
    // true about what the process was spawned with. Frozenness is asserted beside the content because the content assertion alone cannot see the difference: a getter
    // answering a fresh copy on every read would satisfy it while handing every caller a mutable array, and the readonly type that says otherwise is erased at
    // runtime.
    assert.deepEqual([...proc.commandLine], expected, "the exposed command line must be the vector supplied at construction, untouched by the caller's later push");
    assert.ok(Object.isFrozen(proc.commandLine), "the exposed command line must be the frozen vector itself rather than a copy of it");

    const loggedCommand = logger.entries.flatMap((entry) => entry.params).filter((param) => typeof param === "string").join(" ");

    assert.ok(!loggedCommand.includes("SHOULD-NEVER-APPEAR"), "caller-side args mutation must not leak into any log line");
  });
});

describe("FfmpegProcess - abort paths", () => {

  test("abort() with no reason defaults to HbpuAbortError(shutdown)", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    proc.abort();

    await proc.exited;

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "shutdown" });
  });

  test("abort() passes explicit HbpuAbortError reasons through unchanged", async (t) => {

    const reasons = [ "closed", "failed", "replaced", "shutdown", "timeout" ] as const;

    for(const reason of reasons) {

      // Each case runs its own process since abort is one-shot per instance. The `await using` declaration releases the prior iteration's process before the next
      // iteration constructs a new one.
      // eslint-disable-next-line no-await-in-loop
      await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

      // eslint-disable-next-line no-await-in-loop
      await proc.ready;

      const error = new HbpuAbortError(reason);

      proc.abort(error);

      // eslint-disable-next-line no-await-in-loop
      await proc.exited;

      assert.equal(proc.signal.reason, error, "reason should be the exact error instance passed to abort()");
      assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: reason });
    }
  });

  test("re-abort guard: abort() before exit keeps the original reason despite kill-driven exit", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    const reason = new HbpuAbortError("replaced");

    proc.abort(reason);

    // The child is now being killed by Node's spawn({ signal, killSignal }). When the kill-driven "exit" fires, #onExit would normally abort with "failed" because
    // the exit code is non-zero, but the re-abort guard preserves our "replaced" reason.
    const exit = await proc.exited;

    assert.equal(proc.signal.reason, reason);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "replaced" });
    assert.equal(proc.hasError, false, "hasError must not trigger just because the kill produced a nonzero exit");

    // The exit info itself still reflects what actually happened at the syscall level - the abort-guard preserves the reason, not the exit code.
    assert.ok((exit.exitSignal !== null) || (exit.exitCode !== 0), "kill-driven exit should surface either a signal or a non-zero exit code");
  });

  test("parent signal propagates: aborting the parent aborts the process with the parent's reason", async (t) => {

    const parent = new AbortController();
    const parentReason = new HbpuAbortError("shutdown");

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: composeSignals(parent.signal, t.signal) });

    await proc.ready;

    parent.abort(parentReason);

    await proc.exited;

    // AbortSignal.any preserves the first-aborting source's reason, so the process's composed signal should carry exactly the parent's reason.
    assert.equal(proc.signal.reason, parentReason);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "shutdown" });
  });

  test("a pre-aborted parent signal aborts the process immediately on construction", async () => {

    const parent = new AbortController();
    const parentReason = new HbpuAbortError("shutdown");

    parent.abort(parentReason);

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: parent.signal });

    assert.equal(proc.aborted, true, "composed signal should be aborted the moment the constructor returns");

    await assert.rejects(proc.ready, (error: unknown) => error === parentReason);
  });

  test("abort() is safe to call more than once - the first reason wins and subsequent calls are no-ops", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    const first = new HbpuAbortError("replaced");
    const second = new HbpuAbortError("shutdown");

    proc.abort(first);

    // Second call must not overwrite the first reason. The class contract promises "safe to call more than once; subsequent calls are no-ops".
    proc.abort(second);

    await proc.exited;

    assert.equal(proc.signal.reason, first, "the first abort reason must persist through subsequent abort() calls");
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "replaced" });
  });
});

describe("FfmpegProcess - derived getters", () => {

  test("isTimedOut returns true for HbpuAbortError(timeout)", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    proc.abort(new HbpuAbortError("timeout"));

    await proc.exited;

    assert.equal(proc.isTimedOut, true);
    assert.equal(proc.hasError, false);
  });

  test("isTimedOut returns true for a platform TimeoutError as the signal.reason", async (t) => {

    const outerTimeout = AbortSignal.timeout(5);

    // Wait for the timeout to fire, then pass its reason directly to abort() to simulate a platform-timeout-driven teardown. `events.once` on the abort signal is
    // the modern Node idiom - no manual addEventListener + Promise wrapper.
    await once(outerTimeout, "abort");

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    proc.abort(outerTimeout.reason);

    await proc.exited;

    assert.equal(proc.isTimedOut, true, "platform TimeoutError should be recognized as a timeout by isTimedOut");
  });

  test("hasError returns true only for HbpuAbortError(failed)", async () => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenExit(1, 10) });

    await proc.exited;

    assert.equal(proc.hasError, true);
    assert.equal(proc.isTimedOut, false);
  });

  test("aborted mirrors signal.aborted", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    // Wait for ready so the child has definitely exec'd - we want to exercise the "abort a running child" transition, not a spawn/abort race.
    await proc.ready;

    assert.equal(proc.aborted, false);
    assert.equal(proc.signal.aborted, false);

    proc.abort();

    assert.equal(proc.aborted, true);
    assert.equal(proc.signal.aborted, true);

    await proc.exited;
  });
});

describe("FfmpegProcess - startup timeout", () => {

  test("aborts with HbpuAbortError(timeout) when no stderr arrives within the window", async (t) => {

    await using proc = new FfmpegProcess(makeOptions(), { args: silentIdle(), signal: t.signal, startupTimeout: 50 });

    // The process never writes to stderr, so ready should never resolve - it should reject with the timeout reason once the watchdog fires.
    await assert.rejects(proc.ready, { constructor: HbpuAbortError, name: "timeout" });

    assert.equal(proc.isTimedOut, true);

    await proc.exited;
  });

  test("arms the window on the options' clock, so an advance on virtual time fires the watchdog", async (t) => {

    // The virtual-time twin of the row above: same construction, same outcome, but the window is armed on an injected clock instead of on real time. The ledger
    // readings are what prove where the deadline landed - against a platform-armed window they would both be empty and the advance would cross nothing.
    const clock = new TestClock();

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: silentIdle(), signal: t.signal, startupTimeout: 50 });

    assert.equal(clock.pending, 1, "the startup window is registered on the injected clock");
    assert.deepEqual(clock.requested, [50], "for exactly the window the caller configured");

    clock.advance(50);

    await assert.rejects(proc.ready, { constructor: HbpuAbortError, name: "timeout" });

    assert.equal(proc.isTimedOut, true, "and the process reports the timeout teardown");

    await proc.exited;
  });

  test("the first stderr byte clears the window from the clock, so crossing it afterwards aborts nothing", async (t) => {

    const clock = new TestClock();

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: stderrThenIdle(), signal: t.signal, startupTimeout: 50 });

    assert.equal(clock.pending, 1, "the startup window is armed before the child has written anything");

    await proc.ready;

    assert.equal(clock.pending, 0, "the first stderr byte clears it from the clock");

    clock.advance(50);

    assert.equal(proc.aborted, false, "so crossing the window leaves the process running");
  });

  test("a parent signal aborting inside the window clears it from the clock", async () => {

    const clock = new TestClock();
    const parent = new AbortController();

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: silentIdle(), signal: parent.signal, startupTimeout: 50 });

    assert.equal(clock.pending, 1, "the startup window is armed");

    parent.abort(new HbpuAbortError("shutdown"));

    assert.equal(clock.pending, 0, "the parent's abort clears it at once, through the watchdog's own listener on the process signal");

    await proc.exited;

    assert.equal(proc.isTimedOut, false, "and the process ends on the parent's reason rather than a timeout");
  });

  test("a parent signal already aborted at construction leaves the window unarmed", async () => {

    const clock = new TestClock();
    const parent = new AbortController();

    parent.abort(new HbpuAbortError("shutdown"));

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: silentIdle(), signal: parent.signal, startupTimeout: 50 });

    assert.equal(proc.aborted, true, "the process is aborted the moment the constructor returns");
    assert.equal(clock.pending, 0, "and nothing is on the clock");
    assert.deepEqual(clock.requested, [], "because the window was never armed");
  });

  test("a silent child that exits inside the window leaves nothing on the clock", async () => {

    const clock = new TestClock();

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: silentExit(), startupTimeout: 50 });

    assert.equal(clock.pending, 1, "the startup window is armed while the child runs");

    await proc.exited;

    assert.equal(clock.pending, 0, "the child's exit aborts the process signal, which clears the window");
    assert.equal(proc.isTimedOut, false, "so the process ends on its exit rather than a timeout");
  });

  test("an injected clock with no startup timeout is asked for no window", async (t) => {

    const clock = new TestClock();

    await using proc = new FfmpegProcess(makeOptions(capturingLog(), { clock }), { args: stderrThenIdle(), signal: t.signal });

    assert.deepEqual(clock.requested, [], "no window is asked of the clock");
    assert.equal(clock.pending, 0, "and nothing is on it");

    await proc.ready;
  });
});

describe("FfmpegProcess - asyncDispose", () => {

  test("await using tears down the child by the time the block exits", async (t) => {

    let exitResolved = false;

    {

      await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

      await proc.ready;

      // Wire the flag through `exited` so we can assert below that dispose awaited actual termination.
      void proc.exited.then(() => {

        exitResolved = true;
      });

      // Block ends here; AsyncDisposable runs, aborts the child, awaits exit.
    }

    // After the `await using` scope exits, proc has been disposed. We run a microtask to give the `.then` handler above a chance to fire; then assert.
    await Promise.resolve();

    assert.equal(exitResolved, true, "[Symbol.asyncDispose] must await `exited` before returning");
  });

  test("explicit asyncDispose aborts and waits for exit", async (t) => {

    // The explicit `[Symbol.asyncDispose]()` call below is the line under test - we want to verify the dispose method works when invoked directly. `await using` is
    // a belt-and-suspenders safety net so a future regression that lets `proc.ready` reject (e.g., a startup timeout, an ENOENT path) does not leak the proc. When
    // dispose has already run by the time the block exits, the auto-dispose is a no-op because a repeat abort does nothing and `exited` has already settled.
    await using proc = new FfmpegProcess(makeOptions(), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;
    await proc[Symbol.asyncDispose]();

    assert.equal(proc.aborted, true);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "shutdown" });
  });
});

describe("FfmpegProcess - spawn failure", () => {

  test("ENOENT: exited rejects and signal.reason is HbpuAbortError(failed)", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger, { ffmpegExec: "/definitely/not/a/real/binary/ffmpeg-" + Date.now().toString() });

    await using proc = new FfmpegProcess(options, { args: [] });

    await assert.rejects(proc.ready, { constructor: HbpuAbortError, name: "failed" });
    await assert.rejects(proc.exited, { constructor: HbpuAbortError, name: "failed" });

    assert.equal(proc.hasError, true);

    // The spawn-error path logs the generic "FFmpeg failed to start" diagnostic at error level.
    const errorLogs = logger.entries.filter((e) => e.level === "error");

    assert.ok(errorLogs.some((entry) => entry.message.includes("FFmpeg failed to start")), "ENOENT should log an error-level diagnostic");
  });
});

describe("FfmpegProcess - live-log paths", () => {

  // Helper: run a short-lived process with the given options overrides and return the captured log entries. Every case in this block wants the same setup - construct,
  // wait for exit, inspect entries - so extracting it keeps each test focused on its assertion.
  async function runForLogs(overrides: TestOptionsOverrides, args: string[]): Promise<readonly TestLogEntry[]> {

    const logger = capturingLog();

    await using proc = new FfmpegProcess(makeOptions(logger, overrides), { args });

    await proc.exited.catch(() => { /* Exit outcome is not the subject under test here. */ });

    return logger.entries;
  }

  test("verbose: true routes stderr lines to log.info", async () => {

    const entries = await runForLogs({ verbose: true }, stderrThenExit(0, 10, "VISIBLE_LINE"));

    assert.ok(entries.some((entry) => (entry.level === "info") && (entry.message === "VISIBLE_LINE")),
      "a verbose process must surface its stderr line via log.info");
  });

  test("debug: true routes stderr lines to log.info", async () => {

    const entries = await runForLogs({ debug: true }, stderrThenExit(0, 10, "VISIBLE_LINE"));

    assert.ok(entries.some((entry) => (entry.level === "info") && (entry.message === "VISIBLE_LINE")),
      "a debug-enabled process must surface its stderr line via log.info");
  });

  test("-loglevel in args routes stderr lines to log.info", async () => {

    // Node does not understand `-loglevel`; the `--` separator tells Node that everything after it is positional argv. Our class still sees `-loglevel` in
    // `args.includes("-loglevel")`, which is exactly the decision the live-log branch is gated on.
    const entries = await runForLogs({}, [ ...stderrThenExit(0, 10, "VISIBLE_LINE"), "--", "-loglevel", "info" ]);

    assert.ok(entries.some((entry) => (entry.level === "info") && (entry.message === "VISIBLE_LINE")),
      "a process spawned with -loglevel in args must surface stderr via log.info regardless of verbose/debug flags");
  });

  test("default configuration keeps stderr out of log.info and at debug only", async () => {

    const entries = await runForLogs({}, stderrThenExit(0, 10, "QUIET_LINE"));

    // Under defaults, stderr lines are accumulated to stderrLog but NOT mirrored to log.info. The only info-level entry that should appear is nothing at all.
    const infoLines = entries.filter((entry) => (entry.level === "info") && (entry.message === "QUIET_LINE"));

    assert.equal(infoLines.length, 0, "default (non-verbose, non-debug, no -loglevel) must not route stderr to log.info");
  });

  test("construction-time command log fires at info when live-log is active", async () => {

    const entries = await runForLogs({ verbose: true }, stderrThenExit(0, 10));

    const commandLogs = entries.filter((entry) => entry.message.startsWith("FFmpeg command (version:"));

    assert.ok(commandLogs.some((entry) => entry.level === "info"), "the construction-time command log must fire at info under live-log");
    assert.ok(!commandLogs.some((entry) => entry.level === "debug"), "no debug duplicate of the command log should appear under live-log");
  });

  test("construction-time command log fires at debug when live-log is inactive", async () => {

    const entries = await runForLogs({}, stderrThenExit(0, 10));

    const commandLogs = entries.filter((entry) => entry.message.startsWith("FFmpeg command (version:"));

    assert.ok(commandLogs.some((entry) => entry.level === "debug"), "the construction-time command log must fire at debug when live-log is inactive");
    assert.ok(!commandLogs.some((entry) => entry.level === "info"), "no info duplicate of the command log should appear outside live-log");
  });
});

describe("FfmpegProcess - teardown logging", () => {

  // Helper: abort with a "failed" reason carrying the supplied `cause`, then return the error-level entries emitted during teardown. Encapsulates the "abort a running
  // child with a crafted cause and read the log" pattern shared by every test in this block.
  async function failWithCause(row: AbortSignal, cause: unknown): Promise<readonly TestLogEntry[]> {

    const logger = capturingLog();

    await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), signal: row });

    await proc.ready;

    proc.abort(new HbpuAbortError("failed", { cause }));

    await proc.exited;

    return logger.entries.filter((entry) => entry.level === "error");
  }

  test("FfmpegProcessExitInfo cause renders as exit-code context", async (t) => {

    const errorEntries = await failWithCause(t.signal, { exitCode: 42, exitSignal: null });

    // The first error log embeds the describeCause output as its `%s` parameter. We look across all params for the expected fragment to stay robust to format tweaks.
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment.includes("exit code 42")), "exit-info cause must render as \"exit code N\"");
  });

  test("exit-signal-only cause renders as signal context", async (t) => {

    const errorEntries = await failWithCause(t.signal, { exitCode: null, exitSignal: "SIGKILL" });
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment.includes("signal SIGKILL")), "signal-only exit-info cause must render as \"signal S\"");
  });

  test("exit-info cause with neither a code nor a signal renders as no exit information", async (t) => {

    const errorEntries = await failWithCause(t.signal, { exitCode: null, exitSignal: null });
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment === "no exit information"), "an empty exit-info cause must render as \"Reason: no exit information.\"");
  });

  test("Error cause renders via the error message", async (t) => {

    const errorEntries = await failWithCause(t.signal, new Error("underlying boom"));
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment.includes("underlying boom")), "Error cause must surface its .message through the teardown log");
  });

  test("null cause does not crash teardown", async (t) => {

    // A null cause must not crash the teardown logger; isExitInfoShape's object/null guard keeps the "in" check from throwing on a null cause.
    const errorEntries = await failWithCause(t.signal, null);
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment === "unknown"), "null cause must render as \"unknown\" without crashing");
  });

  test("primitive cause does not crash teardown", async (t) => {

    // Covers the same class of bug for numbers, strings, booleans - anything where the `in` operator would throw. A single representative check is enough; the
    // isExitInfoShape guard covers the whole "not an object" branch uniformly.
    const errorEntries = await failWithCause(t.signal, 42);
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment === "unknown"), "primitive cause must render as \"unknown\" without crashing");
  });

  test("malformed cause with wrong property types does not masquerade as valid exit info", async (t) => {

    // Object shape resembles FfmpegProcessExitInfo but the property types do not match (exitCode must be number|null, exitSignal must be string|null). The type guard
    // must reject this, otherwise describeCause would coerce the values into a nonsense log line like "exit code [object Object]". Regression test: the guard promises
    // property types at the type level; its runtime check must honor that promise.
    const errorEntries = await failWithCause(t.signal, { exitCode: "not-a-number", exitSignal: 42 });
    const fragments = errorEntries.flatMap((entry) => entry.params).filter((param) => typeof param === "string");

    assert.ok(fragments.some((fragment) => fragment === "unknown"),
      "cause shapes that do not satisfy FfmpegProcessExitInfo's declared property types must fall through to \"unknown\"");
  });

  test("failed teardown dumps stderrLog at error level", async (t) => {

    const logger = capturingLog();
    const script = [ "-e", "process.stderr.write(\"diagnostic-line\\n\"); setInterval(() => {}, 100000);" ];

    await using proc = new FfmpegProcess(makeOptions(logger), { args: script, signal: t.signal });

    await proc.ready;

    proc.abort(new HbpuAbortError("failed", { cause: { exitCode: 1, exitSignal: null } }));

    await proc.exited;

    const errorEntries = logger.entries.filter((entry) => entry.level === "error");

    assert.ok(errorEntries.some((entry) => entry.message === "diagnostic-line"),
      "failed teardown must dump accumulated stderr lines at error level so operators see what ffmpeg said before dying");
  });

  test("a timeout teardown logs at warn by default", async (t) => {

    const logger = capturingLog();

    await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.ok(logger.entries.some((entry) => (entry.level === "warn") && entry.message.includes("stalled past its watchdog window")),
      "the base FfmpegProcess timeout teardown logs at warn");
  });

  // The opening of the sentence the options log when a refusal marks them.
  const refusalSentence = "The hardware video decoder could not open this stream.";

  test("a child that reports the hardware decoder's refusal and exits cleanly marks its options", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger);

    await using proc = new FfmpegProcess(options, { args: stderrThenExit(0, 10, hardwareDecoderRefusalLine) });

    await proc.exited;

    assert.equal(proc.hasError, false, "the child exited cleanly");
    assert.equal(options.hardwareDecoderRefused, true, "the refusal marks the options whether or not the process fails");
    assert.equal(logCount(logger.entries, "info", refusalSentence), 1, "and the options log the change once");
  });

  test("a failed child that reports the refusal with its decoded frames asked on the GPU logs no error and one debug line", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger);

    // Node takes everything after `--` as positional argv, so the child runs its script while the class sees the GPU-frames arg in its command line.
    await using proc = new FfmpegProcess(options,
      { args: [ ...stderrThenExit(178, 10, hardwareDecoderRefusalLine), "--", "-hwaccel_output_format", "videotoolbox_vld" ] });

    await proc.exited;

    assert.equal(proc.hasError, true, "the child failed");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "the refusal explains the failure, so nothing reaches error");
    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line.includes("hardware video decoder")),
      ["test: FFmpeg process ended because the hardware video decoder could not open the stream (exit code 178)."], "one debug line names the refusal");
  });

  test("a failed child that reads the refusal over options another process already marked still ends at debug, the sentence logged once in all", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger);

    // The first child reads the refusal with its frames in system memory and exits cleanly, so the GPU-frames child after it is built over options already marked.
    await using first = new FfmpegProcess(options, { args: stderrThenExit(0, 10, hardwareDecoderRefusalLine) });

    await first.exited;

    assert.equal(options.hardwareDecoderRefused, true, "the first child marks the options");

    await using proc = new FfmpegProcess(options,
      { args: [ ...stderrThenExit(178, 10, hardwareDecoderRefusalLine), "--", "-hwaccel_output_format", "videotoolbox_vld" ] });

    await proc.exited;

    assert.equal(proc.hasError, true, "the second child failed");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "its own reading of the refusal explains the failure, so nothing reaches error");
    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line.includes("hardware video decoder")),
      ["test: FFmpeg process ended because the hardware video decoder could not open the stream (exit code 178)."], "one debug line names the refusal");
    assert.equal(logCount(logger.entries, "info", refusalSentence), 1, "and the options log the change once in all");
  });

  test("a failed child that reports the refusal with its decoded frames in system memory keeps the canonical dump", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger);

    await using proc = new FfmpegProcess(options, { args: stderrThenExit(178, 10, hardwareDecoderRefusalLine) });

    await proc.exited;

    const errorLines = linesAt(logger.entries, "error");

    assert.ok(errorLines.includes("test: FFmpeg process ended unexpectedly. Reason: exit code 178."), "the failure logs its canonical summary at error");
    assert.ok(errorLines.includes(hardwareDecoderRefusalLine), "and dumps the stderr that carries the refusal");
    assert.equal(logCount(logger.entries, "debug", "could not open the stream"), 0, "with no debug verdict in its place");
    assert.equal(options.hardwareDecoderRefused, true, "while the refusal still marks the options");
  });

  // A GPU-frames child whose own stderr carries no refusal failed for some other reason, so it keeps the canonical dump whether or not its options were marked
  // before it started: a mark another process set cannot explain this child's failure.
  const unrefusedCases: { marked: boolean; name: string }[] = [

    { marked: false, name: "unmarked options" },
    { marked: true, name: "options marked beforehand" }
  ];

  for(const { marked, name } of unrefusedCases) {

    test("a failed child that asks for its decoded frames on the GPU and reports no refusal keeps the canonical dump over " + name, async () => {

      const logger = capturingLog();
      const options = makeOptions(logger);

      if(marked) {

        options.markHardwareDecoderRefusal();
      }

      await using proc = new FfmpegProcess(options, { args: [ ...stderrThenExit(178, 10, "diagnostic-line"), "--", "-hwaccel_output_format", "videotoolbox_vld" ] });

      await proc.exited;

      const errorLines = linesAt(logger.entries, "error");

      assert.ok(errorLines.includes("test: FFmpeg process ended unexpectedly. Reason: exit code 178."), "the failure logs its canonical summary at error");
      assert.ok(errorLines.includes("diagnostic-line"), "and dumps its stderr");
      assert.equal(logCount(logger.entries, "debug", "could not open the stream"), 0, "with no refusal verdict at debug");
      assert.equal(options.hardwareDecoderRefused, marked, "and the options keep the mark they started with");
    });
  }

  test("a line carrying only part of the refusal marks nothing", async () => {

    const logger = capturingLog();
    const options = makeOptions(logger);

    await using proc = new FfmpegProcess(options, { args: stderrThenExit(0, 10, "hwaccel initialisation") });

    await proc.exited;

    assert.equal(options.hardwareDecoderRefused, false, "a near miss leaves the options unmarked");
    assert.equal(logCount(logger.entries, "info", refusalSentence), 0, "and logs no change");
  });
});

describe("FfmpegProcess - ending callbacks", () => {

  // The line a failed child's report names its command in: the stand-in binary, then the args it was spawned with.
  function commandLine(args: readonly string[]): string {

    return "FFmpeg (test) command that errored out was: " + process.execPath + " " + args.join(" ") + ".";
  }

  test("a failed exit asks onFailed once with its reason and the stderr lines read, and handled leaves no error line", async () => {

    const logger = capturingLog();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");
    const onTimeout = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenExit(3, 10, "an invented diagnostic line"), onFailed, onTimeout });

    await proc.exited;

    assert.deepEqual({ onFailed: onFailed.mock.callCount(), onTimeout: onTimeout.mock.callCount() }, { onFailed: 1, onTimeout: 0 }, "onFailed alone is asked, once");

    const ending = expectAt(onFailed.mock.calls, 0, "the asking").arguments[0];

    assert.equal(ending.reason, proc.signal.reason, "with the reason the process ended for");
    assert.deepEqual(ending.stderrLog, ["an invented diagnostic line"], "and the stderr lines it read");
    assert.equal(ending.stderrLog, proc.stderrLog, "handed as the very array stderrLog returns, not a copy");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "the callback handled the failure, so nothing reaches error");
  });

  test("a failed exit whose onFailed answers default keeps the summary, the command line and the stderr dump", async () => {

    const logger = capturingLog();
    const args = stderrThenExit(3, 10, "an invented diagnostic line");
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "default");

    await using proc = new FfmpegProcess(makeOptions(logger), { args, onFailed });

    await proc.exited;

    assert.equal(onFailed.mock.callCount(), 1, "onFailed is asked once");
    assert.deepEqual(linesAt(logger.entries, "error"), [ "test: FFmpeg process ended unexpectedly. Reason: exit code 3.", commandLine(args),
      "an invented diagnostic line" ], "and its default leaves the base's report standing");
  });

  const timeoutCases: { name: string; verdict: FfmpegEndingVerdict; warnings: string[] }[] = [

    { name: "handled leaves no warning", verdict: "handled", warnings: [] },
    { name: "default keeps the warning", verdict: "default", warnings: ["test: FFmpeg process ended: stalled past its watchdog window."] }
  ];

  for(const { name, verdict, warnings } of timeoutCases) {

    test("a timeout asks onTimeout once with its reason and the stderr lines read, and " + name, async (t) => {

      const logger = capturingLog();
      const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");
      const onTimeout = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => verdict);
      const reason = new HbpuAbortError("timeout");

      await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), onFailed, onTimeout, signal: t.signal });

      await proc.ready;
      proc.abort(reason);
      await proc.exited;

      assert.deepEqual({ onFailed: onFailed.mock.callCount(), onTimeout: onTimeout.mock.callCount() }, { onFailed: 0, onTimeout: 1 }, "onTimeout alone is asked, once");

      const ending = expectAt(onTimeout.mock.calls, 0, "the asking").arguments[0];

      assert.equal(ending.reason, reason, "with the reason the process ended for");
      assert.deepEqual(ending.stderrLog, ["ready"], "and the stderr lines it read");
      assert.deepEqual(linesAt(logger.entries, "warn"), warnings, "the verdict decides whether the base warns");
    });
  }

  // Endings that select no callback, each with the plain debug line it logs. A platform TimeoutError reads as a timeout to `isTimedOut`, but it is not the process's
  // own timeout reason, so it asks no callback.
  const unaskedCases: { args: string[]; end: (proc: FfmpegProcess) => void; line: string; name: string }[] = [

    { args: stderrThenExit(0, 10), end: (): void => { /* The child exits with code 0 on its own. */ }, line: "test: FFmpeg process ended (closed).",
      name: "a clean exit" },
    { args: stderrThenIdle(), end: (proc): void => proc.abort(), line: "test: FFmpeg process ended (shutdown).", name: "a shutdown" },
    { args: stderrThenIdle(), end: (proc): void => proc.abort(new DOMException("An invented deadline elapsed.", "TimeoutError")),
      line: "test: FFmpeg process ended (TimeoutError).", name: "a platform TimeoutError" }
  ];

  for(const { args, end, line, name } of unaskedCases) {

    test(name + " asks neither callback and logs its plain debug line", async (t) => {

      const logger = capturingLog();
      const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");
      const onTimeout = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

      await using proc = new FfmpegProcess(makeOptions(logger), { args, onFailed, onTimeout, signal: t.signal });

      await proc.ready;
      end(proc);
      await proc.exited;

      assert.deepEqual({ onFailed: onFailed.mock.callCount(), onTimeout: onTimeout.mock.callCount() }, { onFailed: 0, onTimeout: 0 }, "neither callback is asked");
      assert.deepEqual(linesAt(logger.entries, "debug").filter((entry) => entry.startsWith("test: FFmpeg process ended")), [line], "and the ending logs its plain line");
    });
  }

  test("a refused GPU decode with onFailed handed in logs its one debug line and asks nothing", async () => {

    const logger = capturingLog();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    await using proc = new FfmpegProcess(makeOptions(logger),
      { args: [ ...stderrThenExit(178, 10, hardwareDecoderRefusalLine), "--", "-hwaccel_output_format", "videotoolbox_vld" ], onFailed });

    await proc.exited;

    assert.equal(proc.hasError, true, "the child failed");
    assert.equal(onFailed.mock.callCount(), 0, "the refusal ends the process ahead of every callback");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "so nothing reaches error");
    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line.includes("hardware video decoder")),
      ["test: FFmpeg process ended because the hardware video decoder could not open the stream (exit code 178)."], "and one debug line names the refusal");
  });

  test("a throwing callback logs its throw at error and then the default report, and nothing reaches the uncaught-exception channel", async () => {

    await captureUncaughtExceptions(async (captured) => {

      const logger = capturingLog();
      const args = stderrThenExit(3, 10, "an invented diagnostic line");
      const onFailed = (): FfmpegEndingVerdict => {

        throw new Error("An invented callback failure.");
      };

      await using proc = new FfmpegProcess(makeOptions(logger), { args, onFailed });

      await proc.exited;

      // A throw that escaped the abort's dispatch would reach the channel on a later turn, so the row crosses one before it looks.
      await settle();

      assert.deepEqual(linesAt(logger.entries, "error"), [ "test: FFmpeg process ended, and its ending callback threw: An invented callback failure.",
        "test: FFmpeg process ended unexpectedly. Reason: exit code 3.", commandLine(args), "an invented diagnostic line" ], "the throw is logged, then the report runs");
      assert.deepEqual(captured, [], "and the throw stays inside the process");
    });
  });

  test("a consumer's abort listener added after construction finds onFailed asked and, on default, the report already logged", async (t) => {

    const logger = capturingLog();
    const args = stderrThenIdle("an invented diagnostic line");
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "default");
    const seen: { asked: number; errors: string[] }[] = [];

    await using proc = new FfmpegProcess(makeOptions(logger), { args, onFailed, signal: t.signal });

    proc.signal.addEventListener("abort", () => seen.push({ asked: onFailed.mock.callCount(), errors: linesAt(logger.entries, "error") }), { once: true });

    await proc.ready;
    proc.abort(new HbpuAbortError("failed", { cause: new Error("an invented failure") }));

    assert.deepEqual(seen, [{ asked: 1, errors: [ "test: FFmpeg process ended unexpectedly. Reason: an invented failure.", commandLine(args),
      "an invented diagnostic line" ] }], "the asking and the report run inside the abort, ahead of the consumer's listener");

    await proc.exited;
  });

  test("a parent already aborted as failed has onFailed asked once, with no stderr lines, before the constructor returns, and handled leaves no error line",
    async () => {

      const logger = capturingLog();
      const parent = new AbortController();
      const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

      parent.abort(new HbpuAbortError("failed", { cause: new Error("an invented parent failure") }));

      await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), onFailed, signal: parent.signal });

      assert.equal(onFailed.mock.callCount(), 1, "onFailed is asked inside the constructor");

      const ending = expectAt(onFailed.mock.calls, 0, "the asking").arguments[0];

      assert.equal(ending.reason, parent.signal.reason, "with the parent's reason");
      assert.deepEqual(ending.stderrLog, [], "and no stderr lines, since none can have been read");
      assert.deepEqual(linesAt(logger.entries, "error"), [], "the callback handled the failure, so nothing reaches error");

      await proc.exited;

      assert.equal(onFailed.mock.callCount(), 1, "and the exit that follows asks nothing more");
      assert.deepEqual(linesAt(logger.entries, "error"), [], "or logs anything at error");
    });

  test("a spawn failure keeps its start line when onFailed handles the failure", async () => {

    const logger = capturingLog();
    const ffmpegExec = "/an/invented/missing/binary/ffmpeg-" + Date.now().toString();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    await using proc = new FfmpegProcess(makeOptions(logger, { ffmpegExec }), { args: [], onFailed });

    await assert.rejects(proc.exited, { constructor: HbpuAbortError, name: "failed" });

    assert.equal(onFailed.mock.callCount(), 1, "onFailed is asked about the spawn failure");
    assert.deepEqual(linesAt(logger.entries, "error"), ["FFmpeg failed to start: unable to find \"" + ffmpegExec + "\"."],
      "and the start line stands outside the callback, the report it handled gone");
  });

  test("a spawn failure's default report logs its start line ahead of its summary", async () => {

    const logger = capturingLog();
    const ffmpegExec = "/an/invented/missing/binary/ffmpeg-" + Date.now().toString();

    await using proc = new FfmpegProcess(makeOptions(logger, { ffmpegExec }), { args: [] });

    await assert.rejects(proc.exited, { constructor: HbpuAbortError, name: "failed" });

    assert.deepEqual(linesAt(logger.entries, "error").slice(0, 2), [ "FFmpeg failed to start: unable to find \"" + ffmpegExec + "\".",
      "test: FFmpeg process ended unexpectedly. Reason: spawn " + ffmpegExec + " ENOENT." ], "the start line comes first, then the report's summary");
  });
});

describe("FfmpegProcess - stderr trailing-buffer flush on exit", () => {

  test("partial stderr line with no terminating EOL is flushed to stderrLog on exit", async () => {

    // Write a complete line followed by a fragment that lacks a trailing EOL, then exit. The line-splitting loop in `#onStderrData` leaves the unterminated tail in the
    // internal buffer; the `#onExit` handler flushes it so the post-mortem record callers read through `stderrLog` is complete. Without that flush, the last thing
    // FFmpeg said before dying would silently vanish, which is exactly the diagnostic operators need most.
    const script = [ "-e", "process.stderr.write(\"complete\\nfragment-no-eol\"); setTimeout(() => process.exit(0), 10);" ];

    await using proc = new FfmpegProcess(makeOptions(), { args: script });

    await proc.exited;

    assert.ok(proc.stderrLog.includes("complete"), "complete lines must be present in stderrLog");
    assert.ok(proc.stderrLog.includes("fragment-no-eol"), "trailing unterminated fragment must be flushed to stderrLog on exit");
  });
});

describe("FfmpegProcess - stdin error handling", () => {

  // We exercise the `#onStdinError` branches by emitting synthetic `"error"` events directly on `proc.stdin`. The handler's contract is a pure decision: EPIPE swallow
  // vs. error-level log. That decision is what we test - not Node's underlying stream emission rules, which vary across kernel paths, write sizes, and stdio detach
  // timing. Emitting directly isolates the handler from those variables and keeps the test deterministic.
  test("EPIPE on stdin is swallowed without logging", async (t) => {

    const logger = capturingLog();

    await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    // FFmpeg's stdin closing after the child exits is the canonical EPIPE source in production. The handler treats EPIPE as expected and never logs.
    proc.stdin.emit("error", errnoError("write EPIPE", "EPIPE"));

    proc.abort();
    await proc.exited;

    const errorEntries = logger.entries.filter((entry) => (entry.level === "error") && entry.message.startsWith("FFmpeg error:"));

    assert.equal(errorEntries.length, 0, "EPIPE on stdin must be swallowed without emitting an error-level log line");
  });

  test("non-EPIPE stdin error is logged at error level", async (t) => {

    const logger = capturingLog();

    await using proc = new FfmpegProcess(makeOptions(logger), { args: stderrThenIdle(), signal: t.signal });

    await proc.ready;

    // Anything that is not EPIPE is unexpected and gets logged. We use a clearly non-EPIPE message so the EPIPE-substring check at the handler's branch point cannot
    // false-match - it would be a real regression if a future change to the EPIPE substring made unrelated errors look like EPIPE and get swallowed.
    proc.stdin.emit("error", new Error("synthetic stdin failure"));

    proc.abort();
    await proc.exited;

    const errorEntries = logger.entries.filter((entry) => (entry.level === "error") && entry.message.startsWith("FFmpeg error:"));

    assert.ok(errorEntries.some((entry) => entry.params.some((param) => (typeof param === "string") && param.includes("synthetic stdin failure"))),
      "a non-EPIPE stdin error must surface at error level so operators see the unexpected failure");
  });
});

describe("FfmpegProcess - further output pipes", () => {

  // A subclass that reads the output pipes it asked its base for, standing in for a process whose command line writes more than one output.
  class PipedProcess extends FfmpegProcess {

    public get outputPipes(): readonly Readable[] {

      return this._outputPipes;
    }
  }

  // Inline Node script - writes each text to its own output pipe, the first to standard output and each after it to descriptor 3 onward, then exits with code 0. The
  // writes are synchronous, so every byte is in its pipe before the exit.
  function writeToOutputs(texts: readonly string[]): string[] {

    const writes = texts.map((written, index) => "writeSync(" + ((index === 0) ? 1 : (index + 2)).toString() + ", " + JSON.stringify(written) + ");").join(" ");

    return [ "-e", "process.stderr.write(\"ready\\n\"); import(\"node:fs\").then(({ writeSync }) => { " + writes + " process.exit(0); });" ];
  }

  test("a subclass that asks for further output pipes reads each one's bytes through its output pipes, standard output first", async () => {

    const texts = [ "standard output", "the first further output", "the second further output" ];

    await using proc = new PipedProcess(makeOptions(), { args: writeToOutputs(texts) }, 2);

    assert.equal(proc.outputPipes[0], proc.stdout, "standard output opens the output pipes");
    assert.deepEqual(await Promise.all(proc.outputPipes.map(async (pipe) => text(pipe))), texts);
    assert.equal((await proc.exited).exitCode, 0, "the stand-in wrote to every pipe it was handed");
  });

  test("a process that asks for no further pipe holds standard output alone", async () => {

    await using proc = new PipedProcess(makeOptions(), { args: stderrThenExit(0, 10) });

    assert.deepEqual(proc.outputPipes, [proc.stdout]);
    assert.equal((await proc.exited).exitCode, 0);
  });
});
