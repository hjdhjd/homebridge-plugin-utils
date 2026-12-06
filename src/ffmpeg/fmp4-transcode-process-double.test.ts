/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-process-double.test.ts: Unit tests for the TranscodeProcess dependency-inversion boundary - the compile-time conformance of the production
 * class and factory, plus the shipped FFmpeg-free TestTranscodeProcess / TestTranscodeProcessFactory doubles (the drivers with the dispose count, their refusals, the
 * plan they read from the real planner, and the factory's create-call recording).
 */
import type { FfmpegTranscodeInit, FfmpegTranscodeProcess, TranscodeProcess, TranscodeProcessFactory } from "./fmp4-transcode.ts";
import { HDLR_TYPE_SOUN, HDLR_TYPE_VIDE, describeInitSegment } from "./fmp4.ts";
import { TestTranscodeProcess, TestTranscodeProcessFactory, expectAt, silentLog } from "../testing/index.ts";
import { describe, test } from "node:test";
import { FfmpegOptions } from "./options.ts";
import { HbpuAbortError } from "../util.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";
import type { TranscodeTarget } from "./fmp4-transcode-plan.ts";
import assert from "node:assert/strict";
import { makeCodecs } from "./codecs.helpers.ts";
import { makeInitSegment } from "./fmp4-builders.ts";
import { planTranscode } from "./fmp4-transcode-plan.ts";
import { transcodeProcessFactory } from "./fmp4-transcode.ts";

// An H.264 source at 320 by 180 with AAC beside it, whose plan encodes every target.
const SOURCE = makeInitSegment([

  { handler: HDLR_TYPE_VIDE, id: 1, sampleEntry: { format: "avc1", height: 180, width: 320 }, timescale: 90000 },
  { handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }
]);

// The targets, the first with Opus.
const TARGETS: readonly TranscodeTarget[] = [

  { audio: { bitrate: 32 }, video: { bitrate: 500, fps: 30, height: 180, idrInterval: 1, peakBitrate: 750, width: 320 } },
  { audio: null, video: { bitrate: 300, fps: 15, height: 144, idrInterval: 1, peakBitrate: 450, width: 256 } }
];

// Options over a host with libx265 and libopus and no hardware, which the double reads its plan's support from.
const OPTIONS = new FfmpegOptions({ codecSupport: makeCodecs({ encoders: { hevc: ["libx265"], opus: ["libopus"] }, ffmpegVersion: "8.0", hostSystem: "generic" }),
  hardwareDecoding: false, hardwareTranscoding: false, log: silentLog(), name: (): string => "test-camera" });

// The init a consumer would pass, with the signal it ends the process through.
function transcodeInit(signal?: AbortSignal, init: Partial<FfmpegTranscodeInit> = {}): FfmpegTranscodeInit {

  return { initSegment: SOURCE, inputFps: 30, signal, targets: TARGETS, ...init };
}

// An output's items as kind and bytes, as a row compares them.
async function itemsOf(stream: AsyncGenerator<Mp4Segment>): Promise<string[]> {

  return Array.fromAsync(stream, ({ bytes, kind }) => kind + " " + bytes.toString());
}

describe("TranscodeProcess boundary - compile-time conformance", () => {

  test("the production FfmpegTranscodeProcess and transcodeProcessFactory conform to the boundary types (no cast)", () => {

    // The proof is type-level: the compiler holds the production factory to the creational interface and the production class to the product interface. No real
    // process is constructed here, because its constructor spawns a child; fmp4-transcode.test.ts runs the real class against this double.
    const factoryConforms = transcodeProcessFactory satisfies TranscodeProcessFactory;

    // A type-only assertion that an FfmpegTranscodeProcess value is assignable to TranscodeProcess, which makes `tsc` reject the file if the class stops satisfying it.
    const classConforms: TranscodeProcess = null as unknown as FfmpegTranscodeProcess;

    assert.ok(factoryConforms);
    assert.equal(classConforms, null);
  });
});

describe("TestTranscodeProcess - drivers", () => {

  test("its plan is the planner's own answer for its source and targets", () => {

    const proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    assert.deepEqual(proc.plan, planTranscode({ description: describeInitSegment(SOURCE), inputFps: 30, support: OPTIONS.transcodingSupport, targets: TARGETS }));
  });

  test("resolveInit and feed reach each output's reader, in the order driven, and nothing crosses to another output", async () => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const readers = proc.outputs.map((output) => itemsOf(output.stream()));

    proc.resolveInit(0, Buffer.from("init-0"));
    proc.resolveInit(1, Buffer.from("init-1"));
    proc.feed(0, Buffer.from("media-0a"));
    proc.feed(1, Buffer.from("media-1"));
    proc.feed(0, Buffer.from("media-0b"));
    proc.end();

    assert.deepEqual(await Promise.all(readers), [ [ "init init-0", "media media-0a", "media media-0b" ], [ "init init-1", "media media-1" ] ]);
  });

  test("a stream returned, thrown into or disposed before its first pull lets go of the output, so a new reader attaches", async () => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const output = expectAt(proc.outputs, 0, "the first output");
    const error = new Error("A reader's own error.");

    proc.resolveInit(0, Buffer.from("init-0"));

    // A new reader attaches only once the last has let go, and answers the first segment it is handed. Each stream below ends before its first pull, where a
    // generator's own body never runs.
    const firstOfNewReader = async (): Promise<string> => {

      const reader = output.stream();
      const first = await reader.next();

      await reader.return(undefined);

      return first.done ? "done" : (first.value.kind + " " + first.value.bytes.toString());
    };

    assert.deepEqual(await output.stream().return(undefined), { done: true, value: undefined });
    assert.equal(await firstOfNewReader(), "init init-0", "a new reader attaches after a stream returned before its first pull");

    await assert.rejects(output.stream().throw(error), (rejection: unknown) => rejection === error);
    assert.equal(await firstOfNewReader(), "init init-0", "a new reader attaches after a stream thrown into before its first pull");

    await output.stream()[Symbol.asyncDispose]();
    assert.equal(await firstOfNewReader(), "init init-0", "a new reader attaches after a stream disposed before its first pull");
  });

  test("a reader that ends after a new one has attached leaves the new one holding the output", async () => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const output = expectAt(proc.outputs, 0, "the first output");
    const controller = new AbortController();
    const first = output.stream({ signal: controller.signal });

    proc.resolveInit(0, Buffer.from("init-0"));
    await first.next();

    // The first reader lets go the moment its signal aborts, so a second attaches before the first has pulled its end, whose own release comes after.
    controller.abort();

    const second = output.stream();

    assert.equal((await first.next()).done, true, "the first reader's stream ends on its signal");

    proc.feed(0, Buffer.from("media-0"));

    assert.throws(() => output.stream(), { name: "TypeError" }, "the second reader still holds the output");
    assert.deepEqual([ (await second.next()).value, (await second.next()).value ].map((segment: Mp4Segment) => segment.kind + " " + segment.bytes.toString()),
      [ "init init-0", "media media-0" ]);

    await second.return(undefined);
  });

  test("a reader's listener on its lifetime goes with its stream, whether it ends before its first pull or after it", async (t) => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const output = expectAt(proc.outputs, 0, "the first output");

    proc.resolveInit(0, Buffer.from("init-0"));

    // Count the abort listeners added and removed while readers come and go. The process stays live throughout, so no listener fires and removes itself, and a
    // reader that kept its listener past its stream's end would leave an add with no remove to match it.
    const added = t.mock.method(AbortSignal.prototype, "addEventListener");
    const removed = t.mock.method(AbortSignal.prototype, "removeEventListener");
    const aborts = (calls: readonly { arguments: unknown[] }[]): number => calls.filter(({ arguments: [type] }) => type === "abort").length;

    await output.stream().return(undefined);

    const pulled = output.stream();

    await pulled.next();
    await pulled.return(undefined);

    assert.ok(aborts(added.mock.calls) > 0, "a reader listens on its lifetime");
    assert.equal(aborts(removed.mock.calls), aborts(added.mock.calls), "every listener a reader added is removed once its stream has ended");
  });

  test("a return that arrives while a pull is pending waits for that pull, which takes the next segment, and then lets go of the output", async () => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const output = expectAt(proc.outputs, 0, "the first output");
    const reader = output.stream();

    proc.resolveInit(0, Buffer.from("init-0"));
    await reader.next();

    // The pull waits on the next segment, and the return queues behind it, so the reader still holds the output until that segment arrives.
    const pull = reader.next();
    const returned = reader.return(undefined);

    assert.throws(() => output.stream(), { name: "TypeError" }, "the reader holds the output while its pull is pending");

    proc.feed(0, Buffer.from("media-0"));

    const segment = await pull;

    assert.equal(segment.done ? "done" : (segment.value.kind + " " + segment.value.bytes.toString()), "media media-0", "the pending pull takes the next segment");
    assert.deepEqual(await returned, { done: true, value: undefined });

    await output.stream().return(undefined);
  });

  test("records each chunk written to stdin, in order, and forwards it nowhere", async () => {

    await using proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    const chunks = [ Buffer.from("chunk-0"), Buffer.from("chunk-1") ];

    for(const chunk of chunks) {

      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => proc.stdin.write(chunk, () => resolve()));
    }

    assert.deepEqual(proc.stdinWrites, chunks);
  });

  test("end ends the lifetime closed, abort with its reason or shutdown, and the parent signal with its own, each ending every output and stdin", async () => {

    const ended = new TestTranscodeProcess(OPTIONS, transcodeInit());
    const aborted = new TestTranscodeProcess(OPTIONS, transcodeInit());
    const shutdown = new TestTranscodeProcess(OPTIONS, transcodeInit());
    const parent = new AbortController();
    const parented = new TestTranscodeProcess(OPTIONS, transcodeInit(parent.signal));

    ended.end();
    aborted.abort(new HbpuAbortError("replaced"));
    shutdown.abort();
    parent.abort(new HbpuAbortError("timeout"));

    const reasons = [ ended, aborted, shutdown, parented ].map(({ signal }) => (signal.reason as HbpuAbortError).name);

    assert.deepEqual(reasons, [ "closed", "replaced", "shutdown", "timeout" ]);

    for(const proc of [ ended, aborted, shutdown, parented ]) {

      assert.equal(proc.stdin.destroyed, true);
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await itemsOf(expectAt(proc.outputs, 0, "the first output").stream()), []);
    }
  });

  test("dispose ends the lifetime with the shutdown reason, counts each call, and is safe to repeat", async () => {

    const proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    await proc[Symbol.asyncDispose]();
    await proc[Symbol.asyncDispose]();

    assert.equal((proc.signal.reason as HbpuAbortError).name, "shutdown");
    assert.equal(proc.disposeCalls, 2);
  });
});

describe("TestTranscodeProcess - the drivers refuse what a real process cannot do", () => {

  test("refuses a plan the real process refuses, with a TypeError naming the double", () => {

    const soundless = makeInitSegment([{ handler: HDLR_TYPE_SOUN, id: 1, sampleEntry: { format: "mp4a" }, timescale: 48000 }]);

    assert.throws(() => new TestTranscodeProcess(OPTIONS, transcodeInit(undefined, { initSegment: soundless })),
      { constructor: TypeError, message: /^TestTranscodeProcess: /u });
  });

  test("refuses media ahead of an output's initialization segment, a second initialization segment, an output it lacks and any driver after the end", () => {

    const proc = new TestTranscodeProcess(OPTIONS, transcodeInit());

    assert.throws(() => proc.feed(0, Buffer.from("media")), /has not resolved/u);

    proc.resolveInit(0, Buffer.from("init"));

    assert.throws(() => proc.resolveInit(0, Buffer.from("init")), /has already resolved/u);
    assert.throws(() => proc.feed(2, Buffer.from("media")), RangeError);

    proc.end();

    assert.throws(() => proc.feed(0, Buffer.from("media")), { constructor: HbpuAbortError, name: "closed" });
  });
});

describe("TestTranscodeProcessFactory - create-call recording", () => {

  test("records each create call's options, init and process, and answers that process", () => {

    const factory = new TestTranscodeProcessFactory();
    const init = transcodeInit();
    const created = factory.create(OPTIONS, init);
    const call = expectAt(factory.createCalls, 0, "the create call");

    assert.equal(factory.createCalls.length, 1);
    assert.equal(call.options, OPTIONS);
    assert.equal(call.init, init);
    assert.equal(call.process, created);
    assert.ok(call.process instanceof TestTranscodeProcess);
  });
});
