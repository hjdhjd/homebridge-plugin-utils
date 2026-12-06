/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode.test.ts: Unit tests for FfmpegTranscodeProcess - its command line, its refusals, the input writable, each output's hand-off to its reader,
 * the capture-time carry over its arithmetic and over stand-ins, the lifecycle run against the real process and against TestTranscodeProcess, and the process run
 * end to end over a real FFmpeg.
 */
import { BOX_TYPE_MOOF, Mp4BoxParser } from "./mp4-parser.ts";
import { BackpressureClosedStreamError, BackpressureWriter } from "../backpressure.ts";
import type { FfmpegTranscodeInit, TranscodeProcess } from "./fmp4-transcode.ts";
import { FfmpegTranscodeProcess, transcodeProcessFactory } from "./fmp4-transcode.ts";
import { HDLR_TYPE_SOUN, HDLR_TYPE_VIDE, TFHD_FLAG_BASE_DATA_OFFSET, TFHD_FLAG_DEFAULT_BASE_IS_MOOF, findBox, findVideoTrack, readProducerReferenceTime,
  readVideoSampleTimes } from "./fmp4.ts";
import { HbpuAbortError, composeSignals } from "../util.ts";
import { TestTranscodeProcessFactory, assertNoUnhandledRejections, capturingLog, expectAt, makeScratchRoot, settle, silentLog, waitUntil } from "../testing/index.ts";
import type { TranscodeAnchorRule, TranscodeStandDownReason } from "./fmp4-capture-carry.ts";
import { assertEachSubject, captureUncaughtExceptions, lifetimeState } from "./process-parity.helpers.ts";
import { before, describe, mock, test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { makeBox, makeFragment, makeInitSegment, makePrftBox } from "./fmp4-builders.ts";
import type { CapturingLog } from "../testing/index.ts";
import type { Clock } from "../clock.ts";
import type { CodecsInit } from "./codecs.helpers.ts";
import type { FMp4ProducerReferenceTime } from "./fmp4.ts";
import { FfmpegCodecs } from "./codecs.ts";
import { FfmpegOptions } from "./options.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";
import type { Nullable } from "../util.ts";
import { TestClock } from "../clock-double.ts";
import { TranscodeCaptureCarry } from "./fmp4-capture-carry.ts";
import type { TranscodeTarget } from "./fmp4-transcode-plan.ts";
import type { Writable } from "node:stream";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ffmpegIntegrationEnabled } from "./integration.helpers.ts";
import { join } from "node:path";
import { makeCodecs } from "./codecs.helpers.ts";
import { once } from "node:events";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";

const execFileAsync = promisify(execFile);

// The source every stand-in row plans from: an H.264 video track at 320 by 180 on a 90 kHz timescale, track 1, and AAC beside it, track 2. Its plan encodes every
// target, so a row's process always has something to do.
const H264_INIT = makeInitSegment([

  { handler: HDLR_TYPE_VIDE, id: 1, sampleEntry: { format: "avc1", height: 180, width: 320 }, timescale: 90000 },
  { handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }
]);

// The same source in HEVC, whose plan copies a target at or above its size and rate.
const HEVC_INIT = makeInitSegment([

  { handler: HDLR_TYPE_VIDE, id: 1, sampleEntry: { format: "hvc1", height: 180, width: 320 }, timescale: 90000 },
  { handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }
]);

// Targets at the source's size and rate with Opus, a smaller one at the source's rate without sound, and one at half the source's rate without sound.
const FULL: TranscodeTarget = { audio: { bitrate: 32 }, video: { bitrate: 500, fps: 30, height: 180, idrInterval: 1, peakBitrate: 750, width: 320 } };
const SMALL: TranscodeTarget = { audio: null, video: { bitrate: 300, fps: 30, height: 144, idrInterval: 1, peakBitrate: 450, width: 256 } };
const HALF: TranscodeTarget = { audio: null, video: { bitrate: 300, fps: 15, height: 180, idrInterval: 1, peakBitrate: 450, width: 320 } };

// A host with libx265 and libopus and no hardware, whose FFmpeg is this Node binary, so a stand-in script handed in `args` runs where FFmpeg would.
const STAND_IN_CODECS: CodecsInit = { encoders: { hevc: ["libx265"], opus: ["libopus"] }, ffmpegExec: process.execPath, ffmpegVersion: "8.0",
  hostSystem: "generic" };

// What a row varies of its options: the clock it drives, whether the hardware flags are on, and the log it reads.
interface OptionsFlags {

  clock?: Clock;
  hardware?: boolean;
  log?: CapturingLog;
}

// A real FfmpegOptions over a fixture host, logging to `log`, with `clock` when a row drives one.
function makeOptions(codecs: CodecsInit = STAND_IN_CODECS, { clock, hardware = false, log = capturingLog() }: OptionsFlags = {}): FfmpegOptions {

  return new FfmpegOptions({ clock, codecSupport: makeCodecs(codecs), hardwareDecoding: hardware, hardwareTranscoding: hardware, log,
    name: (): string => "test-camera" });
}

/* The init of a stand-in row: the H.264 source and the targets it names, with the stand-in script as the command line. The row's own signal is composed into the
 * process's lifetime beside any signal the row's init carries, so a row the runner abandons on its timeout ends its child, which would otherwise outlive the row
 * and hold the file open, its disposal never reached.
 */
function standInInit(row: AbortSignal, args: string[], targets: readonly TranscodeTarget[] = [ SMALL, HALF ],
  init: Partial<FfmpegTranscodeInit> = {}): FfmpegTranscodeInit {

  return { args, initSegment: H264_INIT, inputFps: 30, targets, ...init, signal: composeSignals(init.signal, row) };
}

/* A stand-in for FFmpeg: a Node script that writes a line to standard error so the process reads as started, then runs `body`. In scope for the body are `closeSync`
 * and `writeSync` from `node:fs`, `createHash` from `node:crypto`, `box(type, payload)`, which builds an ISO BMFF box, `writeOutputs()`, which writes each of
 * `outputs` to its pipe in one synchronous write, the first to standard output and each after it to descriptor 3 onward, and `later`, the buffers a row hands the
 * body to write when it chooses.
 */
function standIn(body: string, outputs: readonly Buffer[] = [], later: readonly Buffer[] = []): string[] {

  const decode = (buffers: readonly Buffer[]): string => JSON.stringify(buffers.map((bytes) => bytes.toString("base64"))) +
    ".map((encoded) => Buffer.from(encoded, \"base64\"))";

  return [ "-e", "process.stderr.write(\"ready\\n\"); const { closeSync, writeSync } = require(\"node:fs\"); const { createHash } = require(\"node:crypto\"); " +
    "const box = (type, payload = Buffer.alloc(0)) => { const bytes = Buffer.alloc(8 + payload.length); bytes.writeUInt32BE(bytes.length, 0); " +
    "bytes.write(type, 4, \"latin1\"); payload.copy(bytes, 8); return bytes; }; " +
    "const outputs = " + decode(outputs) + "; const later = " + decode(later) + "; " +
    "const writeOutputs = () => outputs.forEach((bytes, index) => writeSync((index === 0) ? 1 : (index + 2), bytes)); " + body ];
}

// A stand-in body that idles for good, so the row decides when the process ends.
const IDLE = "process.stdin.resume(); setInterval(() => {}, 100000);";

// A box from an ASCII payload.
function box(type: string, payload = ""): Buffer {

  return makeBox(type, Buffer.from(payload));
}

// The box types a segment carries, joined in order, and a segment's kind and box types, as a row compares them.
function boxSequence(bytes: Buffer): string {

  return Array.from(new Mp4BoxParser().consume(bytes), (parsed) => parsed.bytes.toString("latin1", 4, 8)).join("+");
}

function item(segment: Mp4Segment): string {

  return segment.kind + " " + boxSequence(segment.bytes);
}

// An output's boxes for the rows that read no capture time: an initialization segment and media segments, each tagged so one output's bytes cannot pass for another's.
function outputBoxes(output: number, media = 1): Buffer[] {

  const tag = output.toString();

  const fragments = Array.from({ length: media }, (_, index) => [ box("moof", "fragment" + tag + "-" + index.toString()), box("mdat", "payload" + tag) ]);

  return [ box("ftyp", "isomavc1"), box("moov", "output" + tag), ...fragments.flat() ];
}

// A process whose pipe to FFmpeg and output assemblers a row can read.
class ExposedTranscodeProcess extends FfmpegTranscodeProcess {

  public get pipe(): Writable {

    return this._stdin;
  }

  public async outputInit(output: number): Promise<Buffer> {

    return this.assemblerOf(output).initSegment;
  }
}

describe("FfmpegTranscodeProcess - whole command lines (golden)", () => {

  // Each row is the exact vector the process spawns with, over a real FfmpegOptions on a fixture host. The process spawns this Node binary over FFmpeg's arguments,
  // which it refuses, so each row reads the vector and disposes.
  const TAIL = [ "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer", "-flush_packets", "1", "-reset_timestamps", "1", "-metadata",
    "comment=test-camera Transcode" ];
  const INPUT = [ "-hide_banner", "-nostats", "-fflags", "+discardcorrupt", "-err_detect", "ignore_err", "-max_delay", "500000", "-flags", "low_delay", "-probesize",
    "1024", "-f", "mp4", "-i", "pipe:0" ];
  const SCALE_320 = "scale=w=min(iw\\,320):h=min(ih\\,180):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto";
  const SCALE_256 = "scale=w=min(iw\\,256):h=min(ih\\,144):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto";
  const X265_FULL = [ "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "30", "-keyint_min",
    "30", "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=30", "-b:v", "500k", "-maxrate", "750k", "-bufsize", "1000k", "-tag:v", "hvc1", "-fps_mode",
    "passthrough", "-enc_time_base:v", "filter" ];
  const OPUS = [ "-map", "0:a:0", "-codec:a", "libopus", "-application", "lowdelay", "-frame_duration", "20", "-b:a", "32k", "-ac", "1", "-ar", "48000" ];

  const commandLine = async (init: Omit<FfmpegTranscodeInit, "inputFps">, codecs?: CodecsInit, hardware?: boolean): Promise<readonly string[]> => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(codecs, { hardware }), { inputFps: 30, ...init });

    return proc.commandLine;
  };

  test("an encoded output with Opus", async () => {

    assert.deepEqual(await commandLine({ initSegment: H264_INIT, targets: [FULL] }), [

      ...INPUT, "-filter_complex", "[0:v:0]" + SCALE_320 + "[hevc0]",
      "-map", "[hevc0]", ...X265_FULL, "-frag_duration", "100000", ...TAIL, ...OPUS, "-f", "mp4", "pipe:1"
    ]);
  });

  test("a copied output and encoded ones, the encodes sharing one split and each output on its own pipe", async () => {

    assert.deepEqual(await commandLine({ fragmentDuration: 250, initSegment: HEVC_INIT, targets: [ FULL, SMALL, HALF ] }), [

      ...INPUT, "-filter_complex", "[0:v:0]split=2[split0][split1]; [split0]" + SCALE_256 + "[hevc0]; [split1]fps=15, " + SCALE_320 + "[hevc1]",
      "-map", "0:v:0", "-codec:v", "copy", "-tag:v", "hvc1", "-frag_duration", "250000", ...TAIL, ...OPUS, "-f", "mp4", "pipe:1",
      "-map", "[hevc0]", "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "30",
      "-keyint_min", "30", "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=30", "-b:v", "300k", "-maxrate", "450k", "-bufsize", "600k", "-tag:v", "hvc1",
      "-fps_mode", "passthrough", "-enc_time_base:v", "filter", "-frag_duration", "250000", ...TAIL, "-f", "mp4", "pipe:3",
      "-map", "[hevc1]", "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "15",
      "-keyint_min", "15", "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=15", "-b:v", "300k", "-maxrate", "450k", "-bufsize", "600k", "-tag:v", "hvc1",
      "-fps_mode", "passthrough", "-enc_time_base:v", "filter", "-frag_duration", "250000", ...TAIL, "-f", "mp4", "pipe:4"
    ]);
  });

  test("a soundless output", async () => {

    assert.deepEqual(await commandLine({ initSegment: H264_INIT, targets: [{ ...FULL, audio: null }] }), [

      ...INPUT, "-filter_complex", "[0:v:0]" + SCALE_320 + "[hevc0]",
      "-map", "[hevc0]", ...X265_FULL, "-frag_duration", "100000", ...TAIL, "-f", "mp4", "pipe:1"
    ]);
  });

  test("a VideoToolbox pipeline, its decode ahead of the input and its frames on the GPU", async () => {

    const codecs: CodecsInit = { encoders: { h264: ["h264_videotoolbox"], hevc: [ "hevc_videotoolbox", "libx265" ], opus: ["libopus"] }, ffmpegExec: process.execPath,
      ffmpegVersion: "8.0", hostSystem: "macOS.Apple", hwAccels: ["videotoolbox"] };

    assert.deepEqual(await commandLine({ initSegment: H264_INIT, targets: [FULL] }, codecs, true), [

      "-hide_banner", "-nostats", "-fflags", "+discardcorrupt", "-err_detect", "ignore_err", "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000", "-flags", "low_delay", "-probesize", "1024", "-f", "mp4", "-i", "pipe:0",
      "-filter_complex", "[0:v:0]scale_vt=w=2*trunc(min(2*round(min(ih\\,180)*iw/ih/2)\\,min(iw\\,320))/2):" +
        "h=2*trunc(min(2*round(min(iw\\,320)*ih/iw/2)\\,min(ih\\,180))/2)[hevc0]",
      "-map", "[hevc0]", "-codec:v", "hevc_videotoolbox", "-allow_sw", "1", "-realtime", "1", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "30", "-b:v",
      "500k", "-maxrate", "750k", "-bufsize", "1000k", "-tag:v", "hvc1", "-fps_mode", "passthrough", "-enc_time_base:v", "filter",
      "-frag_duration", "100000", ...TAIL, ...OPUS, "-f", "mp4", "pipe:1"
    ]);
  });

  test("a verbose process opens on the verbose log level", async () => {

    assert.deepEqual(await commandLine({ initSegment: H264_INIT, targets: [FULL], verbose: true }), [

      "-loglevel", "level+verbose", ...INPUT, "-filter_complex", "[0:v:0]" + SCALE_320 + "[hevc0]",
      "-map", "[hevc0]", ...X265_FULL, "-frag_duration", "100000", ...TAIL, ...OPUS, "-f", "mp4", "pipe:1"
    ]);
  });
});

describe("FfmpegTranscodeProcess - plans it refuses", () => {

  test("throws a TypeError before spawning, logging no command line, for a source without video, a plan that is not viable and one that is not needed", () => {

    // A source of sound alone, an H.264 source on a host with no HEVC encoder, and an HEVC and Opus source whose one output takes it as it is.
    const audioOnly = makeInitSegment([{ handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }]);
    const conforming = makeInitSegment([ { handler: HDLR_TYPE_VIDE, id: 1, sampleEntry: { format: "hvc1", height: 180, width: 320 }, timescale: 90000 },
      { handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "Opus" }, timescale: 48000 } ]);
    const cases: { codecs: CodecsInit; initSegment: Buffer; message: RegExp }[] = [

      { codecs: STAND_IN_CODECS, initSegment: audioOnly, message: /^FfmpegTranscodeProcess: .* no video track/ },
      { codecs: { ...STAND_IN_CODECS, encoders: { opus: ["libopus"] } }, initSegment: H264_INIT, message: /^FfmpegTranscodeProcess: .* no HEVC encoder/ },
      { codecs: STAND_IN_CODECS, initSegment: conforming, message: /^FfmpegTranscodeProcess: every output takes the source as it is/ }
    ];

    for(const { codecs, initSegment, message } of cases) {

      const log = capturingLog();

      assert.throws(() => new FfmpegTranscodeProcess(makeOptions(codecs, { log }), { initSegment, inputFps: 30, targets: [FULL] }), { message, name: "TypeError" });
      assert.deepEqual(log.entries, [], "a refused plan spawns nothing, so no command line is logged");
    }
  });
});

describe("FfmpegTranscodeProcess - the input writable", () => {

  // Chunks of a byte each, written as a plugin's media segments would be, enough of them to fill FFmpeg's pipe.
  const chunks = (count: number): Buffer[] => Array.from({ length: count }, (_, index) => Buffer.alloc(65536, index));

  // A stand-in that reads its input slowly, so its pipe fills, and reports the bytes it read as a count and a digest once its input ends, then exits cleanly.
  const DIGEST = "const hash = createHash(\"sha256\"); let length = 0; " +
    "process.stdin.on(\"data\", (chunk) => { hash.update(chunk); length += chunk.length; process.stdin.pause(); setTimeout(() => process.stdin.resume(), 2); }); " +
    "process.stdin.on(\"end\", () => { process.stderr.write(\"received \" + length.toString() + \" \" + hash.digest(\"hex\") + \"\\n\"); " +
    "setTimeout(() => process.exit(0), 20); });";

  // A stand-in that never reads its input, so the first writes fill its pipe and a write waits on it.
  const NEVER_READS = "setInterval(() => {}, 100000);";

  // A stand-in that exits cleanly once its input ends.
  const EXITS_AT_END = "process.stdin.resume(); process.stdin.on(\"end\", () => setTimeout(() => process.exit(0), 20));";

  test("writes the initialization segment first and forwards each chunk unchanged and in order, under FFmpeg's backpressure", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(DIGEST)));

    let drains = 0;

    proc.stdin.on("drain", () => drains++);

    const writer = new BackpressureWriter(() => proc.stdin);
    const written = chunks(64);

    for(const chunk of written) {

      // eslint-disable-next-line no-await-in-loop
      await writer.write(chunk);
    }

    proc.stdin.end();

    await waitUntil(() => proc.aborted, { description: "the stand-in to exit once its input ends", timeoutMs: 10000 });

    const digest = createHash("sha256").update(H264_INIT);

    for(const chunk of written) {

      digest.update(chunk);
    }

    const expected = "received " + (H264_INIT.length + (written.length * 65536)).toString() + " " + digest.digest("hex");

    assert.ok(proc.stderrLog.includes(expected), "FFmpeg reads the initialization segment and then every chunk, unchanged and in order - got " +
      proc.stderrLog.filter((line) => line.startsWith("received")).join(", "));
    assert.ok(drains > 0, "a full pipe to FFmpeg holds the writer back until it drains");
  });

  test("its end ends FFmpeg's input, so FFmpeg exits on its own and the process ends closed", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(EXITS_AT_END)));

    proc.stdin.end();

    await waitUntil(() => proc.aborted, { description: "the stand-in to exit once its input ends", timeoutMs: 5000 });

    assert.equal(lifetimeState(proc.signal), "closed");
  });

  test("a write after the process has ended is rejected by a BackpressureWriter as a closed stream, with nothing left unhandled", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(IDLE)));

    proc.abort();
    await proc.exited;

    const writer = new BackpressureWriter(() => proc.stdin);

    await captureUncaughtExceptions(async (uncaught) => {

      await assertNoUnhandledRejections(async () => {

        await assert.rejects(writer.write(Buffer.from("late")), BackpressureClosedStreamError);
        await settle();
      });

      assert.deepEqual(uncaught, [], "the writable's own error goes unseen by the process");
    });
  });

  test("a writer that holds no process signal, parked on the writable's drain when the process ends, is released", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(NEVER_READS)));

    const writer = new BackpressureWriter(() => proc.stdin);
    const outcomes: string[] = [];

    for(const chunk of chunks(64)) {

      void writer.write(chunk).then(() => outcomes.push("resolved"), (error: unknown) => outcomes.push((error instanceof BackpressureClosedStreamError) ? "closed" :
        "rejected"));
    }

    await waitUntil(() => proc.stdin.writableNeedDrain, { description: "the writer to park on the writable's drain", timeoutMs: 5000 });

    proc.abort();

    await waitUntil(() => writer.pending === 0, { description: "the parked writer to be released once the process ends", timeoutMs: 3000 });

    assert.equal(outcomes.length, 64);
    assert.ok(!outcomes.includes("rejected"), "each write resolves or meets a closed stream - got " + outcomes.join(", "));
  });

  test("a writable the plugin corked, holding its high-water mark, closes when the process ends, releasing a writer parked on its drain", async (t) => {

    // The row disposes of the process itself and waits on the disposal with a deadline, so a close that never comes fails the row rather than its scope's exit.
    const proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(IDLE)));

    // Corked, the writable holds every write back from FFmpeg, so a write past its high-water mark parks the writer on a drain that only an uncork can bring. It is
    // corked twice, because a writable corked more than once lets its writes go only once each cork is undone.
    proc.stdin.cork();
    proc.stdin.cork();

    const writer = new BackpressureWriter(() => proc.stdin);
    const outcomes: string[] = [];

    for(const chunk of chunks(4)) {

      void writer.write(chunk).then(() => outcomes.push("resolved"), (error: unknown) => outcomes.push((error instanceof BackpressureClosedStreamError) ? "closed" :
        "rejected"));
    }

    await waitUntil(() => proc.stdin.writableNeedDrain, { description: "the writer to park on the corked writable's drain", timeoutMs: 5000 });

    assert.ok(proc.stdin.writableLength >= proc.stdin.writableHighWaterMark, "the corked writable holds at least its high-water mark");

    let disposed = false;

    void proc[Symbol.asyncDispose]().then(() => {

      disposed = true;
    });

    await waitUntil(() => disposed, { description: "disposal to resolve once the corked writable has closed", timeoutMs: 3000 });
    await waitUntil(() => writer.pending === 0, { description: "the parked writer to be released once the process ends", timeoutMs: 3000 });

    assert.equal(proc.stdin.closed, true, "the writable has closed");
    assert.equal(outcomes.length, 4);
    assert.ok(!outcomes.includes("rejected"), "each write resolves or meets a closed stream - got " + outcomes.join(", "));
  });

  test("a broken pipe is reported once, and the write in flight when it broke completes with no error", async (t) => {

    // The stand-in reads nothing, so the pipe fills and a write waits on it, then closes its end of the pipe while it lives on.
    await using proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("setTimeout(() => closeSync(0), 300); " + NEVER_READS)));

    const pipeErrors: string[] = [];
    let writableErrors = 0;

    proc.pipe.on("error", (error: NodeJS.ErrnoException) => pipeErrors.push(error.code ?? error.message));
    proc.stdin.on("error", () => writableErrors++);

    const writer = new BackpressureWriter(() => proc.stdin);
    const writes = chunks(64).map(async (chunk) => writer.write(chunk));

    await waitUntil(() => proc.stdin.writableNeedDrain, { description: "a write to wait on FFmpeg's full pipe", timeoutMs: 5000 });

    const outcomes = await Promise.allSettled(writes);

    assert.deepEqual(outcomes.filter(({ status }) => status === "rejected"), [], "every write completes with no error");
    assert.equal(pipeErrors.length, 1, "the pipe's error is raised once, for the process's own listener - got " + pipeErrors.join(", "));
    assert.equal(writableErrors, 0, "the writable raises no error of its own for the pipe's");
    assert.equal(proc.aborted, false, "a broken pipe leaves the process to its own exit");
  });

  test("a write after its end with a write in flight still ends FFmpeg's input", async (t) => {

    // The stand-in reads nothing at first, so a write is in flight when the writable ends, then reads its input through and exits once it ends.
    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("setTimeout(() => { " + EXITS_AT_END + " }, 300); " + NEVER_READS)));

    for(const chunk of chunks(64)) {

      proc.stdin.write(chunk);
    }

    proc.stdin.end();
    proc.stdin.write(Buffer.from("after the end"));

    await waitUntil(() => proc.aborted, { description: "FFmpeg's input to end, so the stand-in exits", timeoutMs: 5000 });

    assert.equal(lifetimeState(proc.signal), "closed");
  });

  test("a destroyed writable still ends FFmpeg's input", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(EXITS_AT_END)));

    proc.stdin.destroy();

    await waitUntil(() => proc.aborted, { description: "FFmpeg's input to end, so the stand-in exits", timeoutMs: 5000 });

    assert.equal(lifetimeState(proc.signal), "closed");
  });

  test("a process under a signal that has already aborted writes nothing, and its writable is born closed", async (t) => {

    const controller = new AbortController();

    controller.abort();

    await using proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(IDLE), undefined, { signal: controller.signal }));

    assert.equal(proc.stdin.writable, false);
    assert.equal(proc.pipe.writableLength + ((proc.pipe as Writable & { readonly bytesWritten?: number }).bytesWritten ?? 0), 0,
      "not even the initialization segment reaches FFmpeg's pipe");
  });

  test("a chunk whose boxes throw as they are read still reaches FFmpeg with every chunk after it, warned of once with the reason and the error", async (t) => {

    const log = capturingLog();

    await using proc = new FfmpegTranscodeProcess(makeOptions(undefined, { log }), standInInit(t.signal, standIn(DIGEST)));

    // Reading the capture-time box that opens the first chunk throws, and the second chunk opens on a later one.
    t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox", (): never => {

      throw new RangeError("The box ends past the bytes it was read from.");
    });

    const writer = new BackpressureWriter(() => proc.stdin);
    const written = [ Buffer.concat([ captureBox(0n, 0n), Buffer.alloc(4096, 1) ]), Buffer.concat([ captureBox(3000n, 1n), Buffer.alloc(4096, 2) ]) ];

    for(const chunk of written) {

      // eslint-disable-next-line no-await-in-loop
      await writer.write(chunk);
    }

    proc.stdin.end();

    await waitUntil(() => proc.aborted, { description: "the stand-in to exit once its input ends", timeoutMs: 10000 });

    const expected = Buffer.concat([ H264_INIT, ...written ]);

    assert.ok(proc.stderrLog.includes("received " + expected.length.toString() + " " + createHash("sha256").update(expected).digest("hex")),
      "FFmpeg reads the initialization segment and then every chunk written, unchanged and in order - got " +
      proc.stderrLog.filter((line) => line.startsWith("received")).join(", "));
    assert.deepEqual(log.entries.filter(({ level }) => level === "warn").map(({ params }) => params[1]),
      [{ cause: "The box ends past the bytes it was read from", reason: "unreadable-input" }]);
  });
});

describe("FfmpegTranscodeProcess - outputs", () => {

  // A stand-in that writes each output's boxes at once and exits cleanly a moment later.
  const WRITES_AND_EXITS = "writeOutputs(); setTimeout(() => process.exit(0), 50);";

  test("an output nobody reads keeps its initialization segment and drops its media, and a reader after the end is handed that segment and then ends", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(WRITES_AND_EXITS, [ Buffer.concat(outputBoxes(0, 2)),
      Buffer.concat(outputBoxes(1, 2)) ])));

    await waitUntil(() => proc.aborted, { description: "the stand-in to exit", timeoutMs: 5000 });

    for(const output of proc.outputs) {

      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await Array.fromAsync(output.stream(), item), ["init ftyp+moov"]);
    }
  });

  test("a reader that attaches late is handed the initialization segment and then media from the next segment on", async (t) => {

    // The stand-in writes each output's initialization segment and one media segment, and a second media segment to the first output once its input runs past the
    // initialization segment the process writes itself, counted as it arrives, so only the row's own write, made once the reader has attached, sets it off.
    const next = Buffer.concat([ box("moof", "next"), box("mdat", "next") ]);

    await using proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("writeOutputs(); let total = 0; let wrote = false; " +
      "process.stdin.on(\"data\", (chunk) => { total += chunk.length; if(!wrote && (total > " + H264_INIT.length.toString() + ")) { wrote = true; " +
      "writeSync(1, later[0]); } }); " + IDLE, [ Buffer.concat(outputBoxes(0)), Buffer.concat(outputBoxes(1)) ], [next])));

    // The first media segment is made with the initialization segment and handed on, with no reader to take it.
    await proc.outputInit(0);
    await settle();

    const reader = expectAt(proc.outputs, 0, "the first output").stream();

    proc.stdin.write(Buffer.from("stir"));

    const init = await reader.next();
    const media = await reader.next();

    assert.equal(init.done ? "done" : item(init.value), "init ftyp+moov");
    assert.deepEqual(media.done ? "done" : media.value.bytes, next, "the late reader's first media segment is the next one made");

    await reader.return(undefined);
  });

  test("a reader attached at the call and pulled later loses nothing", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(WRITES_AND_EXITS, [ Buffer.concat(outputBoxes(0, 2)),
      Buffer.concat(outputBoxes(1, 2)) ])));

    const reader = expectAt(proc.outputs, 0, "the first output").stream();

    await waitUntil(() => proc.aborted, { description: "the stand-in to exit", timeoutMs: 5000 });

    assert.deepEqual(await Array.fromAsync(reader, item), [ "init ftyp+moov", "media moof+mdat", "media moof+mdat" ]);
  });

  test("a second reader, and each of the base's single-output views, throw a TypeError", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(IDLE)));

    const output = expectAt(proc.outputs, 0, "the first output");
    const reader = output.stream();

    assert.throws(() => output.stream(), { message: /^FfmpegTranscodeProcess: a reader already holds this output/, name: "TypeError" });
    assert.throws(() => proc.getInitSegment(), { message: /read through outputs/, name: "TypeError" });
    assert.throws(() => proc.segments(), { message: /read through outputs/, name: "TypeError" });
    assert.throws(() => proc.stream(), { message: /read through outputs/, name: "TypeError" });
    assert.throws(() => proc.bufferedSegments, { message: /read through outputs/, name: "TypeError" });

    await reader.return(undefined);
  });

  test("a reader's stream ends on its own signal, on its return and with the process, and the output takes a new reader after each", async (t) => {

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("writeOutputs(); " + IDLE, [ Buffer.concat(outputBoxes(0)),
      Buffer.concat(outputBoxes(1)) ])));

    const output = expectAt(proc.outputs, 0, "the first output");
    const controller = new AbortController();
    const first = output.stream({ signal: controller.signal });

    assert.equal(item((await first.next()).value as Mp4Segment), "init ftyp+moov");
    assert.equal(item((await first.next()).value as Mp4Segment), "media moof+mdat");

    // The reader lets go the moment its signal aborts, so a second may attach before the first has pulled its end.
    controller.abort();

    const second = output.stream();

    assert.equal((await first.next()).done, true, "the first reader's stream ends on its signal");
    assert.equal(proc.aborted, false, "a reader's signal ends that reader alone");
    assert.equal(item((await second.next()).value as Mp4Segment), "init ftyp+moov");

    await second.return(undefined);

    const third = output.stream();

    assert.equal(item((await third.next()).value as Mp4Segment), "init ftyp+moov");

    let ended = false;

    void third.next().then(({ done }) => {

      ended = done === true;
    });

    proc.abort();

    await waitUntil(() => ended, { description: "the third reader's stream to end with the process", timeoutMs: 3000 });
  });

  test("a stream returned, thrown into or disposed before its first pull lets go of the output, so a new reader attaches", async (t) => {

    await using proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("writeOutputs(); " + IDLE, [ Buffer.concat(outputBoxes(0)),
      Buffer.concat(outputBoxes(1)) ])));

    const output = expectAt(proc.outputs, 0, "the first output");
    const error = new Error("A reader's own error.");

    await proc.outputInit(0);
    await settle();

    // A new reader attaches only once the last has let go, and answers the first segment it is handed. Each stream below ends before its first pull, where a
    // generator's own body never runs.
    const firstOfNewReader = async (): Promise<string> => {

      const reader = output.stream();
      const first = await reader.next();

      await reader.return(undefined);

      return first.done ? "done" : item(first.value);
    };

    assert.deepEqual(await output.stream().return(undefined), { done: true, value: undefined });
    assert.equal(await firstOfNewReader(), "init ftyp+moov", "a new reader attaches after a stream returned before its first pull");

    await assert.rejects(output.stream().throw(error), (rejection: unknown) => rejection === error);
    assert.equal(await firstOfNewReader(), "init ftyp+moov", "a new reader attaches after a stream thrown into before its first pull");

    await output.stream()[Symbol.asyncDispose]();
    assert.equal(await firstOfNewReader(), "init ftyp+moov", "a new reader attaches after a stream disposed before its first pull");
  });

  test("a slow reader never holds back another output, and nor does an output nobody reads, however much it makes", async (t) => {

    // The stand-in writes many media segments to the first output and waits until they are taken off its pipe, as FFmpeg would, before it writes the second output.
    const script = "const first = Buffer.concat([ box(\"ftyp\"), box(\"moov\"), ...Array.from({ length: 32 }, () => Buffer.concat([ box(\"moof\"), " +
      "box(\"mdat\", Buffer.alloc(65536)) ])) ]); process.stdout.write(first, () => writeSync(3, outputs[1])); " + IDLE;

    for(const firstReads of [ true, false ]) {

      // eslint-disable-next-line no-await-in-loop
      await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn(script, [ Buffer.alloc(0), Buffer.concat(outputBoxes(1)) ])));

      const slow = firstReads ? expectAt(proc.outputs, 0, "the first output").stream() : null;
      const received: string[] = [];

      void (async (): Promise<void> => {

        for await(const segment of expectAt(proc.outputs, 1, "the second output").stream()) {

          received.push(item(segment));
        }
      })();

      // eslint-disable-next-line no-await-in-loop
      await waitUntil(() => received.length === 2, { description: "the second output's segments to reach its reader", timeoutMs: 5000 });

      assert.deepEqual(received, [ "init ftyp+moov", "media moof+mdat" ]);

      if(slow) {

        proc.abort();

        // eslint-disable-next-line no-await-in-loop
        assert.equal((await Array.fromAsync(slow)).length, 33, "the slow reader still holds every segment the first output made");
      }
    }
  });

  test("disposal resolves once the child has exited and every output and the input writable have unwound", async (t) => {

    const proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("writeOutputs(); " + IDLE, [ Buffer.concat(outputBoxes(0)),
      Buffer.concat(outputBoxes(1)) ])));

    const reader = expectAt(proc.outputs, 0, "the first output").stream();

    await reader.next();
    await proc.outputInit(1);
    await settle();
    await proc[Symbol.asyncDispose]();

    assert.equal(proc.stdin.closed, true, "the input writable has closed");

    // Every output has ended: the reader that held one has let go, and a reader attaching from here on is handed what the output kept and ends.
    for(const output of proc.outputs) {

      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await Array.fromAsync(output.stream(), item), ["init ftyp+moov"]);
    }

    assert.deepEqual(await Array.fromAsync(reader, item), ["media moof+mdat"]);
  });

  test("the ending callbacks are asked once, by the base's rule", async (t) => {

    const onFailed = mock.fn((): "handled" => "handled");

    await using proc = new FfmpegTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("setTimeout(() => process.exit(2), 30);"), undefined, { onFailed }));

    await proc.exited;
    await settle();

    assert.equal(onFailed.mock.callCount(), 1);
  });

  test("arms no output watchdog unless the init asks for one", async (t) => {

    const clock = new TestClock();

    await using proc = new ExposedTranscodeProcess(makeOptions(undefined, { clock }), standInInit(t.signal, standIn("writeOutputs(); " + IDLE,
      [ Buffer.concat(outputBoxes(0)), Buffer.concat(outputBoxes(1)) ])));

    await proc.outputInit(0);
    await proc.outputInit(1);
    await settle();

    assert.equal(clock.pending, 0, "no window is armed on the options clock");

    clock.advance(60000);
    await settle();

    assert.equal(proc.aborted, false);
  });
});

// The capture-time rows' input: video on track 1 at 90 kHz and 30 frames a second, a frame being 3000 ticks, opening ten seconds into its timeline, and the NTP time
// its first capture-time box states.
const INPUT_TRACK = { id: 1, timescale: 90000 };
const FRAME = 3000;
const START = 900000n;
const BASE_NTP = 3900000000n << 32n;
const NTP_SECOND = 1n << 32n;
const WRAP = 1n << 32n;

// An input fragment of video samples a frame apart from `decodeTime`, each with the composition offset given, every field the reader needs stated in the run.
function inputFragment(decodeTime: bigint, offsets: readonly number[] = [0], tfdtVersion?: 0 | 1): Buffer {

  return makeFragment({ decodeTime, run: { includeCompositionOffset: true, includeDuration: true, includeSize: true, useFirstSampleFlags: true },
    samples: offsets.map((compositionOffset) => ({ compositionOffset, duration: FRAME, size: 4 })), tfdtVersion, trackId: 1 });
}

// A capture-time box naming `trackId`, version 1 unless a row asks for version 0.
function captureBox(mediaTime: bigint, ntpTime: bigint, { trackId = 1, version = 1 }: { trackId?: number; version?: 0 | 1 } = {}): Buffer {

  return makePrftBox({ mediaTime, ntpTime, trackId, version });
}

// An output's initialization segment, its video on track 1 at `timescale`.
function outputInit(timescale: number): Buffer {

  return makeInitSegment([{ handler: HDLR_TYPE_VIDE, id: 1, timescale }]);
}

// An output media segment of one video sample presenting at `presentationTime`.
function outputSegment(presentationTime: bigint): Buffer {

  return makeFragment({ decodeTime: presentationTime, samples: [{ duration: 1, size: 4 }], tfdtVersion: 1, trackId: 1 });
}

// The capture time written in front of a segment, or `null` when the segment carries none.
function datedAs(segment: Buffer): Nullable<FMp4ProducerReferenceTime> {

  return (segment.toString("latin1", 4, 8) === "prft") ? readProducerReferenceTime(segment.subarray(0, segment.readUInt32BE(0))) : null;
}

// The point on the input's timeline a dated segment was carried to, read back from its NTP time against the capture time it was dated from. The NTP time rounds
// down, so rounding the way back up recovers the point exactly.
function pointOf(segment: Buffer, from: { mediaTime: bigint; ntpTime: bigint } = { mediaTime: START, ntpTime: BASE_NTP }): Nullable<bigint> {

  const dated = datedAs(segment);

  return dated ? (from.mediaTime + ((((dated.ntpTime - from.ntpTime) * BigInt(INPUT_TRACK.timescale)) + NTP_SECOND - 1n) / NTP_SECOND)) : null;
}

// A carry over the capture-time rows' input, its stand-downs recorded.
function carryOf(rules: readonly TranscodeAnchorRule[], standDowns: TranscodeStandDownReason[] = []): TranscodeCaptureCarry {

  return new TranscodeCaptureCarry({ input: INPUT_TRACK, inputFps: 30, onStandDown: (reason): void => void standDowns.push(reason), rules });
}

// Feed input bytes to a carry, a chunk at a time, as the process does.
function feed(carry: TranscodeCaptureCarry, ...chunks: readonly Buffer[]): void {

  for(const chunk of chunks) {

    carry.readInput(chunk);
  }
}

// Date an output's segments in order, its initialization segment read first, answering the point each was carried to.
function pointsOf(carry: TranscodeCaptureCarry, output: number, timescale: number, times: readonly bigint[],
  from?: { mediaTime: bigint; ntpTime: bigint }): Nullable<bigint>[] {

  carry.readOutputInit(output, outputInit(timescale));

  return times.map((time) => pointOf(carry.date(output, outputSegment(time)), from));
}

describe("TranscodeCaptureCarry - the arithmetic", () => {

  // An input whose frames are reordered: in decode order they present at 3000, 12000, 6000 and 9000 ticks past the start, so its second sample in decode order
  // presents at 12000 and its second in presentation order at 6000. Its first capture time is stated at the start.
  const reordered = (): Buffer[] => [ captureBox(START, BASE_NTP), inputFragment(START, [ 3000, 9000, 0, 0 ]) ];

  test("each output's anchor reads the point its rule names, from the input's second sample in decode or presentation order or the re-timed window", () => {

    const carry = carryOf([ { kind: "copy" }, { kind: "same-rate" }, { fps: 15, kind: "retimed" } ]);

    feed(carry, ...reordered());

    // The copy keeps the input's timescale, and each encode is at 15360 ticks a second, a frame being 512 at 30 a second and 1024 at 15. Each output's first segment
    // opens with its first sample and is not dated.
    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 9000n, 12000n ]), [ null, START + 12000n, START + 15000n ]);
    assert.deepEqual(pointsOf(carry, 1, 15360, [ 0n, 512n, 1024n ]), [ null, START + 6000n, START + 9000n ]);

    // The re-timed point is the first sample's time plus one and a half output frames less half an input frame: 3000 + 9000 - 1500 ticks.
    assert.deepEqual(pointsOf(carry, 2, 15360, [ 0n, 1024n, 2048n ]), [ null, START + 10500n, START + 16500n ]);
  });

  test("the segment that opens with an output's first video sample carries no box, even when it holds the anchor's sample too", () => {

    const carry = carryOf([{ kind: "copy" }]);

    feed(carry, ...reordered());
    carry.readOutputInit(0, outputInit(90000));

    const opening = makeFragment({ decodeTime: 0n, samples: [ { duration: 9000, size: 4 }, { duration: 3000, size: 4 } ], tfdtVersion: 1, trackId: 1 });

    assert.equal(datedAs(carry.date(0, opening)), null);
    assert.equal(pointOf(carry.date(0, outputSegment(12000n))), START + 15000n);
  });

  test("a segment of a copied output that opens before its anchor's time is carried back from the anchor, in signed ticks", () => {

    const carry = carryOf([{ kind: "copy" }]);

    feed(carry, ...reordered());

    // The copy's frames present at 0, 9000, 3000 and 6000 on its own timeline, in decode order, the anchor being the second.
    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 9000n, 3000n, 6000n ]), [ null, START + 12000n, START + 6000n, START + 9000n ]);
  });

  test("an output at another timescale is carried to the input's in one conversion, rounded once", () => {

    const carry = carryOf([{ kind: "same-rate" }]);

    feed(carry, ...reordered());

    // 188 ticks at 15360 a second are 1101.5625 at 90 kHz, which rounds to 1101.
    assert.deepEqual(pointsOf(carry, 0, 15360, [ 0n, 512n, 700n ]), [ null, START + 6000n, START + 7101n ]);
  });

  test("a version 0 capture time is carried past its 32-bit wrap against the capture time held before it", () => {

    const carry = carryOf([{ kind: "copy" }]);
    const later = BASE_NTP + (5n * NTP_SECOND);

    // The input crosses two to the 32nd at its third sample, and its second capture time, stated there as 3000 in a version 0 box, is that point plus 3000.
    feed(carry, captureBox(WRAP - 6000n, BASE_NTP, { version: 0 }), inputFragment(WRAP - 6000n, [ 0, 0, 0, 0 ], 1), captureBox(3000n, later, { version: 0 }));

    // The copy's anchor stands at the input's second sample, 3000 short of the wrap, so its frame at 10000 is 4000 past it, dated from the second capture time.
    assert.equal(pointsOf(carry, 0, 90000, [ 0n, 3000n, 10000n ], { mediaTime: WRAP + 3000n, ntpTime: later })[2], WRAP + 4000n);
  });

  test("a held sample's 32-bit decode time is carried past its wrap against the sample before it", () => {

    const carry = carryOf([{ kind: "copy" }]);

    // The second fragment's version 0 decode time has wrapped to zero, which is two to the 32nd on the input's timeline.
    feed(carry, captureBox(WRAP, BASE_NTP), inputFragment(WRAP - 3000n, [0], 0), inputFragment(0n, [0], 0));

    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 3000n ], { mediaTime: WRAP, ntpTime: BASE_NTP }), [ null, WRAP ]);
  });

  test("a capture time read before the first fragment header is placed against the input's first video sample", () => {

    const carry = carryOf([{ kind: "copy" }]);

    // The input opens past two to the 32nd, and its first capture time, stated ahead of its first fragment in a version 0 box, reads 3000.
    feed(carry, captureBox(3000n, BASE_NTP, { version: 0 }), inputFragment(WRAP + 3000n, [ 0, 0 ], 1));

    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 3000n ], { mediaTime: WRAP + 3000n, ntpTime: BASE_NTP }), [ null, WRAP + 6000n ]);
  });

  test("a capture-time box naming another track is passed over", () => {

    const carry = carryOf([{ kind: "copy" }]);

    feed(carry, captureBox(START, BASE_NTP), inputFragment(START, [ 0, 0, 0 ]), captureBox(START + 3000n, BASE_NTP + (100n * NTP_SECOND), { trackId: 2 }));

    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 3000n, 6000n ]), [ null, START + 3000n, START + 6000n ]);
  });

  test("once the input's capture times stop, later segments are dated from the newest one held", () => {

    const carry = carryOf([{ kind: "copy" }]);
    const second = { mediaTime: START + 3000n, ntpTime: BASE_NTP + 7n };

    feed(carry, captureBox(START, BASE_NTP), inputFragment(START), captureBox(second.mediaTime, second.ntpTime), inputFragment(START + 3000n, [ 0, 0, 0 ]));

    // Ten seconds on, the point is dated from the second capture time, the newest the input stated.
    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 3000n, 903000n ], second), [ null, START + 3000n, START + 903000n ]);
  });

  test("a segment whose point is older than every held capture time carries no box, and one past the first capture time is dated", () => {

    const carry = carryOf([{ kind: "copy" }]);

    feed(carry, inputFragment(START, [ 0, 0, 0, 0 ]), captureBox(START + 6000n, BASE_NTP));

    assert.deepEqual(pointsOf(carry, 0, 90000, [ 0n, 3000n, 6000n ], { mediaTime: START + 6000n, ntpTime: BASE_NTP }), [ null, null, START + 6000n ]);
  });

  test("the NTP sum is written modulo two to the 64th", () => {

    const carry = carryOf([{ kind: "copy" }]);

    feed(carry, captureBox(START, (1n << 64n) - 1n), inputFragment(START, [ 0, 0, 0 ]));
    carry.readOutputInit(0, outputInit(90000));

    // A second past the capture time, the sum passes two to the 64th by a second less one tick.
    const dated = [ 0n, 3000n, 90000n ].map((time) => datedAs(carry.date(0, outputSegment(time)))?.ntpTime ?? null);

    assert.deepEqual(dated, [ null, ((3000n * NTP_SECOND) / 90000n) - 1n, NTP_SECOND - 1n ]);
  });

  test("a small box of another type is passed over unread, and only a capture-time box among the small ones is read", () => {

    const carry = carryOf([{ kind: "copy" }]);
    const parser = new Mp4BoxParser({ select: (type, size): boolean => carry.wants(type, size) });
    const small = [ makeBox("free"), makeBox("mdat", Buffer.alloc(4)), makeBox("styp", Buffer.alloc(8)) ];

    assert.deepEqual(Array.from(parser.consume(Buffer.concat([ ...small, captureBox(START, BASE_NTP) ])), ({ bytes }) => bytes.toString("latin1", 4, 8)), ["prft"]);
  });

  test("holds no more capture times than its named count, letting the oldest go", () => {

    const carry = carryOf([{ kind: "copy" }]);

    // The input states a capture time at each frame of its timeline once its samples are held, more of them than the carry holds, so the oldest are let go and a
    // segment at the second frame finds none at or before its point.
    feed(carry, inputFragment(START, [ 0, 0 ]), ...Array.from({ length: 302 }, (_, index) => captureBox(START + BigInt(index * FRAME), BASE_NTP)));

    const points = pointsOf(carry, 0, 90000, Array.from({ length: 302 }, (_, index) => BigInt(index * FRAME)));

    assert.equal(points[1], null, "the segment at the second frame is older than every capture time held");
    assert.equal(points.filter((point) => point !== null).length, 300);
  });

  test("a capture time first stated after the carry has stood down still draws its one warning", () => {

    const standDowns: TranscodeStandDownReason[] = [];
    const carry = carryOf([{ kind: "copy" }], standDowns);

    // A frame that presents before the first stands the carry down while the input has stated no capture time, so nothing is warned of until one comes.
    feed(carry, inputFragment(START, [ 6000, 0, 0, 0 ]));

    assert.deepEqual(standDowns, []);

    feed(carry, captureBox(START, BASE_NTP), captureBox(START + 3000n, BASE_NTP));

    assert.deepEqual(standDowns, ["early-presentation"]);
  });
});

describe("TranscodeCaptureCarry - an input it cannot read", () => {

  // A reading of a box that throws, which each row puts in place of the carry's own, and the error it throws.
  const unreadable = new RangeError("The box ends past the bytes it was read from.");
  const throwing = (): never => { throw unreadable; };

  // Bytes of an output whose every read throws that error, standing in for a reader's own defect, since the readers answer null for malformed bytes.
  const unreadableBytes = new Proxy(Buffer.alloc(0), { get: throwing });

  // A carry over the capture-time rows' input with a copied output, and each time it asks, as the arguments it was asked with.
  const askingCarry = (): { asked: unknown[][]; carry: TranscodeCaptureCarry } => {

    const asked: unknown[][] = [];

    return { asked, carry: new TranscodeCaptureCarry({ input: INPUT_TRACK, inputFps: 30, onStandDown: (...args): void => void asked.push(args),
      rules: [{ kind: "copy" }] }) };
  };

  test("stands down and warns at once with the error, though the input has stated no capture time", (t) => {

    const { asked, carry } = askingCarry();

    t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox", throwing);
    feed(carry, inputFragment(START, [ 0, 0, 0 ]));

    assert.deepEqual(asked, [[ "unreadable-input", unreadable ]]);
  });

  test("warns with the error when the input has stated a capture time, and dates nothing after the throw where it dated a segment before", (t) => {

    const { asked, carry } = askingCarry();

    feed(carry, captureBox(START, BASE_NTP), inputFragment(START, [ 0, 0, 0 ]));
    carry.readOutputInit(0, outputInit(90000));

    // The opening segment carries no box, and the one after it is dated.
    assert.equal(datedAs(carry.date(0, outputSegment(0n))), null);
    assert.equal(pointOf(carry.date(0, outputSegment(3000n))), START + 3000n);

    t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox", throwing);
    feed(carry, captureBox(START + 3000n, BASE_NTP + NTP_SECOND));

    assert.deepEqual(asked, [[ "unreadable-input", unreadable ]]);
    assert.equal(datedAs(carry.date(0, outputSegment(6000n))), null);
  });

  test("reads no later chunk once a fragment header split across chunks throws, so the pieces it held are never read as a box", (t) => {

    const { asked, carry } = askingCarry();

    // The reading throws an error of another kind than the other rows', since the carry stands down for whatever a reading throws.
    const fault = new TypeError("The reader read a field the box does not hold.");
    const readInputBox = t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox", (): never => { throw fault; });
    const header = inputFragment(START, [ 0, 0, 0 ]);

    // The fragment header arrives split across chunks and throws once the chunk that completes it is read, and the chunks after it hold boxes the carry would
    // otherwise read.
    feed(carry, header.subarray(0, 20), header.subarray(20), captureBox(START, BASE_NTP), inputFragment(START + 9000n, [ 0, 0, 0 ]));

    assert.equal(readInputBox.mock.callCount(), 1);
    assert.deepEqual(asked, [[ "unreadable-input", fault ]]);
  });

  test("an output's initialization segment that throws as it is read stands the carry down at once with the error, though no capture time was stated", () => {

    const { asked, carry } = askingCarry();

    feed(carry, inputFragment(START, [ 0, 0, 0 ]));
    carry.readOutputInit(0, unreadableBytes);

    assert.deepEqual(asked, [[ "unreadable-output", unreadable ]]);

    // A capture time stated later and a readable initialization segment change nothing: the segment a carry still standing would date carries no box, and the
    // carry is not asked again.
    feed(carry, captureBox(START, BASE_NTP));
    carry.readOutputInit(0, outputInit(90000));

    assert.equal(datedAs(carry.date(0, outputSegment(0n))), null);
    assert.equal(datedAs(carry.date(0, outputSegment(3000n))), null);
    assert.equal(asked.length, 1);
  });

  test("an output's segment that throws as it is dated is handed on as it is, standing the carry down at once with the error", () => {

    const { asked, carry } = askingCarry();

    feed(carry, captureBox(START, BASE_NTP), inputFragment(START, [ 0, 0, 0 ]));
    carry.readOutputInit(0, outputInit(90000));

    // The opening segment carries no box, and the one after it is dated, so the carry is dating when the throw comes.
    assert.equal(datedAs(carry.date(0, outputSegment(0n))), null);
    assert.equal(pointOf(carry.date(0, outputSegment(3000n))), START + 3000n);

    assert.equal(carry.date(0, unreadableBytes), unreadableBytes, "the segment is handed on as the very bytes it came as");
    assert.deepEqual(asked, [[ "unreadable-output", unreadable ]]);
    assert.equal(datedAs(carry.date(0, outputSegment(6000n))), null);
  });

  test("keeps the reason it first stood down for, unwarned while no capture time was stated, and the throw names it with the error", (t) => {

    const { asked, carry } = askingCarry();

    // A frame that presents before the first stands the carry down while the input has stated no capture time, so nothing is warned of yet.
    feed(carry, inputFragment(START, [ 6000, 0, 0, 0 ]));

    assert.deepEqual(asked, []);

    t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox", throwing);
    feed(carry, captureBox(START, BASE_NTP));

    assert.deepEqual(asked, [[ "early-presentation", unreadable ]]);
  });
});

// A stand-in that writes its outputs once its input ends, so the carry has read every input box before it dates a segment, then exits cleanly.
const WRITES_AT_END = "process.stdin.resume(); process.stdin.on(\"end\", () => { writeOutputs(); setTimeout(() => process.exit(0), 50); });";

// The capture-time rows' reordered input over a stand-in: its first capture time stated at the start, then frames presenting at 3000, 12000, 6000 and 9000 ticks.
const REORDERED_INPUT = [ captureBox(START, BASE_NTP), inputFragment(START, [ 3000, 9000, 0, 0 ]) ];

// An output's bytes over a stand-in: its initialization segment at `timescale`, any segments a row puts first, then a segment for each presentation time given.
function carriedOutput(timescale: number, times: readonly bigint[], first: readonly Buffer[] = []): Buffer {

  return Buffer.concat([ outputInit(timescale), ...first, ...times.map(outputSegment) ]);
}

// What each output of a same-rate encode at 15360 ticks a second and a re-timed one at 15 frames a second writes over a stand-in, the first opening on a segment
// of sound alone.
const ENCODED_OUTPUTS = [ carriedOutput(15360, [ 0n, 512n, 1024n ], [makeFragment({ samples: [{ duration: 1, size: 4 }], trackId: 2 })]),
  carriedOutput(15360, [ 0n, 1024n, 2048n ]) ];

// The points the reordered input dates those outputs at.
const ENCODED_POINTS = [ [ null, null, START + 6000n, START + 9000n ], [ null, START + 10500n, START + 16500n ] ];

// What a carried run varies: a hook handed each chunk once it is written, the source's initialization segment, the log, and the targets.
interface CarriedRun {

  afterWrite?: (chunk: Buffer) => void;
  initSegment?: Buffer;
  log?: CapturingLog;
  targets?: readonly TranscodeTarget[];
}

// Run a stand-in transcode for a row over input chunks, each written in turn and handed to `afterWrite` once written, then the input ended, answering each output's
// media segments once the process has ended.
async function runCarried(row: AbortSignal, input: readonly Buffer[], outputs: readonly Buffer[],
  { afterWrite, initSegment = H264_INIT, log, targets = [ SMALL, HALF ] }: CarriedRun = {}): Promise<Buffer[][]> {

  await using proc = new FfmpegTranscodeProcess(makeOptions(undefined, { log }), standInInit(row, standIn(WRITES_AT_END, outputs), targets, { initSegment }));

  const readers = proc.outputs.map(async (output) => (await Array.fromAsync(output.stream())).filter(({ kind }) => kind === "media").map(({ bytes }) => bytes));

  for(const chunk of input) {

    // eslint-disable-next-line no-await-in-loop
    await new Promise<void>((resolve) => proc.stdin.write(chunk, () => resolve()));
    afterWrite?.(chunk);
  }

  proc.stdin.end();

  // The readers are awaited inside the process's scope, which disposes of the process as it closes.
  const segments = await Promise.all(readers);

  return segments;
}

// Each output's segments as the points they were carried to, `null` for a segment that carries no capture-time box.
function pointsIn(outputs: readonly (readonly Buffer[])[]): Nullable<bigint>[][] {

  return outputs.map((segments) => segments.map((segment) => pointOf(segment)));
}

// Split bytes into pieces of `size`, so every box among them arrives across chunks.
function pieces(bytes: Buffer, size: number): Buffer[] {

  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));
}

describe("FfmpegTranscodeProcess - capture times", () => {

  test("reads capture times split across chunks, and dates each segment it can, the anchor's among them, but none without video or with the first frame", async (t) => {

    assert.deepEqual(pointsIn(await runCarried(t.signal, pieces(Buffer.concat(REORDERED_INPUT), 7), ENCODED_OUTPUTS)), ENCODED_POINTS);
  });

  test("writes no box in front of any segment of a source that states no capture time", async (t) => {

    assert.deepEqual(pointsIn(await runCarried(t.signal, REORDERED_INPUT.slice(1), ENCODED_OUTPUTS)), [ [ null, null, null, null ], [ null, null, null ] ]);
  });

  test("writes no box in front of a segment before its output can be anchored, while an output the held samples anchor is dated", async (t) => {

    // The input states one frame, so the same-rate output has no second frame in presentation order to anchor on, and the re-timed one needs only the first.
    const outputs = await runCarried(t.signal, [ captureBox(START, BASE_NTP), inputFragment(START) ], ENCODED_OUTPUTS);

    assert.deepEqual(pointsIn(outputs), [ [ null, null, null, null ], [ null, START + 7500n, START + 13500n ] ]);
  });

  test("refuses a capture-time box larger than one can be", async (t) => {

    // A box of the capture-time type whose fields would state a far later time if it were read, padded past the size a capture-time box can be.
    const oversized = makeBox("prft", Buffer.concat([ captureBox(START + 3000n, BASE_NTP + (100n * NTP_SECOND)).subarray(8), Buffer.alloc(16) ]));

    assert.deepEqual(pointsIn(await runCarried(t.signal, [ ...REORDERED_INPUT, oversized ], ENCODED_OUTPUTS)), ENCODED_POINTS);
  });

  test("reads no fragment header once it holds the input samples the anchors read", async (t) => {

    const readInputBox = t.mock.method(TranscodeCaptureCarry.prototype, "readInputBox");

    await runCarried(t.signal, Array.from({ length: 30 }, (_, index) => inputFragment(START + BigInt(index * FRAME))), []);

    // The carry holds eighteen input samples, which covers the deepest reordering H.264 or HEVC allows.
    assert.equal(readInputBox.mock.calls.filter(({ arguments: [parsed] }) => parsed.type === BOX_TYPE_MOOF).length, 18);
  });

  test("a chunk overwritten once the boxes it completes have been read leaves the held times unchanged", async (t) => {

    const input = REORDERED_INPUT.map((bytes) => Buffer.from(bytes));

    assert.deepEqual(pointsIn(await runCarried(t.signal, input, ENCODED_OUTPUTS, { afterWrite: (chunk): void => void chunk.fill(0) })), ENCODED_POINTS);
  });

  test("an output nobody reads is still anchored, so a reader that attaches late finds its next segment dated", async (t) => {

    const input = Buffer.concat(REORDERED_INPUT);

    // The stand-in writes each output once the input has reached it, and a later segment of the re-timed output each time its input stirs after that.
    await using proc = new ExposedTranscodeProcess(makeOptions(), standInInit(t.signal, standIn("let total = 0; let wrote = false; " +
      "process.stdin.on(\"data\", (chunk) => { total += chunk.length; if(wrote) { writeSync(3, later[0]); return; } if(total >= " +
      (H264_INIT.length + input.length).toString() + ") { wrote = true; writeOutputs(); } }); " + IDLE, ENCODED_OUTPUTS, [outputSegment(3072n)])));

    proc.stdin.write(input);
    await proc.outputInit(1);
    await settle();

    const reader = expectAt(proc.outputs, 1, "the re-timed output").stream();

    proc.stdin.write(makeBox("free"));

    const init = await reader.next();
    const media = await reader.next();

    assert.equal(init.done ? "done" : init.value.kind, "init");
    assert.equal(media.done ? null : pointOf(media.value.bytes), START + 22500n);

    await reader.return(undefined);
  });
});

describe("FfmpegTranscodeProcess - the capture-time carry stands down", () => {

  // A source in HEVC, so its first target is copied and its second encoded at its rate, and what each output writes over a stand-in.
  const targets = [ FULL, SMALL ];
  const outputs = [ carriedOutput(90000, [ 0n, 3000n, 6000n ]), carriedOutput(15360, [ 0n, 512n, 1024n ]) ];

  // An input fragment for each reason the carry stands down: a frame presenting before the first, a later frame whose duration is stated nowhere the reader reads,
  // and a fragment header past the ceiling.
  const cases: { fragment: Buffer; reason: TranscodeStandDownReason }[] = [

    { fragment: inputFragment(START, [ 6000, 0, 0, 0 ]), reason: "early-presentation" },
    { fragment: makeFragment({ decodeTime: START, run: { includeSize: true, useFirstSampleFlags: true }, samples: [ { size: 4 }, { size: 4 } ], trackId: 1 }),
      reason: "unstated-duration" },
    { fragment: makeFragment({ decodeTime: START, samples: Array.from({ length: 9000 }, () => ({ duration: FRAME, size: 0 })), trackId: 1 }),
      reason: "fragment-header-past-ceiling" }
  ];

  // A fragment of ordinary frames long after the one that stands the carry down, which a carry that went on reading would anchor the copied output on.
  const later = inputFragment(START + 30000000n, [ 0, 0 ]);

  for(const { fragment, reason } of cases) {

    test("dates no output, the copied one among them, and warns once for the process: " + reason, async (t) => {

      const log = capturingLog();
      const dated = await runCarried(t.signal, [ captureBox(START, BASE_NTP), fragment, later, captureBox(START + 3000n, BASE_NTP) ], outputs, { initSegment: HEVC_INIT,
        log, targets });

      assert.deepEqual(pointsIn(dated), [ [ null, null, null ], [ null, null, null ] ]);
      assert.deepEqual(log.entries.filter(({ level }) => level === "warn").map(({ params }) => params[1]), [{ reason }]);
    });

    test("warns of nothing from a source that states no capture time: " + reason, async (t) => {

      const log = capturingLog();

      await runCarried(t.signal, [ fragment, later ], outputs, { initSegment: HEVC_INIT, log, targets });

      assert.equal(log.entries.filter(({ level }) => level === "warn").length, 0);
    });
  }
});

// The stages a parity row brings each subject to, the stages the livestream's parity rows use.
type TranscodeStage = "initAndSegmentQueued" | "sourceEndsAfterSegments" | "sourceEndsBeforeInit" | "spawned";

// A subject under a parity row: the process, and each output's items as a reader attached at the start receives them, its stream's end settling `done`. Disposing
// of it disposes of the process.
interface TranscodeUnderTest extends AsyncDisposable {

  readonly proc: TranscodeProcess;
  readonly tapes: readonly { readonly done: Promise<string[]>; readonly items: string[] }[];
}

// Bring a subject to a stage, its lifetime composed with `signal` and each reader's stream ended by `readerSignal`.
type StartTranscode = (stage: TranscodeStage, signal: AbortSignal, readerSignal?: AbortSignal) => Promise<TranscodeUnderTest>;

// Attach a reader to each output of a process, at once, recording what each receives.
function tapesOf(proc: TranscodeProcess, signal?: AbortSignal): TranscodeUnderTest["tapes"] {

  return proc.outputs.map((output) => {

    const items: string[] = [];
    const stream = output.stream({ signal });
    const done = (async (): Promise<string[]> => {

      for await(const segment of stream) {

        items.push(item(segment));
      }

      return items;
    })();

    return { done, items };
  });
}

// The stand-in that brings the real process to a stage, writing to standard output and a further pipe. A source that ends before any output is a child that exits
// with status 0 before it writes anything.
function transcodeStageScript(stage: TranscodeStage): string[] {

  switch(stage) {

    case "initAndSegmentQueued":

      return standIn("writeOutputs(); " + IDLE, [ Buffer.concat(outputBoxes(0)), Buffer.concat(outputBoxes(1)) ]);

    case "sourceEndsAfterSegments":

      return standIn("writeOutputs(); setTimeout(() => process.exit(0), 50);", [ Buffer.concat(outputBoxes(0, 2)), Buffer.concat(outputBoxes(1, 2)) ]);

    case "sourceEndsBeforeInit":

      return [ "-e", "process.exit(0);" ];

    case "spawned":

      return standIn(IDLE);
  }
}

// The real subject: a process the production factory built over a stand-in for a row, carrying no capture-time box, since the double writes none.
async function startRealTranscode(row: AbortSignal, stage: TranscodeStage, signal: AbortSignal, readerSignal?: AbortSignal): Promise<TranscodeUnderTest> {

  const proc = transcodeProcessFactory.create(makeOptions(), standInInit(row, transcodeStageScript(stage), undefined, { signal }));

  assert.ok(proc instanceof FfmpegTranscodeProcess, "the production factory must build an FfmpegTranscodeProcess");

  const tapes = tapesOf(proc, readerSignal);

  if(stage === "initAndSegmentQueued") {

    await waitUntil(() => tapes.every(({ items }) => items.length === 2), { description: "each output's segments to reach its reader", timeoutMs: 5000 });
  }

  return { [Symbol.asyncDispose]: async (): Promise<void> => proc[Symbol.asyncDispose](), proc, tapes };
}

// The double subject: a process TestTranscodeProcessFactory built for a row over the scenario's signal, driven to the stage the real stand-in reaches on its own.
async function startDoubleTranscode(row: AbortSignal, stage: TranscodeStage, signal: AbortSignal, readerSignal?: AbortSignal): Promise<TranscodeUnderTest> {

  const factory = new TestTranscodeProcessFactory();

  factory.create(makeOptions(), standInInit(row, standIn(IDLE), undefined, { signal }));

  const proc = expectAt(factory.createCalls, 0, "the process the factory built").process;
  const tapes = tapesOf(proc, readerSignal);
  const media = Buffer.concat([ box("moof"), box("mdat") ]);
  const fed = (stage === "initAndSegmentQueued") ? 1 : ((stage === "sourceEndsAfterSegments") ? 2 : 0);

  for(const output of (fed > 0) ? [ 0, 1 ] : []) {

    proc.resolveInit(output, Buffer.concat([ box("ftyp"), box("moov") ]));

    for(let count = 0; count < fed; count++) {

      proc.feed(output, media);
    }
  }

  if((stage === "sourceEndsAfterSegments") || (stage === "sourceEndsBeforeInit")) {

    proc.end();
  }

  await settle();

  return { [Symbol.asyncDispose]: async (): Promise<void> => proc[Symbol.asyncDispose](), proc, tapes };
}

// Run a row's scenario against the real process and the double, holding each to the same expected value, each subject built for the row as every stand-in row's
// process is.
async function assertEachTranscode<T>(row: AbortSignal, expected: T, scenario: (start: StartTranscode) => Promise<T>): Promise<void> {

  await assertEachSubject({ double: startDoubleTranscode.bind(undefined, row), real: startRealTranscode.bind(undefined, row) }, expected, scenario);
}

// Each reader's items once its stream has ended.
async function tapesDone(under: TranscodeUnderTest): Promise<string[][]> {

  return Promise.all(under.tapes.map(async ({ done }) => done));
}

describe("TranscodeProcess - the real process and TestTranscodeProcess agree on the lifecycle", () => {

  const INIT = "init ftyp+moov";
  const MEDIA = "media moof+mdat";

  test("the signal passed in the init ends the process with its reason, and each reader hands over what it was given and returns", async (t) => {

    await assertEachTranscode(t.signal, { items: [ [ INIT, MEDIA ], [ INIT, MEDIA ] ], lifetime: "replaced" }, async (start) => {

      const controller = new AbortController();

      await using under = await start("initAndSegmentQueued", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { items: await tapesDone(under), lifetime: lifetimeState(under.proc.signal) };
    });
  });

  test("the source ending after its segments ends each reader after the last of them, and the lifetime ends closed", async (t) => {

    await assertEachTranscode(t.signal, { items: [ [ INIT, MEDIA, MEDIA ], [ INIT, MEDIA, MEDIA ] ], lifetime: "closed" }, async (start) => {

      await using under = await start("sourceEndsAfterSegments", new AbortController().signal);

      const items = await tapesDone(under);

      // An output's end comes with FFmpeg closing its pipe, and the process's own end with its exit.
      await waitUntil(() => under.proc.signal.aborted, { description: "the process to end", timeoutMs: 5000 });

      return { items, lifetime: lifetimeState(under.proc.signal) };
    });
  });

  test("the source ending before any output ends each reader with nothing, and the lifetime ends closed", async (t) => {

    await assertEachTranscode(t.signal, { items: [ [], [] ], lifetime: "closed" }, async (start) => {

      await using under = await start("sourceEndsBeforeInit", new AbortController().signal);

      const items = await tapesDone(under);

      // An output's end comes with FFmpeg closing its pipe, and the process's own end with its exit.
      await waitUntil(() => under.proc.signal.aborted, { description: "the process to end", timeoutMs: 5000 });

      return { items, lifetime: lifetimeState(under.proc.signal) };
    });
  });

  test("a reader's own signal ends that reader alone, and the process lives on until its own signal ends it", async (t) => {

    await assertEachTranscode(t.signal, { afterReaders: "live", items: [ [], [] ], lifetime: "replaced" }, async (start) => {

      const controller = new AbortController();
      const readers = new AbortController();

      await using under = await start("spawned", controller.signal, readers.signal);

      readers.abort();

      const items = await tapesDone(under);
      const afterReaders = lifetimeState(under.proc.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { afterReaders, items, lifetime: lifetimeState(under.proc.signal) };
    });
  });

  test("dispose ends the process with the shutdown reason, settles, and is safe to repeat", async (t) => {

    await assertEachTranscode(t.signal, { lifetime: "shutdown", repeat: "resolved" }, async (start) => {

      const under = await start("spawned", new AbortController().signal);

      await under.proc[Symbol.asyncDispose]();

      const repeat = await under.proc[Symbol.asyncDispose]().then(() => "resolved");

      return { lifetime: lifetimeState(under.proc.signal), repeat };
    });
  });

  test("a write after the lifetime has ended is rejected by a BackpressureWriter as a closed stream", async (t) => {

    await assertEachTranscode(t.signal, { write: "BackpressureClosedStreamError" }, async (start) => {

      const controller = new AbortController();

      await using under = await start("spawned", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));
      await settle();

      const writer = new BackpressureWriter(() => under.proc.stdin);
      const write = await writer.write(Buffer.from("late")).then(() => "resolved", (error: unknown) => (error instanceof BackpressureClosedStreamError) ?
        "BackpressureClosedStreamError" : String(error));

      return { write };
    });
  });
});

// What an end-to-end row's source is made of: its fMP4 initialization segment, each fragment as the plugin writes it with a capture-time box ahead of any that
// holds video, and the presentation time of each of its video samples, in presentation order.
interface EndToEndSource {

  readonly fragments: readonly Buffer[];
  readonly initSegment: Buffer;
  readonly times: readonly bigint[];
}

// How a row shapes its end-to-end source: whether it carries sound, its video's times in 90 kHz ticks as an FFmpeg expression, and its video encoder's arguments.
interface EndToEndSourceInit {

  audio?: boolean;
  timing?: string;
  video: readonly string[];
}

// The NTP time an end-to-end source states for a presentation time on its 90 kHz video track: a fixed epoch plus the time itself, the truth each row holds an
// output to.
function ntpAt(time: bigint): bigint {

  return BASE_NTP + ((time * NTP_SECOND) / 90000n);
}

/* Build an end-to-end source with a real FFmpeg: its test pattern at 320 by 180 and 30 frames a second for two seconds, its video on a 90 kHz timescale at the times
 * `timing` sets in ticks, with AAC beside it unless a row asks for none, fragmented every 100 ms as a camera's stream is. A capture-time box is then written ahead of
 * each fragment that holds video, naming its first sample's presentation time, so every capture time follows from `ntpAt`.
 */
async function makeEndToEndSource(row: AbortSignal, ffmpeg: string, { audio = true, timing = "PTS", video }: EndToEndSourceInit): Promise<EndToEndSource> {

  const { stdout } = await execFileAsync(ffmpeg, [ "-hide_banner", "-nostats", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30",
    ...(audio ? [ "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000" ] : []), "-t", "2", "-filter_complex", "[0:v]settb=1/90000,setpts='" + timing + "'[v]",
    "-map", "[v]", ...(audio ? [ "-map", "1:a", "-c:a", "aac", "-b:a", "32k" ] : []), ...video, "-pix_fmt", "yuv420p", "-g", "30", "-fps_mode", "passthrough",
    "-enc_time_base:v", "1:90000", "-video_track_timescale", "90000", "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
    "-frag_duration", "100000", "-f", "mp4", "pipe:1" ], { encoding: "buffer", maxBuffer: 1 << 26, signal: row });
  const boxes = [...new Mp4BoxParser().consume(stdout)];
  const firstMoof = boxes.findIndex(({ type }) => type === BOX_TYPE_MOOF);
  const initSegment = Buffer.concat(boxes.slice(0, firstMoof).map(({ bytes }) => bytes));
  const track = findVideoTrack(initSegment);
  const fragments: Buffer[] = [];
  const times: bigint[] = [];

  assert.ok(track, "the source has a video track");

  for(let index = firstMoof; index < boxes.length; index += 2) {

    const moof = expectAt(boxes, index, "a fragment's moof").bytes;
    const samples = readVideoSampleTimes(moof, track) ?? [];
    const first = samples[0];

    times.push(...samples.map(({ presentationTime }) => presentationTime));
    fragments.push(Buffer.concat([ ...(first ? [captureBox(first.presentationTime, ntpAt(first.presentationTime))] : []), moof,
      expectAt(boxes, index + 1, "a fragment's mdat").bytes ]));
  }

  return { fragments, initSegment, times: times.toSorted((a, b) => ((a < b) ? -1 : ((a > b) ? 1 : 0))) };
}

// One output of an end-to-end run: its initialization segment and its media segments.
interface EndToEndOutput {

  readonly init: Buffer;
  readonly media: Buffer[];
}

// Run a real transcoding process over a source, writing each fragment under backpressure, and answer each output. The process takes the row's own signal, as every
// FFmpeg run of these rows does, so a row the runner abandons ends its FFmpeg and its file exits.
async function transcodeEndToEnd(row: AbortSignal, options: FfmpegOptions, source: EndToEndSource, targets: readonly TranscodeTarget[]): Promise<EndToEndOutput[]> {

  await using proc = new FfmpegTranscodeProcess(options, { hardwareDecoding: false, hardwareTranscoding: false, initSegment: source.initSegment, inputFps: 30,
    signal: row, targets });

  const readers = proc.outputs.map(async (output) => Array.fromAsync(output.stream()));
  const writer = new BackpressureWriter(() => proc.stdin, { signal: proc.signal });

  for(const fragment of source.fragments) {

    // eslint-disable-next-line no-await-in-loop
    await writer.write(fragment);
  }

  proc.stdin.end();

  const segments = await Promise.all(readers);

  // An output's end comes with FFmpeg closing its pipe, and the process's own end with its exit.
  await waitUntil(() => proc.signal.aborted, { description: "FFmpeg to exit", timeoutMs: 10000 });

  const outputs = segments.map((each) => ({

    init: each.find(({ kind }) => kind === "init")?.bytes ?? Buffer.alloc(0),
    media: each.filter(({ kind }) => kind === "media").map(({ bytes }) => bytes)
  }));

  assert.equal(lifetimeState(proc.signal), "closed", "FFmpeg finishes its input and exits on its own");

  return outputs;
}

// What ffprobe reads of an output's streams.
interface ProbedStream {

  readonly codec_name: string;
  readonly codec_tag_string: string;
  readonly codec_type: string;
  readonly height?: number;
  readonly pix_fmt?: string;
  readonly profile?: string;
  readonly sample_rate?: string;
  readonly width?: number;
}

/* Read an output back as HomeKit's reader needs it: ffprobe's view of its streams, each fragment's track headers stating default-base-is-moof and no base data
 * offset, its video decode times rising, and the presentation time of each of its video samples, in presentation order, which ffprobe reads alike. Answers the
 * streams and the video times.
 */
async function readBack(row: AbortSignal, scratch: string, name: string, output: EndToEndOutput): Promise<{ streams: ProbedStream[]; times: bigint[] }> {

  const path = join(scratch, name + ".mp4");

  await writeFile(path, Buffer.concat([ output.init, ...output.media ]));

  const { stdout } = await execFileAsync("ffprobe", [ "-v", "error", "-show_entries", "stream=codec_name,codec_tag_string,codec_type,height,pix_fmt,profile," +
    "sample_rate,width", "-of", "json", path ], { signal: row });
  const track = findVideoTrack(output.init);
  const decodeTimes: bigint[] = [];
  const times: bigint[] = [];

  assert.ok(track, name + " has a video track");

  for(const segment of output.media) {

    const moof = findBox(segment, "moof");

    assert.ok(moof, name + "'s media segment holds a fragment header");

    for(let traf = findBox(segment, "traf", moof.offset + 8, moof.offset + moof.size); traf; traf = findBox(segment, "traf", traf.offset + traf.size,
      moof.offset + moof.size)) {

      const tfhd = findBox(segment, "tfhd", traf.offset + 8, traf.offset + traf.size);
      const flags = tfhd ? (segment.readUInt32BE(tfhd.offset + 8) & 0xFFFFFF) : 0;

      assert.equal(flags & TFHD_FLAG_DEFAULT_BASE_IS_MOOF, TFHD_FLAG_DEFAULT_BASE_IS_MOOF, name + " states default-base-is-moof");
      assert.equal(flags & TFHD_FLAG_BASE_DATA_OFFSET, 0, name + " states no base data offset");
    }

    const samples = readVideoSampleTimes(segment, track) ?? [];

    decodeTimes.push(...samples.map(({ decodeTime }) => decodeTime));
    times.push(...samples.map(({ presentationTime }) => presentationTime));
  }

  assert.ok(decodeTimes.every((time, index) => (index === 0) || (time > (decodeTimes[index - 1] ?? time))), name + "'s decode times rise");

  return { streams: (JSON.parse(stdout) as { streams: ProbedStream[] }).streams, times: times.toSorted((a, b) => ((a < b) ? -1 : ((a > b) ? 1 : 0))) };
}

// Hold an output's streams to its target: HEVC Main in hvc1 at 8 bits and the size asked, and Opus at 48 kHz when it carries sound.
function assertOutputStreams(name: string, streams: readonly ProbedStream[], size: { height: number; width: number }, opus: boolean): void {

  const video = streams.find(({ codec_type: type }) => type === "video");
  const audio = streams.find(({ codec_type: type }) => type === "audio");

  assert.deepEqual(video && { codec: video.codec_name, height: video.height, pixels: video.pix_fmt, profile: video.profile, tag: video.codec_tag_string,
    width: video.width }, { codec: "hevc", height: size.height, pixels: "yuv420p", profile: "Main", tag: "hvc1", width: size.width }, name + "'s video");
  assert.deepEqual(audio && { codec: audio.codec_name, rate: audio.sample_rate }, opus ? { codec: "opus", rate: "48000" } : undefined, name + "'s sound");
}

// Each dated segment of an output as its capture time's distance from the truth, in NTP units, the truth being the capture time of the input frame `shownAt` names
// for the output frame the segment opens with, found by its place among the output's frames in presentation order.
function captureErrors(output: EndToEndOutput, outputTimes: readonly bigint[], shownAt: (index: number) => bigint): bigint[] {

  const track = findVideoTrack(output.init);

  return output.media.flatMap((segment) => {

    const dated = datedAs(segment);
    const first = track ? readVideoSampleTimes(segment.subarray(dated ? segment.readUInt32BE(0) : 0), track, 1)?.[0] : undefined;

    if(!dated || !first) {

      return [];
    }

    assert.equal(dated.mediaTime, first.presentationTime, "a box names the presentation time of its segment's first video sample");

    return [dated.ntpTime - ntpAt(shownAt(outputTimes.indexOf(first.presentationTime)))];
  });
}

// The input frame FFmpeg's fps filter shows at each of its output frames, read from a second FFmpeg run over the same source and matched to the source's frames by
// each decoded frame's checksum, as each frame's place among the source's frames in presentation order.
async function framesShownByFps(row: AbortSignal, ffmpeg: string, source: EndToEndSource, fps: number): Promise<number[]> {

  const run = spawn(ffmpeg, [ "-hide_banner", "-probesize", "1024", "-f", "mp4", "-i", "pipe:0", "-filter_complex", "[0:v]showinfo=checksum=1,fps=" + fps.toString() +
    ",showinfo=checksum=1[o]", "-map", "[o]", "-f", "null", "-" ], { signal: row });
  const stderr: Buffer[] = [];

  run.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  run.stdin.end(Buffer.concat([ source.initSegment, ...source.fragments ]));
  await once(run, "close");

  const lines = Buffer.concat(stderr).toString().split("\n").filter((line) => line.includes("Parsed_showinfo") && line.includes(" n:"));
  const checksum = (line: string): string => / checksum:([0-9A-F]+)/u.exec(line)?.[1] ?? "";
  const inputs = lines.filter((line) => line.includes("Parsed_showinfo_0")).map(checksum);

  return lines.filter((line) => line.includes("Parsed_showinfo_2")).map((line) => inputs.indexOf(checksum(line)));
}

describe("FfmpegTranscodeProcess - end to end over a real FFmpeg", { skip: !ffmpegIntegrationEnabled }, () => {

  let codecs: FfmpegCodecs;
  let options: FfmpegOptions;

  before(async () => {

    const probed = await FfmpegCodecs.probe({ log: silentLog() });

    assert.ok(probed, "FfmpegCodecs.probe() must succeed for the end-to-end suite to run");

    codecs = probed;
    options = new FfmpegOptions({ codecSupport: codecs, hardwareDecoding: false, hardwareTranscoding: false, log: silentLog(), name: (): string => "test-camera" });
  });

  // A tick of the input's timescale and of an output's, in NTP units, which is what a copied or same-rate output's capture times may be off by.
  const tick = (timescale: number): bigint => (NTP_SECOND / BigInt(timescale)) + 1n;

  // Hold a copied or same-rate output's capture times to the truth, its frames matched to the source's by index, within a tick of each timescale.
  const assertExact = (name: string, output: EndToEndOutput, outputTimes: readonly bigint[], source: EndToEndSource): void => {

    const errors = captureErrors(output, outputTimes, (index) => source.times[index] ?? -1n);
    const bound = tick(90000) + tick(findVideoTrack(output.init)?.timescale ?? 1);

    assert.ok(errors.length > (output.media.length / 2), name + " dates most of its segments - " + errors.length.toString() + " of " + output.media.length.toString());
    assert.ok(errors.every((error) => (error <= bound) && (error >= -bound)), name + "'s capture times are within a tick - " + errors.join(", "));
  };

  /* Hold a reduced-rate output's capture times to the frame the fps filter shows, within half an output frame plus half an input frame, widened by the source's own
   * uneven start. FFmpeg's muxer moves a source's first frame to time zero when its sound starts first, so such a source's first frame gap is off its rate by the
   * sound's lead, which the stated bound counts in.
   */
  const assertReduced = async (row: AbortSignal, name: string, output: EndToEndOutput, outputTimes: readonly bigint[], source: EndToEndSource, fps: number):
    Promise<void> => {

    const shown = await framesShownByFps(row, codecs.ffmpegExec, source, fps);
    const errors = captureErrors(output, outputTimes, (index) => source.times[shown[index] ?? -1] ?? -1n);
    const uneven = Math.abs(Number((source.times[1] ?? 0n) - (source.times[0] ?? 0n)) - FRAME) / 90000;
    const bound = BigInt(Math.ceil(((0.5 / fps) + (0.5 / 30) + uneven) * Number(NTP_SECOND))) + tick(90000) + tick(findVideoTrack(output.init)?.timescale ?? 1);

    assert.ok(errors.length > (output.media.length / 2), name + " dates most of its segments");
    assert.ok(errors.every((error) => (error <= bound) && (error >= -bound)), name + "'s capture times are within the stated bound - " + errors.join(", "));
  };

  test("an HEVC source into a copied output and encoded ones, one of them at half its rate", async (t) => {

    await using scratch = await makeScratchRoot("hbpu-transcode-");

    const source = await makeEndToEndSource(t.signal, codecs.ffmpegExec, { video: [ "-c:v", "libx265", "-preset", "ultrafast", "-x265-params",
      "log-level=error:bframes=0" ] });
    const outputs = await transcodeEndToEnd(t.signal, options, source, [ FULL, SMALL, HALF ]);
    const [ copied, small, half ] = await Promise.all(outputs.map(async (output, index) => readBack(t.signal, scratch.path, "output" + index.toString(), output)));

    assertOutputStreams("the copied output", copied?.streams ?? [], { height: 180, width: 320 }, true);
    assertOutputStreams("the smaller output", small?.streams ?? [], { height: 144, width: 256 }, false);
    assertOutputStreams("the half-rate output", half?.streams ?? [], { height: 180, width: 320 }, false);
    assertExact("the copied output", expectAt(outputs, 0, "the copy"), copied?.times ?? [], source);
    assertExact("the smaller output", expectAt(outputs, 1, "the smaller output"), small?.times ?? [], source);
    await assertReduced(t.signal, "the half-rate output", expectAt(outputs, 2, "the half-rate output"), half?.times ?? [], source, 15);
  });

  test("an H.264 source into encoded outputs, and the same source with reordered frames", async (t) => {

    await using scratch = await makeScratchRoot("hbpu-transcode-");

    const variants: [ string, string[] ][] = [ [ "in order", [ "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0" ] ],
      [ "reordered", [ "-c:v", "libx264", "-bf", "2" ] ] ];

    for(const [ label, video ] of variants) {

      // eslint-disable-next-line no-await-in-loop
      const source = await makeEndToEndSource(t.signal, codecs.ffmpegExec, { video });
      // eslint-disable-next-line no-await-in-loop
      const outputs = await transcodeEndToEnd(t.signal, options, source, [ FULL, HALF ]);
      // eslint-disable-next-line no-await-in-loop
      const [ full, half ] = await Promise.all(outputs.map(async (output, index) => readBack(t.signal, scratch.path, label + index.toString(), output)));

      assertOutputStreams(label + ", the full output", full?.streams ?? [], { height: 180, width: 320 }, true);
      assertExact(label + ", the full output", expectAt(outputs, 0, "the full output"), full?.times ?? [], source);
      // eslint-disable-next-line no-await-in-loop
      await assertReduced(t.signal, label + ", the half-rate output", expectAt(outputs, 1, "the half-rate output"), half?.times ?? [], source, 15);
    }
  });

  test("a source whose sound starts before its video, into a same-rate output and reduced-rate ones at a rate that divides its own and one that does not", async (t) => {

    await using scratch = await makeScratchRoot("hbpu-transcode-");

    const twelve: TranscodeTarget = { audio: null, video: { ...HALF.video, fps: 12 } };
    const source = await makeEndToEndSource(t.signal, codecs.ffmpegExec, { timing: "PTS+18000", video: [ "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0" ] });
    const outputs = await transcodeEndToEnd(t.signal, options, source, [ FULL, HALF, twelve ]);
    const [ full, half, slower ] = await Promise.all(outputs.map(async (output, index) => readBack(t.signal, scratch.path, "lead" + index.toString(), output)));

    assertExact("the same-rate output", expectAt(outputs, 0, "the same-rate output"), full?.times ?? [], source);
    await assertReduced(t.signal, "the 15 frames a second output", expectAt(outputs, 1, "the 15 frames a second output"), half?.times ?? [], source, 15);
    await assertReduced(t.signal, "the 12 frames a second output", expectAt(outputs, 2, "the 12 frames a second output"), slower?.times ?? [], source, 12);
  });

  test("a source whose frames sit off their rate's grid keeps every frame in a same-rate output, each dated within a tick", async (t) => {

    await using scratch = await makeScratchRoot("hbpu-transcode-");

    // Each frame in turn sits 2 ms early, on its place on the grid, or 2 ms late.
    const source = await makeEndToEndSource(t.signal, codecs.ffmpegExec, { timing: "N*3000+180*(mod(N,3)-1)+180", video: [ "-c:v", "libx264", "-preset",
      "ultrafast", "-bf", "0" ] });
    const outputs = await transcodeEndToEnd(t.signal, options, source, [FULL]);
    const full = await readBack(t.signal, scratch.path, "off-grid", expectAt(outputs, 0, "the output"));

    assert.equal(full.times.length, source.times.length, "every frame of the source is present");
    assertExact("the same-rate output", expectAt(outputs, 0, "the output"), full.times, source);
  });

  test("a source that opens on a long frame gap holds a same-rate software encode to its bitrate", async (t) => {

    const target: TranscodeTarget = { audio: null, video: { bitrate: 300, fps: 30, height: 180, idrInterval: 1, peakBitrate: 450, width: 320 } };

    // Half a second passes between the first frame and the second, and every frame after it comes a frame apart.
    const source = await makeEndToEndSource(t.signal, codecs.ffmpegExec, { audio: false, timing: "if(eq(N,0),0,45000+(N-1)*3000)", video: [ "-c:v", "libx264",
      "-preset", "ultrafast", "-bf", "0", "-b:v", "800k" ] });
    const [output] = await transcodeEndToEnd(t.signal, options, source, [target]);
    const bytes = (output?.media ?? []).reduce((total, segment) => total + segment.length, 0);
    const seconds = Number((source.times.at(-1) ?? 0n) - (source.times[0] ?? 0n)) / 90000;

    assert.ok(bytes < ((2 * 300000 * seconds) / 8), "the output's " + bytes.toString() + " bytes are under twice its target's over " + seconds.toString() + " seconds");
  });
});
