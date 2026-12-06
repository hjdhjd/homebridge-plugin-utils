/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/exec.test.ts: Unit tests for FfmpegExec - canned stdin, stdout collection, bundled result, abort cancellation, and an ending callback - and the parity rows
 * that run each ending a one-shot consumer meets, the ending callbacks and the hardware decoder's refusal among them, on the real run and on TestExecProcess alike.
 */
import type { ExecProcess, ExecResult, FfmpegExecInit } from "./exec.ts";
import type { FfmpegEnding, FfmpegEndingVerdict, FfmpegProcessExitInfo } from "./process.ts";
import { FfmpegExec, execProcessFactory } from "./exec.ts";
import { HbpuAbortError, onAbort } from "../util.ts";
import { TestExecProcessFactory, capturingLog, expectAt, hardwareDecoderRefusalLine, linesAt, silentLog } from "../testing/index.ts";
import { assertEachSubject, endingSpies, lifetimeState, settlement } from "./process-parity.helpers.ts";
import { describe, mock, test } from "node:test";
import { FfmpegOptions } from "./options.ts";
import type { HomebridgePluginLogging } from "../util.ts";
import type { Readable } from "node:stream";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { makeCodecs } from "./codecs.helpers.ts";

// Construct a real `FfmpegOptions`. `ffmpegExec` defaults to the running Node binary so every test spawns Node with an inline `-e` script; the script determines
// per-test behavior, and a row whose spawn must fail names a binary that does not exist. Hardware flags stay false because FfmpegExec doesn't read them and
// software-only configs exercise the spawn plumbing this suite covers.
function makeOptions(logger: HomebridgePluginLogging = silentLog(), ffmpegExec = process.execPath): FfmpegOptions {

  return new FfmpegOptions({

    codecSupport: makeCodecs({ ffmpegExec, ffmpegVersion: "test" }),
    debug: false,
    hardwareDecoding: false,
    hardwareTranscoding: false,
    log: logger,
    name: (): string => "test"
  });
}

// Inline Node script that reads stdin and echoes it to stdout - lets us verify the canned-stdin path actually fed the child's stdin. Exits cleanly once stdin ends.
const ECHO_STDIN_SCRIPT = "process.stdin.on(\"data\", (c) => process.stdout.write(c)); process.stdin.on(\"end\", () => process.exit(0));";

// Inline Node script that emits a fixed marker to stdout and exits with the given code. Covers the "no stdin, collect stdout, get exit code" shape.
function emitThenExit(marker: string, exitCode = 0): string[] {

  return [ "-e", "process.stdout.write(" + JSON.stringify(marker) + "); setTimeout(() => process.exit(" + exitCode.toString() + "), 10);" ];
}

describe("FfmpegExec - canned stdin pattern", () => {

  test("stdin buffer is fed to the child and echoed stdout is collected via result()", async () => {

    const input = Buffer.from("hello world");

    await using exec = new FfmpegExec(makeOptions(), { args: [ "-e", ECHO_STDIN_SCRIPT ], stdin: input });

    const result: ExecResult = await exec.result();

    assert.deepEqual(result.stdout, input, "stdout should echo the canned stdin buffer byte-for-byte");
    assert.equal(result.exitCode, 0);
    assert.equal(result.exitSignal, null);
  });

  test("empty stdin buffer is accepted and the child sees immediate EOF", async () => {

    // Empty input buffer should still drive the canned-stdin path: the child writes nothing, stdin closes on the next microtask, child exits cleanly.
    await using exec = new FfmpegExec(makeOptions(), { args: [ "-e", ECHO_STDIN_SCRIPT ], stdin: Buffer.alloc(0) });

    const result = await exec.result();

    assert.equal(result.stdout.length, 0, "empty stdin should produce empty stdout via the echo path");
    assert.equal(result.exitCode, 0);
  });
});

describe("FfmpegExec - streaming stdin pattern", () => {

  test("omitting stdin lets the caller drive the writable directly", async () => {

    // No canned stdin. The caller writes chunks progressively, ends the stream, and then reads the result.
    await using exec = new FfmpegExec(makeOptions(), { args: [ "-e", ECHO_STDIN_SCRIPT ] });

    exec.stdin.write(Buffer.from("alpha-"));
    exec.stdin.write(Buffer.from("beta"));
    exec.stdin.end();

    const result = await exec.result();

    assert.deepEqual(result.stdout, Buffer.from("alpha-beta"), "streamed stdin should flow through to stdout in write order");
    assert.equal(result.exitCode, 0);
  });
});

describe("FfmpegExec - stdout collection", () => {

  test("stdoutBuffer resolves with the complete output when the child emits without consuming stdin", async () => {

    await using exec = new FfmpegExec(makeOptions(), { args: emitThenExit("OUTPUT_MARKER") });

    const collected = await exec.stdoutBuffer;

    assert.equal(collected.toString(), "OUTPUT_MARKER", "stdoutBuffer should collect every byte the child emits");

    const result = await exec.result();

    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.stdout, collected, "result().stdout should match the standalone stdoutBuffer read");
  });

  test("non-zero exit code is surfaced through result() without rejecting", async () => {

    await using exec = new FfmpegExec(makeOptions(), { args: emitThenExit("QUIET", 3) });

    const result = await exec.result();

    assert.equal(result.exitCode, 3);
    assert.equal(result.exitSignal, null);
    assert.equal(result.stdout.toString(), "QUIET");

    // The base class still marks the signal as aborted with "failed" on non-zero exit - result() does not hide that.
    assert.equal(exec.hasError, true);
  });
});

describe("FfmpegExec - abort cancellation", () => {

  test("aborting mid-execution terminates the child and the lifetime channels reflect the cause", async (t) => {

    // Stderr ready line, then idle indefinitely. Only abort drives termination. The script deliberately writes nothing to stdout: this test asserts the lifetime
    // channels (stdoutBuffer settles, signal.reason carries the cause, exited reports the kill), not byte content. Mixing a partial stdout write into the script
    // would tempt a content assertion that stdoutBuffer's contract does not guarantee - `stdoutBuffer` is the data channel, not a disposition sentinel.
    const script = [ "-e", "process.stderr.write(\"ready\\n\"); setInterval(() => {}, 100000);" ];

    await using exec = new FfmpegExec(makeOptions(), { args: script, signal: t.signal });

    // Wait for ready so the abort lands mid-execution rather than pre-spawn; without this, the abort could race the spawn and surface as `"failed"` instead.
    await exec.ready;

    exec.abort(new HbpuAbortError("shutdown"));

    const stdout = await exec.stdoutBuffer;
    const exit = await exec.exited;

    // The guarantees the abort path must hold, none of which concern the byte content of `stdout` - that is incidental to disposition and would be racy to
    // assert against.

    // 1. `stdoutBuffer` always settles to a Buffer, never rejects, never hangs. Callers may `await` it without a try/catch on every code path.
    assert.ok(Buffer.isBuffer(stdout), "stdoutBuffer must settle to a Buffer instance regardless of how the run ended");

    // 2. The lifetime signal carries the caller's abort reason verbatim. This is the SSOT for "why did this end" - any caller that needs to distinguish disposition
    //    consults `signal.reason`, not the byte content of stdout.
    assert.throws(() => exec.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "shutdown" });

    // 3. The OS-level exit info is populated. Kill-driven exit surfaces either a signal or a non-zero code; this is the second SSOT for disposition, complementing
    //    `signal.reason` with the syscall-level facts.
    assert.ok((exit.exitSignal !== null) || (exit.exitCode !== 0), "kill-driven exit should expose either a signal or a non-zero exit code");
  });
});

describe("FfmpegExec - ending callbacks", () => {

  test("a failed run whose onFailed logs one debug line and handles the failure logs no error, and result() resolves with the exit code", async () => {

    const logger = capturingLog();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => {

      logger.debug("An invented one-shot pipeline ended without completing.");

      return "handled";
    });

    await using exec = new FfmpegExec(makeOptions(logger), { args: emitThenExit("QUIET", 3), onFailed });

    const result = await exec.result();

    assert.equal(result.exitCode, 3, "result() resolves with the exit code");
    assert.equal(onFailed.mock.callCount(), 1, "onFailed is asked once");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "its handled leaves nothing at error");
    assert.equal(linesAt(logger.entries, "debug").filter((line) => line === "An invented one-shot pipeline ended without completing.").length, 1,
      "and its own debug line is the failure's one report");
  });
});

describe("FfmpegExec - result bundle shape", () => {

  test("stderrLog on the result is a snapshot of the accumulated lines at exit", async () => {

    // Write one line to stderr and exit cleanly. The base class's stderr buffering produces a single accumulated line.
    const script = [ "-e", "process.stderr.write(\"diagnostic\\n\"); setTimeout(() => process.exit(0), 10);" ];

    await using exec = new FfmpegExec(makeOptions(), { args: script });

    const result = await exec.result();

    assert.ok(result.stderrLog.includes("diagnostic"), "result.stderrLog should carry the accumulated stderr lines at exit");
  });
});

describe("FfmpegExec - stdoutBuffer abnormal-termination contract", () => {

  test("stdoutBuffer resolves with an empty buffer when the underlying stdout is destroyed with an error", async (t) => {

    // The guarantee `#collectStdout` must hold: the try/catch around `node:stream/consumers buffer()` resolves to `Buffer.alloc(0)` when the stream errors or
    // is destroyed mid-read. Callers reading `stdoutBuffer` always see a Buffer - never a rejection - and an empty payload signals "this run produced nothing
    // salvageable; route decisions through exitCode and exitSignal instead of through partial bytes."
    //
    // To exercise the catch branch specifically (distinct from the abort-kill path already covered), we destroy the underlying stdout Readable with an error after
    // a known prefix has been written. `stream.destroy(error)` is Node's canonical way to surface a stream error; the consumer rejects with the destroy error and
    // the collector's catch branch yields the empty buffer.
    //
    // Accessing `_stdout` from outside the subclass is unorthodox but intentional: the test exercises the internal collector's error-handling branch, which only
    // fires when the readable surfaces an error. The structural cast reaches past the public `declare readonly stdout: never` narrowing that `FfmpegExec` applies
    // to its own public surface.
    const script = [ "-e", "process.stderr.write(\"ready\\n\"); process.stdout.write(\"prefix-bytes\"); setInterval(() => {}, 10000);" ];

    await using exec = new FfmpegExec(makeOptions(), { args: script, signal: t.signal });

    await exec.ready;

    // Give the child's stdout write a turn to reach the exec's buffered readable before we destroy it.
    await delay(30);

    const readable = (exec as unknown as { _stdout: Readable })._stdout;

    readable.destroy(new Error("synthetic stdout error"));

    // stdoutBuffer must resolve - never reject - with an empty buffer because the stream errored before completing. The contract is all-or-nothing: callers consult
    // exitCode and exitSignal to distinguish "no output" from "the run was aborted." An empty result on an aborted run signals "nothing salvageable" rather than
    // "the child wrote nothing."
    const collected = await exec.stdoutBuffer;

    assert.equal(collected.length, 0,
      "stdoutBuffer must resolve with an empty buffer when the underlying stdout is destroyed with an error; " +
      "the catch branch in #collectStdout returns Buffer.alloc(0) on stream error");
  });
});

/* The point a parity row starts from, each a child the real run spawns: `silent` a child that runs and writes nothing until it is killed, `spawnFails` a run whose
 * binary does not exist, `stderrThenExitsNonzero` a child that writes stderr lines and then exits with status 3, and `stdoutThenExits` one that writes to stdout and
 * then exits with status 0. The refusal stages write the hardware decoder's refusal and exit a moment later, so the line is read before the exit:
 * `refusalOnGpuThenExitsNonzero` asks for its decoded frames on the GPU and exits nonzero, `refusalThenExitsNonzero` takes its frames in system memory and exits
 * nonzero, and `refusalThenExitsZero` exits cleanly.
 */
type ExecStage = "refusalOnGpuThenExitsNonzero" | "refusalThenExitsNonzero" | "refusalThenExitsZero" | "silent" | "spawnFails" | "stderrThenExitsNonzero" |
  "stdoutThenExits";

// The ending callbacks a parity row hands a subject in its init.
type EndingCallbacks = Pick<FfmpegExecInit, "onFailed" | "onTimeout">;

// Bring a subject to a stage, its lifetime composed with `signal`, its init carrying `callbacks`, and built over `options` when a row hands its own.
type StartExec = (stage: ExecStage, signal: AbortSignal, callbacks: EndingCallbacks, options?: FfmpegOptions) => Promise<ExecProcess>;

// What the stdoutThenExits child writes to stdout.
const STDOUT_BYTES = "invented-one-shot-output";

// What the stderrThenExitsNonzero child writes to stderr, a line at a time, before it exits.
const STDERR_LINES = [ "An invented stderr line ahead of a failed exit.", "A second invented stderr line." ];

// A binary path nothing lives at, for the spawn that fails.
const MISSING_FFMPEG = "/nonexistent-hbpu-exec-parity/ffmpeg";

// The exit a child killed by its run's abort reports.
const KILLED: FfmpegProcessExitInfo = { exitCode: null, exitSignal: "SIGKILL" };

// A child that writes the hardware decoder's refusal and exits with `exitCode` a moment later, the delay letting the run read the line before the exit ends it.
function refusalThenExit(exitCode: number): string[] {

  return [ "-e", "process.stderr.write(" + JSON.stringify(hardwareDecoderRefusalLine + "\n") + "); setTimeout(() => process.exit(" + exitCode.toString() + "), 10);" ];
}

// The stand-in script that brings the real run to a stage. The spawn that fails runs nothing, so it takes no script.
function execStageScript(stage: ExecStage): string[] {

  switch(stage) {

    case "refusalOnGpuThenExitsNonzero":

      // Node takes everything after `--` as positional argv, so the child runs its script while each subject sees the GPU-frames argument in its args.
      return [ ...refusalThenExit(3), "--", "-hwaccel_output_format", "videotoolbox_vld" ];

    case "refusalThenExitsNonzero":

      return refusalThenExit(3);

    case "refusalThenExitsZero":

      return refusalThenExit(0);

    case "silent":

      return [ "-e", "setInterval(() => {}, 100000);" ];

    case "spawnFails":

      return [];

    case "stderrThenExitsNonzero":

      return [ "-e", "process.stderr.write(" + JSON.stringify(STDERR_LINES.join("\n") + "\n") + ", () => process.exit(3));" ];

    case "stdoutThenExits":

      return [ "-e", "process.stdout.write(" + JSON.stringify(STDOUT_BYTES) + ", () => process.exit(0));" ];
  }
}

// The real subject: a run the production factory built, running the stage's script or pointed at a binary that does not exist, over the options the row handed or
// its own.
async function startRealExec(stage: ExecStage, signal: AbortSignal, callbacks: EndingCallbacks,
  options = makeOptions(silentLog(), (stage === "spawnFails") ? MISSING_FFMPEG : process.execPath)): Promise<ExecProcess> {

  const proc = execProcessFactory.create(options, { ...callbacks, args: execStageScript(stage), signal });

  assert.ok(proc instanceof FfmpegExec, "the production factory must build an FfmpegExec");

  return proc;
}

/* The double subject: a run TestExecProcessFactory built over the row's signal, callbacks and options, or its own options, driven to the stage the real child
 * reaches on its own. A real child's own events arrive on a later turn than the row's start, so a stage's output, stderr lines, exit or spawn failure are pulled a
 * turn after the start. A real child the row's abort kills exits a turn later, reporting the kill, so the exit lever is pulled then with the exit a killed child
 * reports, unless the stage has already ended the child.
 */
async function startDoubleExec(stage: ExecStage, signal: AbortSignal, callbacks: EndingCallbacks, options = makeOptions()): Promise<ExecProcess> {

  const factory = new TestExecProcessFactory();

  factory.create(options, { ...callbacks, args: execStageScript(stage), signal });

  const proc = expectAt(factory.createCalls, 0, "the run the factory built").process;
  let ended = false;

  // The child ends on its own a turn after the start, as a real child does.
  const endsOnItsOwn = (lever: () => void): void => {

    ended = true;
    setImmediate(lever);
  };

  onAbort(signal, () => setImmediate(() => {

    if(!ended) {

      ended = true;
      proc.exit(KILLED);
    }
  }));

  switch(stage) {

    case "refusalOnGpuThenExitsNonzero":
    case "refusalThenExitsNonzero":
    case "refusalThenExitsZero":

      // The real child's refusal line is in its log, and has marked its options, by the time its exit ends it.
      endsOnItsOwn(() => {

        proc.stderrLog = [hardwareDecoderRefusalLine];
        proc.exit({ exitCode: (stage === "refusalThenExitsZero") ? 0 : 3, exitSignal: null });
      });

      break;

    case "silent":

      break;

    case "spawnFails":

      endsOnItsOwn(() => proc.failSpawn(Object.assign(new Error("spawn " + MISSING_FFMPEG + " ENOENT"), { code: "ENOENT" })));

      break;

    case "stderrThenExitsNonzero":

      // Every line the real child wrote is in its log by the time its exit ends it.
      endsOnItsOwn(() => {

        proc.stderrLog = STDERR_LINES;
        proc.exit({ exitCode: 3, exitSignal: null });
      });

      break;

    case "stdoutThenExits":

      endsOnItsOwn(() => {

        proc.writeStdout(Buffer.from(STDOUT_BYTES));
        proc.exit({ exitCode: 0, exitSignal: null });
      });

      break;
  }

  return proc;
}

/* Run a parity row's body over a subject brought to `stage`, and reap the subject once the body is done, whatever it did: the row's signal ends a child still
 * running and its result is awaited, so no real child outlives its row. A row hands the ending callbacks its subject's init carries, and a row that reads what a
 * subject marks hands the options it is built over, a fresh object for each subject.
 */
async function withRun<T>(start: StartExec, stage: ExecStage, body: (proc: ExecProcess, controller: AbortController) => Promise<T>,
  { callbacks = {}, options }: { callbacks?: EndingCallbacks; options?: FfmpegOptions } = {}): Promise<T> {

  const controller = new AbortController();
  const proc = await start(stage, controller.signal, callbacks, options);

  try {

    return await body(proc, controller);
  } finally {

    controller.abort(new HbpuAbortError("shutdown"));

    // A spawn that failed rejects result(), and reaping only waits for it to settle.
    await proc.result().catch(() => undefined);
  }
}

// Run one exec scenario against the double and against the real run through the shared parity runner, over this suite's starters.
async function assertEachExec<T>(expected: T, scenario: (start: StartExec) => Promise<T>): Promise<void> {

  await assertEachSubject({ double: startDoubleExec, real: startRealExec }, expected, scenario);
}

describe("ExecProcess - the real run and TestExecProcess agree on how a run ends", () => {

  test("a clean exit resolves result() with the stdout the child wrote and ends the lifetime closed", async () => {

    await assertEachExec({ exitCode: 0, exitSignal: null, lifetime: "closed", stdout: STDOUT_BYTES }, async (start) => withRun(start, "stdoutThenExits",
      async (proc) => {

        const { exitCode, exitSignal, stdout } = await proc.result();

        return { exitCode, exitSignal, lifetime: lifetimeState(proc.signal), stdout: stdout.toString() };
      }));
  });

  test("a nonzero exit resolves result() with its code, ends the lifetime failed and asks onFailed once with the stderr lines", async () => {

    await assertEachExec({ exitCode: 3, lifetime: "failed", onFailed: [STDERR_LINES], onTimeout: 0 }, async (start) => {

      const spies = endingSpies();

      return withRun(start, "stderrThenExitsNonzero", async (proc) => {

        const { exitCode } = await proc.result();

        return { exitCode, lifetime: lifetimeState(proc.signal), onFailed: spies.onFailed.mock.calls.map((call) => [...call.arguments[0].stderrLog]),
          onTimeout: spies.onTimeout.mock.callCount() };
      }, { callbacks: spies });
    });
  });

  test("a spawn that fails rejects result() as failed and asks onFailed once", async () => {

    await assertEachExec({ onFailed: 1, onTimeout: 0, result: "rejected failed" }, async (start) => {

      const spies = endingSpies();

      return withRun(start, "spawnFails", async (proc) => {

        const result = await settlement(proc.result());

        return { onFailed: spies.onFailed.mock.callCount(), onTimeout: spies.onTimeout.mock.callCount(), result };
      }, { callbacks: spies });
    });
  });

  test("a silent child under the parent's timeout abort asks onTimeout once and resolves result() with the killed exit's code and signal", async () => {

    await assertEachExec({ exit: KILLED, lifetime: "timeout", onFailed: 0, onTimeout: 1 }, async (start) => {

      const spies = endingSpies();

      return withRun(start, "silent", async (proc, controller) => {

        controller.abort(new HbpuAbortError("timeout"));

        // The reading leaves out the result's stderrLog and stdout, because what a killed child has written by the time of the kill is no part of the contract a
        // row can hold.
        const { exitCode, exitSignal } = await proc.result();

        return { exit: { exitCode, exitSignal }, lifetime: lifetimeState(proc.signal), onFailed: spies.onFailed.mock.callCount(),
          onTimeout: spies.onTimeout.mock.callCount() };
      }, { callbacks: spies });
    });
  });
});

describe("ExecProcess - the real run and TestExecProcess agree on the hardware decoder's refusal", () => {

  // Each subject is built over a fresh options object of its own, so each reading of the mark is that subject's own, and every reading is taken once result()
  // resolves, by which time each subject has marked its options and asked.

  // A refusal row's reading: how often each callback was asked, the lifetime and whether the subject's own options were marked.
  async function refusalReading(start: StartExec, stage: ExecStage): Promise<{ lifetime: string; marked: boolean; onFailed: number; onTimeout: number }> {

    const spies = endingSpies();
    const options = makeOptions();

    return withRun(start, stage, async (proc) => {

      await proc.result();

      return { lifetime: lifetimeState(proc.signal), marked: options.hardwareDecoderRefused, onFailed: spies.onFailed.mock.callCount(),
        onTimeout: spies.onTimeout.mock.callCount() };
    }, { callbacks: spies, options });
  }

  test("a failed child that reports the refusal with its frames asked on the GPU asks no callback and leaves its options marked", async () => {

    await assertEachExec({ lifetime: "failed", marked: true, onFailed: 0, onTimeout: 0 }, async (start) => refusalReading(start, "refusalOnGpuThenExitsNonzero"));
  });

  test("a failed child that reports the refusal with its frames in system memory asks onFailed once and leaves its options marked", async () => {

    await assertEachExec({ lifetime: "failed", marked: true, onFailed: 1, onTimeout: 0 }, async (start) => refusalReading(start, "refusalThenExitsNonzero"));
  });

  test("a child that reports the refusal and exits cleanly asks nothing and leaves its options marked", async () => {

    await assertEachExec({ lifetime: "closed", marked: true, onFailed: 0, onTimeout: 0 }, async (start) => refusalReading(start, "refusalThenExitsZero"));
  });
});
