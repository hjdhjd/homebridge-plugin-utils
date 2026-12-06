/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/record.test.ts: Unit tests for FfmpegRecordingProcess and FfmpegLivestreamProcess - composed Mp4SegmentAssembler, init / segment delegation, abort propagation
 * between the process and the assembler, known-HKSV-error friendly teardown message, a plugin's ending callbacks asked ahead of the recording's own, livestream
 * segmentLength wiring, the livestream lifecycle run against the real process and against TestLivestreamProcess, so the double is held to what the real process does,
 * and the fMP4 base's assembler per output.
 */
import { AudioRecordingCodecType, AudioRecordingSamplerate, H264Level, H264Profile, MediaContainerType, VideoCodecType } from "./hap-enums.ts";
import type { FMp4RecordingOptions, FfmpegLivestreamInit, FfmpegRecordingInit, LivestreamProcess } from "./record.ts";
import type { FfmpegEnding, FfmpegEndingVerdict, FfmpegProcessInit } from "./process.ts";
import { FfmpegFMp4Process, FfmpegLivestreamProcess, FfmpegRecordingProcess, livestreamProcessFactory } from "./record.ts";
import type { Mp4Segment, Mp4SegmentAssembler } from "./mp4-assembler.ts";
import { TestLivestreamProcessFactory, capturingLog, expectAt, hardwareDecoderRefusalLine, linesAt, present, settle, waitUntil } from "../testing/index.ts";
import { assertEachSubject, captureUnhandledRejections, lifetimeState, reasonName } from "./process-parity.helpers.ts";
import { describe, mock, test } from "node:test";
import type { CameraRecordingConfiguration } from "homebridge";
import type { CapturingLog } from "../testing/index.ts";
import type { Clock } from "../clock.ts";
import { FfmpegOptions } from "./options.ts";
import { HKSV_TIMEOUT } from "./settings.ts";
import { HbpuAbortError } from "../util.ts";
import { Mp4BoxParser } from "./mp4-parser.ts";
import type { Readable } from "node:stream";
import { TestClock } from "../clock-double.ts";
import type { VideoEncoderOptions } from "./options.ts";
import assert from "node:assert/strict";
import { makeBox } from "./fmp4-builders.ts";
import { makeCodecs } from "./codecs.helpers.ts";

// Minimal FfmpegOptions stand-in. The record subclasses call `options.videoDecoder`, `options.recordEncoder`, and `options.audioEncoder` during command-line
// assembly, so the stub returns trivial placeholder args (empty for videoDecoder, a fixed two-token vector for the encoders) - the exact encoder args do not matter
// here since we never actually invoke a real ffmpeg binary.
function makeOptions(logger: CapturingLog = capturingLog(), clock?: Clock): FfmpegOptions {

  return {

    audioEncoder: (): string[] => [ "-codec:a", "aac" ],
    clock,
    config: {

      codecSupport: makeCodecs({ ffmpegExec: process.execPath, ffmpegVersion: "7.0" }),
      hardwareDecoding: false,
      hardwareTranscoding: false
    },
    debug: false,
    log: logger,
    name: () => "test-camera",
    recordEncoder: (): string[] => [ "-codec:v", "libx264" ],
    videoDecoder: (): string[] => []
  } as unknown as FfmpegOptions;
}

// Minimal HKSV recording configuration. Populates at least the fields FfmpegRecordingProcess reads during command-line assembly: audioCodec.type / .samplerate /
// .audioChannels for audio args, and videoCodec.parameters / .resolution for video args. The remaining fields are inert padding carried for shape completeness.
function makeRecordingConfig(): CameraRecordingConfiguration {

  return {

    audioCodec: {

      audioChannels: 1,
      bitrate: 64,
      samplerate: AudioRecordingSamplerate.KHZ_32,
      type: AudioRecordingCodecType.AAC_ELD
    },
    mediaContainerConfiguration: {

      fragmentLength: 4000,
      type: MediaContainerType.FRAGMENTED_MP4
    },
    prebufferLength: 4000,
    videoCodec: {

      parameters: {

        bitRate: 2000,
        iFrameInterval: 4000,
        level: H264Level.LEVEL3_1,
        profile: H264Profile.MAIN
      },
      resolution: [ 1920, 1080, 30 ],
      type: VideoCodecType.H264
    }
  } as CameraRecordingConfiguration;
}

/* Compile-time shape exercises for the two fMP4 init literals. These never run - the function is never called, and its leading underscore marks it, with its bindings,
 * as a compile-time exercise the typecheck reads - so they add nothing to the runtime totals; TypeScript still type-checks the body during `npm run typecheck`, so a
 * shape regression fails the build here rather than silently at a consuming plugin. The negative cases use `@ts-expect-error`, which fails the build if the error it
 * expects ever stops occurring. Every negative literal supplies `url` so the excess-property rejection is the only error on its line.
 */
const _livestreamInitShapeExercises = (): void => {

  // Recording is the fMP4 mode that transcodes, so a recording literal carries every field describing the transcode.
  const _recordingCarriesTranscodeFields: FfmpegRecordingInit = {

    recording: {

      audioFilters: ["highpass=f=200"],
      hardwareDecoding: true,
      hardwareTranscoding: true,
      transcodeAudio: false,
      videoFilters: ["hflip"]
    },
    recordingConfig: makeRecordingConfig()
  };

  // A livestream copies both streams through, so its literal describes the input and nothing about transcoding.
  const _livestreamCarriesSourceOnly: FfmpegLivestreamInit = { livestream: { url: "rtsp://test/stream" } };

  // @ts-expect-error - audioFilters describes a transcode, which a livestream does not perform.
  const _livestreamAudioFilters: FfmpegLivestreamInit = { livestream: { audioFilters: ["highpass=f=200"], url: "rtsp://test/stream" } };

  // @ts-expect-error - hardwareDecoding describes a transcode, which a livestream does not perform.
  const _livestreamHardwareDecoding: FfmpegLivestreamInit = { livestream: { hardwareDecoding: true, url: "rtsp://test/stream" } };

  // @ts-expect-error - hardwareTranscoding describes a transcode, which a livestream does not perform.
  const _livestreamHardwareTranscoding: FfmpegLivestreamInit = { livestream: { hardwareTranscoding: true, url: "rtsp://test/stream" } };

  // @ts-expect-error - transcodeAudio describes a transcode, which a livestream does not perform.
  const _livestreamTranscodeAudio: FfmpegLivestreamInit = { livestream: { transcodeAudio: false, url: "rtsp://test/stream" } };

  // @ts-expect-error - videoFilters describes a transcode, which a livestream does not perform.
  const _livestreamVideoFilters: FfmpegLivestreamInit = { livestream: { url: "rtsp://test/stream", videoFilters: ["hflip"] } };
};

// String-to-box adapter over the shared `makeBox` fixture. The emission-script builders below construct their boxes from ASCII-string payloads (easier to read
// inline in test source) whereas `makeBox` takes a `Buffer`; this thin wrapper does the conversion so call sites stay readable as `box("ftyp", "isomavc1")` without
// inlining `Buffer.from(...)` at every site.
function box(type: string, payload = ""): Buffer {

  return makeBox(type, Buffer.from(payload));
}

// Serialize a sequence of boxes into a single base64 string that the stand-in script decodes at startup. Keeps the inline source compact and avoids escaping pitfalls
// that come with injecting raw bytes through `-e`.
function encodeBoxSequence(boxes: Buffer[]): string {

  return Buffer.concat(boxes).toString("base64");
}

// Build a stand-in script that writes a line to stderr so the process reads as started, writes a deterministic fMP4 byte sequence to stdout in one write, and exits
// with status 0 after a short settle window whether or not stdin has ended. The sequence is ftyp + moov (init) followed by N moof/mdat pairs (media segments).
function buildFMp4EmissionScript(segmentCount: number): string[] {

  const boxes: Buffer[] = [ box("ftyp", "isomavc1"), box("moov", "metadata") ];

  for(let i = 0; i < segmentCount; i++) {

    boxes.push(box("moof", "fragment" + i.toString()));
    boxes.push(box("mdat", "payload" + i.toString()));
  }

  // Inline the encoded byte sequence directly into the script body. We keep stdin connected (drain to `/dev/null` via no-op handlers) so the recording subclass's
  // `-i pipe:0` stdin write path does not surface EPIPE while the child lives, then exit cleanly after a short settle window.
  const script = "process.stderr.write(\"ready\\n\");" +
    "process.stdout.write(Buffer.from(" + JSON.stringify(encodeBoxSequence(boxes)) + ", \"base64\"));" +
    "process.stdin.on(\"data\", () => {}); process.stdin.on(\"end\", () => {});" +
    "setTimeout(() => process.exit(0), 100);";

  return [ "-e", script ];
}

// Stand-in script that emits ftyp + moov (the full init segment) plus a single moof/mdat pair, then idles forever. Used to exercise the assembler's post-init drain
// behavior without the process exiting out from under it: callers that await getInitSegment and then abort can rely on the child staying alive until they drive
// termination explicitly.
function buildInitOnlyIdleScript(): string[] {

  const boxes: Buffer[] = [

    box("ftyp", "isomavc1"),
    box("moov", "metadata"),
    box("moof", "first"),
    box("mdat", "payload")
  ];

  const script = "process.stderr.write(\"ready\\n\");" +
    "process.stdout.write(Buffer.from(" + JSON.stringify(encodeBoxSequence(boxes)) + ", \"base64\"));" +
    "process.stdin.on(\"data\", () => {}); process.stdin.on(\"end\", () => {});" +
    "setInterval(() => {}, 100000);";

  return [ "-e", script ];
}

// Stand-in script that emits a known-HKSV-error line to stderr, then exits with a non-zero code. It exercises the recording's own `onFailed` answer, which logs a
// friendly user-facing line in place of the canonical stderr dump.
function buildKnownHksvErrorScript(): string[] {

  return [ "-e",
    "process.stderr.write(\"ready\\n\"); process.stderr.write(\"moov atom not found\\n\"); setTimeout(() => process.exit(2), 30);" ];
}

describe("FfmpegRecordingProcess - initialization segment and media segments", () => {

  test("getInitSegment resolves with the concatenated ftyp + moov bytes", async () => {

    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildFMp4EmissionScript(1),
      recordingConfig: makeRecordingConfig()
    });

    const init = await proc.getInitSegment();

    // Init segment must start with the ftyp box header and contain the moov box that followed. The bytes are opaque to us beyond the first box's type code.
    assert.equal(init.readUInt32BE(4), 0x66747970, "init segment must start with the ftyp box");
    assert.ok(init.includes(Buffer.from("moov", "ascii")), "init segment must contain the moov box");
  });

  test("segments() yields each moof/mdat pair as a single Buffer in stream order", async () => {

    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildFMp4EmissionScript(3),
      recordingConfig: makeRecordingConfig()
    });

    const collected: Buffer[] = [];

    for await(const segment of proc.segments()) {

      collected.push(segment);
    }

    assert.equal(collected.length, 3, "exactly three moof/mdat pairs should be yielded");

    for(const segment of collected) {

      // Each yielded segment begins with the moof box header followed by the mdat box within the same buffer.
      assert.equal(segment.readUInt32BE(4), 0x6D6F6F66, "each media segment must start with a moof box");
      assert.ok(segment.includes(Buffer.from("mdat", "ascii")), "each media segment must also carry an mdat box");
    }
  });

  test("stream() yields one init item then a media item per fragment, delegating to the assembler", async () => {

    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildFMp4EmissionScript(2),
      recordingConfig: makeRecordingConfig()
    });

    const kinds: string[] = [];
    const mediaSegments: Buffer[] = [];
    let initBytes: Buffer | undefined;

    for await(const item of proc.stream()) {

      kinds.push(item.kind);

      if(item.kind === "init") {

        initBytes = item.bytes;
      } else {

        mediaSegments.push(item.bytes);
      }
    }

    // One leading init item, then one media item per emitted moof/mdat pair - the kind-tagged view delegated through to the assembler.
    assert.deepEqual(kinds, [ "init", "media", "media" ], "the stream must yield one init item followed by a media item per fragment");
    assert.ok(initBytes, "the init item must have been yielded");
    assert.equal(initBytes.readUInt32BE(4), 0x66747970, "the init item must start with the ftyp box");

    for(const bytes of mediaSegments) {

      assert.equal(bytes.readUInt32BE(4), 0x6D6F6F66, "each media item must start with a moof box");
    }
  });

  test("aborting the process terminates segments() cleanly", async () => {

    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildInitOnlyIdleScript(),
      recordingConfig: makeRecordingConfig()
    });

    // Wait for init so the assembler has resolved and the drain phase is active.
    await proc.getInitSegment();

    const iter = proc.segments()[Symbol.asyncIterator]();

    // Drain the single queued media segment that precedes the idle.
    const first = await iter.next();

    assert.equal(first.done, false);

    proc.abort(new HbpuAbortError("shutdown"));

    const next = await iter.next();

    assert.equal(next.done, true, "generator must terminate after abort rather than hanging on the parked waiter");
  });
});

describe("FfmpegRecordingProcess - abort propagation between assembler and process", () => {

  test("isTimedOut is surfaced through the process signal when the process is aborted with a timeout reason", async () => {

    // This row aborts the process directly with a timeout reason and covers only how isTimedOut derives from the process signal. The watchdog firing on its own is the
    // next row's subject, which drives the full HKSV window on a clock carried on the options, and the assembler-to-process bridge has its own block below.
    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildInitOnlyIdleScript(),
      recordingConfig: makeRecordingConfig()
    });

    await proc.getInitSegment();

    proc.abort(new HbpuAbortError("timeout"));

    await proc.exited;

    assert.equal(proc.isTimedOut, true);
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "timeout" });
  });

  test("a clock carried on the options reaches the assembler's inter-segment window", async () => {

    const clock = new TestClock();

    await using proc = new FfmpegRecordingProcess(makeOptions(capturingLog(), clock), { args: buildInitOnlyIdleScript(),
      recordingConfig: makeRecordingConfig() });

    // This row is the only check on the one line that hands the options clock to the assembler, so it has to be impossible to pass against an unwired recording
    // process: a pending entry on THIS clock can only appear if the assembler's watchdog was armed on it. The script emits its whole burst up front and then idles,
    // so every arm lands before the clock has moved and the window comes due exactly HKSV_TIMEOUT out however many times the drain re-armed.
    await proc.getInitSegment();
    await waitUntil(() => clock.pending > 0, { description: "the assembler arms its inter-segment window on the options clock" });

    clock.advance(HKSV_TIMEOUT - 1);

    assert.equal(proc.aborted, false, "one millisecond short of the HKSV window, nothing has fired");

    clock.advance(1);

    await proc.exited;

    assert.equal(proc.isTimedOut, true, "the full window elapsing on the injected clock aborts the recording");
    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "timeout" });
  });

  test("a recording timeout teardown logs the reap at debug, not warn", async () => {

    const logger = capturingLog();

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildInitOnlyIdleScript(), recordingConfig: makeRecordingConfig() });

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.ok(logger.entries.some((entry) => (entry.level === "debug") && entry.message.includes("inter-segment watchdog window")),
      "the recording timeout teardown reports the reap at debug");
    assert.ok(!logger.entries.some((entry) => (entry.level === "warn") && entry.message.includes("stalled past its watchdog window")),
      "the recording timeout teardown does NOT warn - the recording's own onTimeout answers it");
  });
});

describe("FfmpegRecordingProcess - known HKSV error friendly message", () => {

  test("stderr matching the known-error regex produces the friendly message instead of the canonical dump", async () => {

    const logger = capturingLog();

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), {

      args: buildKnownHksvErrorScript(),
      recordingConfig: makeRecordingConfig()
    });

    await proc.exited.catch(() => { /* Non-zero exit will surface here; the recording's own onFailed answer handles the logging. */ });

    // Friendly message must appear at ERROR level, and the canonical per-stderr-line dump must NOT be emitted for the matched pattern.
    const errorEntries = logger.entries.filter((e) => e.level === "error");

    const hasFriendly = errorEntries.some((entry) => entry.message.includes("issues processing the media stream"));

    assert.equal(hasFriendly, true, "the friendly user-facing message must be emitted at error level when a known HKSV error is present in stderr");

    const hasCanonicalDump = errorEntries.some((entry) => entry.message === "moov atom not found");

    assert.equal(hasCanonicalDump, false, "the canonical stderr dump must be suppressed when the known-error pattern matches");
  });
});

describe("FfmpegRecordingProcess - a plugin's ending callbacks ahead of the recording's own", () => {

  // The recording's own line for a failure its stderr shows to be a known HKSV error.
  const knownErrorLine = "test-camera: FFmpeg ended unexpectedly due to issues processing the media stream. This error can be safely ignored - it will occur " +
    "occasionally.";

  // The recording's own debug line for its inter-segment watchdog's reap.
  const reapLine = "test-camera: the recording's inter-segment watchdog window elapsed with no new segment.";

  test("a plugin's onFailed answering handled over known-error stderr is asked first, and the recording's own line is never logged", async () => {

    const logger = capturingLog();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildKnownHksvErrorScript(), onFailed, recordingConfig: makeRecordingConfig() });

    await proc.exited;

    assert.equal(onFailed.mock.callCount(), 1, "the plugin's onFailed is asked");
    assert.deepEqual(expectAt(onFailed.mock.calls, 0, "the asking").arguments[0].stderrLog, [ "ready", "moov atom not found" ], "with the stderr lines read");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "and its handled ends the asking ahead of the recording's own line");
  });

  test("a plugin's onFailed answering default passes known-error stderr on to the recording's own line", async () => {

    const logger = capturingLog();
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "default");

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildKnownHksvErrorScript(), onFailed, recordingConfig: makeRecordingConfig() });

    await proc.exited;

    assert.equal(onFailed.mock.callCount(), 1, "the plugin's onFailed is asked");
    assert.deepEqual(linesAt(logger.entries, "error"), [knownErrorLine], "and past its default the recording logs its line in place of the dump");
  });

  test("a failure whose stderr matches no known HKSV error keeps the base's dump", async () => {

    const logger = capturingLog();
    const args = [ "-e", "process.stderr.write(\"ready\\n\"); process.stderr.write(\"an invented unmatched failure\\n\"); setTimeout(() => process.exit(2), 30);" ];

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args, recordingConfig: makeRecordingConfig() });

    await proc.exited;

    assert.deepEqual(linesAt(logger.entries, "error"), [ "test-camera: FFmpeg process ended unexpectedly. Reason: exit code 2.",
      "FFmpeg (7.0) command that errored out was: " + process.execPath + " " + args.join(" ") + ".", "ready", "an invented unmatched failure" ],
    "the recording's own answer is default for a failure it does not recognize, so the base's report runs");
  });

  test("a refused GPU decode asks neither the plugin's onFailed nor the recording's own answer, and logs one debug line naming the refusal", async () => {

    const logger = capturingLog();
    const markHardwareDecoderRefusal = mock.fn((): void => undefined);
    const onFailed = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    // The child reports the refusal beside a known HKSV error, so the recording's own answer, were it asked, would log its line at error. Node takes everything
    // after `--` as positional argv, so the child runs its script while the recording sees the GPU-frames argument in its command line.
    const args = [ "-e", "process.stderr.write(" + JSON.stringify(hardwareDecoderRefusalLine + "\nmoov atom not found\n") + "); setTimeout(() => process.exit(2), 30);",
      "--", "-hwaccel_output_format", "videotoolbox_vld" ];

    await using proc = new FfmpegRecordingProcess(Object.assign(makeOptions(logger), { markHardwareDecoderRefusal }),
      { args, onFailed, recordingConfig: makeRecordingConfig() });

    await proc.exited;

    assert.equal(markHardwareDecoderRefusal.mock.callCount(), 1, "the recording reads the refusal and marks its options");
    assert.equal(onFailed.mock.callCount(), 0, "the plugin's onFailed is not asked");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "nor the recording's own answer, whose line would stand at error, and no report runs");
    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line.includes("hardware video decoder")),
      ["test-camera: FFmpeg process ended because the hardware video decoder could not open the stream (exit code 2)."], "one debug line names the refusal");
  });

  test("a plugin's onTimeout answering default reaches the recording's debug line, and nothing warns", async () => {

    const logger = capturingLog();
    const onTimeout = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "default");

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildInitOnlyIdleScript(), onTimeout, recordingConfig: makeRecordingConfig() });

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.equal(onTimeout.mock.callCount(), 1, "the plugin's onTimeout is asked");
    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line === reapLine), [reapLine], "and past its default the recording reports the reap at debug");
    assert.deepEqual(linesAt(logger.entries, "warn"), [], "which handles it, so the base does not warn");
  });

  test("a plugin's onTimeout that throws logs the throw and then the base's warning, and the recording's debug line is never reached", async () => {

    const logger = capturingLog();
    const onTimeout = (): FfmpegEndingVerdict => {

      throw new Error("An invented callback failure.");
    };

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildInitOnlyIdleScript(), onTimeout, recordingConfig: makeRecordingConfig() });

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.deepEqual(linesAt(logger.entries, "error"), ["test-camera: FFmpeg process ended, and its ending callback threw: An invented callback failure."],
      "the throw is logged at error");
    assert.deepEqual(linesAt(logger.entries, "warn"), ["test-camera: FFmpeg process ended: stalled past its watchdog window."], "then the base's own report runs");
    assert.equal(linesAt(logger.entries, "debug").includes(reapLine), false, "and the recording's own answer is skipped with the plugin's");
  });

  test("a recording under a parent already aborted as timed out logs its debug line inside the constructor, with no warning and no throw", async () => {

    const logger = capturingLog();
    const parent = new AbortController();

    parent.abort(new HbpuAbortError("timeout"));

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { args: buildInitOnlyIdleScript(), recordingConfig: makeRecordingConfig(),
      signal: parent.signal });

    assert.deepEqual(linesAt(logger.entries, "debug").filter((line) => line === reapLine), [reapLine],
      "the recording's own answer reads only its constructor's parameters, so it runs inside the base constructor");
    assert.deepEqual(linesAt(logger.entries, "warn"), [], "and handles the timeout");
    assert.deepEqual(linesAt(logger.entries, "error"), [], "without throwing");

    await proc.exited;
  });

  test("a plugin that replaces its init's onTimeout after construction is still asked the one it built the recording with", async () => {

    const logger = capturingLog();
    const built = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");
    const replacement = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");
    const init: FfmpegRecordingInit = { args: buildInitOnlyIdleScript(), onTimeout: built, recordingConfig: makeRecordingConfig() };

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), init);

    init.onTimeout = replacement;

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.deepEqual({ built: built.mock.callCount(), replacement: replacement.mock.callCount() }, { built: 1, replacement: 0 },
      "the recording holds the callbacks its init carried at construction, as the base holds its own");
  });
});

describe("FfmpegRecordingProcess - nested recording init shape", () => {

  test("init.recording fields propagate into the built command line when args override is absent", async () => {

    // Construct without `init.args` so the subclass takes the `buildRecordingCommandLine` path. The stand-in binary (Node via `process.execPath`) receives real FFmpeg
    // arguments, does not understand them, and exits quickly with a non-zero code. That is fine - we are inspecting the command-log output the base class emits at
    // construction, not the process's behavior.
    const logger = capturingLog();

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), {

      recording: { probesize: 2500000, timeshift: 1500 },
      recordingConfig: makeRecordingConfig()
    });

    await proc.exited.catch(() => { /* Stand-in binary exits on seeing ffmpeg args - we are inspecting the logs, not the process. */ });

    // The base class logs the command line at construction with args.join(" ") as the final param. Concatenate every string param across the log entries and verify
    // the probesize / timeshift values the nested `recording` object supplied actually reached the final arg vector.
    const allParams = commandLineArgs(logger);

    assert.ok(allParams.includes("-probesize 2500000"), "init.recording.probesize must propagate to the -probesize arg in the built command line");
    assert.ok(allParams.includes("-ss 1500ms"), "init.recording.timeshift must propagate to the -ss arg in the built command line");
  });
});

describe("FfmpegLivestreamProcess - init segment and media segments", () => {

  test("getInitSegment and segments() delegate to the composed assembler", async () => {

    await using proc = new FfmpegLivestreamProcess(makeOptions(), {

      args: buildFMp4EmissionScript(2),
      livestream: { url: "rtsp://test/stream" }
    });

    const init = await proc.getInitSegment();

    assert.equal(init.readUInt32BE(4), 0x66747970, "init segment must start with the ftyp box");

    const collected: Buffer[] = [];

    for await(const segment of proc.segments()) {

      collected.push(segment);
    }

    assert.equal(collected.length, 2, "livestream should yield the configured number of media segments");
  });

  test("segmentLength is applied at construction as -frag_duration in microseconds", async () => {

    // An `init.args` vector would replace the built command line, so this row passes none: the subclass builds its own from `segmentLength`, and the row reads the full
    // arg vector from the command log the base class emits at construction.
    const logger = capturingLog();

    // No script is passed, so Node, standing in for FFmpeg, receives the built FFmpeg arguments, rejects them, and exits, and no child outlives the row.
    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

      livestream: { url: "rtsp://test/stream" },
      segmentLength: 500
    });

    await proc.exited.catch(() => { /* The stand-in binary exits as soon as Node sees its synthetic args - we are inspecting the logs, not the process. */ });

    // The base class's construction-time command log carries the full arg vector as params[2]. Locate it and verify the -frag_duration value is present in
    // microseconds (500 ms * 1000 = 500000).
    const allParams = commandLineArgs(logger);

    assert.ok(allParams.includes("-frag_duration"), "-frag_duration must be part of the command line built for a livestream");
    assert.ok(allParams.includes("500000"), "segmentLength in ms must be translated to microseconds (500 * 1000 = 500000) in -frag_duration");
  });

  test("a livestream timeout teardown keeps the base warn - the quiet answer is the recording's own, not the shared fMP4 parent's", async () => {

    const logger = capturingLog();

    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

      args: buildInitOnlyIdleScript(),
      livestream: { url: "rtsp://test/stream" }
    });

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.ok(logger.entries.some((entry) => (entry.level === "warn") && entry.message.includes("stalled past its watchdog window")),
      "the livestream sibling keeps the base warn - the quiet answer is the recording's own, not the shared fMP4 parent's");
    assert.ok(!logger.entries.some((entry) => entry.message.includes("inter-segment watchdog window")),
      "the livestream sibling does NOT get the recording's debug line");
  });

  test("a livestream whose onTimeout answers handled logs no warning", async () => {

    const logger = capturingLog();
    const onTimeout = mock.fn((_ending: FfmpegEnding): FfmpegEndingVerdict => "handled");

    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), { args: buildInitOnlyIdleScript(), livestream: { url: "rtsp://test/stream" }, onTimeout });

    await proc.getInitSegment();
    proc.abort(new HbpuAbortError("timeout"));
    await proc.exited;

    assert.equal(onTimeout.mock.callCount(), 1, "the livestream hands its base the plugin's onTimeout");
    assert.deepEqual(linesAt(logger.entries, "warn"), [], "and its handled leaves the base's warning unlogged");
  });
});

// Extract the full FFmpeg arg vector out of a logger that captured the base-class construction-time command log. Returns the flat string of arg fragments joined with
// spaces - tests assert against `.includes(...)` to verify a specific flag / value pair reached the built command line without coupling to ordering decisions the
// command-line builder is free to revisit.
function commandLineArgs(logger: CapturingLog): string {

  const commandLogs = logger.entries.filter((entry) => entry.message.startsWith("FFmpeg command (version:"));

  return commandLogs.flatMap((entry) => entry.params).filter((param) => typeof param === "string").join(" ");
}

// Construct a livestream process with the supplied audioInput shape, await its exit, and return the captured arg vector string. Tests that exercise the
// `buildLivestreamAudioInputArgs` branches share this shape so the single variable across tests is the audioInput configuration itself.
async function livestreamArgsWithAudio(audioInput: unknown, overrides: { enableAudio?: boolean } = {}): Promise<string> {

  const logger = capturingLog();

  await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

    // audioInput arrives typed unknown so each call site can hand this helper a bare string, a partial FMp4AudioInputConfig object, or any other loosely-shaped test
    // value without pre-satisfying the union up front. Casting through never - TypeScript's bottom type, assignable to any position - forces the value into the
    // livestream config's audioInput field without committing it to a specific member of the FMp4AudioInputConfig | string union at this call site.
    livestream: { audioInput: audioInput as never, enableAudio: overrides.enableAudio, url: "rtsp://primary/stream" }
  });

  // The stand-in binary (Node) does not understand FFmpeg args and exits; we are inspecting the construction-time command log, not the process's behavior.
  await proc.exited.catch(() => { /* Exit outcome is not the subject; the arg vector captured at spawn time is. */ });

  return commandLineArgs(logger);
}

describe("FfmpegLivestreamProcess - separate audio input configurations", () => {

  test("raw mulaw audio input emits -f / -ar / -ac / -i args before the primary input's audio mapping", async () => {

    // DoorBird-style raw G.711 audio path: the audio source is a non-self-describing HTTP stream, so FFmpeg needs explicit format / sample-rate / channel metadata before
    // the -i. The builder writes them in the prescribed order (format, then sample rate, then channels, then URL), so we assert substring presence rather than exact
    // ordering to stay robust against parallel refinements.
    const args = await livestreamArgsWithAudio({ channels: 1, format: "mulaw", sampleRate: 8000, url: "http://camera/audio.raw" });

    assert.ok(args.includes("-f mulaw"), "raw format must be declared via -f");
    assert.ok(args.includes("-ar 8000"), "sample rate must be declared via -ar in Hz");
    assert.ok(args.includes("-ac 1"), "channel count must be declared via -ac");
    assert.ok(args.includes("-i http://camera/audio.raw"), "audio URL must be supplied via -i after the format block");
    assert.ok(args.includes("1:a:0"), "separate audio input pushes the audio mapping to FFmpeg input index 1");
  });

  test("raw alaw / s16le inputs default sampleRate to 8000 Hz and channels to 1 when omitted", async () => {

    // The builder's defaults (`sampleRate: 8000`, `channels: 1`) match G.711's historical wire format. Omitting both in the config exercises the fallback.
    const args = await livestreamArgsWithAudio({ format: "alaw", url: "http://camera/a.raw" });

    assert.ok(args.includes("-f alaw"));
    assert.ok(args.includes("-ar 8000"), "omitted sampleRate must default to 8000 Hz");
    assert.ok(args.includes("-ac 1"), "omitted channels must default to 1");
  });

  test("rtsp:// audio URL auto-injects -rtsp_transport tcp to mirror the primary input", async () => {

    // Both rtsp:// and rtsps:// are RTSP-family protocols; the builder's case-insensitive prefix check must catch both. The transport flag is injected before the -i so
    // FFmpeg's RTSP demuxer sees it when opening the connection.
    const rtspArgs = await livestreamArgsWithAudio({ url: "rtsp://camera/audio" });

    assert.ok(rtspArgs.includes("-rtsp_transport tcp"), "rtsp:// audio URL must inject -rtsp_transport tcp");
    assert.ok(rtspArgs.includes("-i rtsp://camera/audio"));

    const rtspsArgs = await livestreamArgsWithAudio({ url: "rtsps://camera/audio" });

    assert.ok(rtspsArgs.includes("-rtsp_transport tcp"), "rtsps:// audio URL must inject -rtsp_transport tcp");
  });

  test("non-RTSP audio URLs do not inject -rtsp_transport tcp", async () => {

    // Regression guard for the prefix matcher - only RTSP-family URLs get the TCP transport hint. An HTTP source must not be misidentified.
    const args = await livestreamArgsWithAudio({ url: "http://camera/audio.aac" });

    // `-rtsp_transport tcp` appears once in the args for the primary video input (rtsp://primary/stream). The audio input should not duplicate it. We check that it
    // appears exactly once by splitting on the sentinel and counting the resulting pieces.
    const occurrences = args.split("-rtsp_transport tcp").length - 1;

    assert.equal(occurrences, 1, "non-RTSP audio URL must not duplicate the -rtsp_transport tcp flag");
  });

  test("string-shorthand audio input is treated as a URL", async () => {

    // The builder normalizes a bare string into `{ url: string }`. The rest of the pipeline is identical to the object form.
    const args = await livestreamArgsWithAudio("http://camera/audio.aac");

    assert.ok(args.includes("-i http://camera/audio.aac"));
    assert.ok(args.includes("1:a:0"), "string-shorthand audio still routes the audio mapping to input index 1");
  });

  test("audio disabled via enableAudio: false suppresses the separate audio input entirely", async () => {

    // When audio is disabled, the separate-input helper short-circuits before emitting any audio args. The primary input's audio mapping also disappears because the
    // wrapping conditional in `buildFMp4CommandLine` gates on `fMp4Options.enableAudio`.
    const args = await livestreamArgsWithAudio({ url: "http://camera/audio" }, { enableAudio: false });

    assert.ok(!args.includes("-i http://camera/audio"), "separate audio URL must be omitted when audio is disabled");
    assert.ok(!args.includes(":a:"), "no audio mapping when audio is disabled");
  });

  test("omitting audioInput entirely routes audio mapping to the primary input (index 0)", async () => {

    // Baseline: no audioInput config means the audio stream is multiplexed inside the primary RTSP input. The mapping index stays at 0.
    const logger = capturingLog();

    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

      livestream: { url: "rtsp://primary/stream" }
    });

    await proc.exited.catch(() => { /* ignore. */ });

    const args = commandLineArgs(logger);

    assert.ok(args.includes("0:a:0"), "no separate audio input means the audio mapping stays on input index 0");
  });
});

describe("FfmpegLivestreamProcess - audio target", () => {

  test("a present audio target transcodes to its codec / samplerate / channels and applies its coupled filters in the same command line", async () => {

    // A resolved target is the single signal to transcode: the encoder profile, sample rate, and channel count all come from the target, and the filters it carries are
    // applied ahead of the encoder in the same pass - proving the coupling of filters to the transcode request.
    const logger = capturingLog();

    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

      audio: { channels: 1, codec: AudioRecordingCodecType.AAC_LC, filters: ["highpass=f=200"], samplerate: AudioRecordingSamplerate.KHZ_16 },
      livestream: { url: "rtsp://test/stream" }
    });

    await proc.exited.catch(() => { /* The stand-in binary exits on seeing ffmpeg args - we are inspecting the construction-time command log, not the process. */ });

    const args = commandLineArgs(logger);

    assert.ok(args.includes("-filter:a highpass=f=200"), "the target's filters must be applied ahead of the encoder");
    assert.ok(args.includes("-profile:a 1"), "AAC_LC must map to the -profile:a 1 encoder profile");
    assert.ok(args.includes("-ar 16k"), "the target's samplerate must drive -ar");
    assert.ok(args.includes("-ac 1"), "the target's channel count must drive -ac");
    assert.ok(!args.includes("-codec:a copy"), "a present target transcodes rather than copies the audio stream");
  });

  test("an absent audio target copies the already-encoded audio through untouched", async () => {

    const logger = capturingLog();

    await using proc = new FfmpegLivestreamProcess(makeOptions(logger), {

      livestream: { url: "rtsp://test/stream" }
    });

    await proc.exited.catch(() => { /* Inspecting the construction-time command log, not the process. */ });

    const args = commandLineArgs(logger);

    assert.ok(args.includes("-codec:a copy"), "an absent target copies the audio stream");
    assert.ok(!args.includes("-profile:a"), "an absent target must not invoke the audio encoder");
  });
});

// What a lifecycle row reads off a subject: the surface a livestream consumer reads, plus the lifetime signal, which is the only way to see whether a process
// lives on after something ended.
type LivestreamUnderTest = LivestreamProcess & { readonly signal: AbortSignal };

/* The point a lifecycle row starts from. `spawned` holds only until the event loop turns, because the real child writes as soon as it runs, so a row that starts
 * there ends the lifetime before its first await. `initAndSegmentQueued` has the init segment resolved and one media segment queued unread.
 * `sourceEndsAfterSegments` closes the source once media segments have been produced, and `sourceEndsBeforeInit` closes it before any init segment.
 */
type LivestreamStage = "initAndSegmentQueued" | "sourceEndsAfterSegments" | "sourceEndsBeforeInit" | "spawned";

// Bring a subject to a stage, its lifetime composed with `signal`.
type StartLivestream = (stage: LivestreamStage, signal: AbortSignal) => Promise<LivestreamUnderTest>;

// The stand-in script that brings the real process to a stage. A source that ends before init is a child that exits with status 0 before it writes anything.
function livestreamStageScript(stage: LivestreamStage): string[] {

  switch(stage) {

    case "initAndSegmentQueued":

      return buildInitOnlyIdleScript();

    case "sourceEndsAfterSegments":

      return buildFMp4EmissionScript(2);

    case "sourceEndsBeforeInit":

      return [ "-e", "process.exit(0);" ];

    case "spawned":

      return buildInitOnlyIdleScript();
  }
}

// The real subject: a process the production factory built, running the stage's script. For the queued stage it waits until the segment the script writes along
// with the init segment is queued, which is what lets a row end the lifetime with that segment still unread.
async function startRealLivestream(stage: LivestreamStage, signal: AbortSignal): Promise<LivestreamUnderTest> {

  const proc = livestreamProcessFactory.create(makeOptions(), { args: livestreamStageScript(stage), livestream: { url: "rtsp://test/stream" }, signal });

  // The factory answers the product interface. The instance is the real class, which carries the lifetime signal a row reads and the buffered depth staging waits on.
  assert.ok(proc instanceof FfmpegLivestreamProcess, "the production factory must build an FfmpegLivestreamProcess");

  if(stage === "initAndSegmentQueued") {

    await proc.getInitSegment();
    await waitUntil(() => proc.bufferedSegments === 1, { description: "the media segment the script writes with the init segment to be queued" });
  }

  return proc;
}

// The fMP4-shaped bytes the double is fed: an init segment and a media segment with the box types the stand-in scripts write, since a row compares box types.
const doubleInitSegment = Buffer.concat([ box("ftyp"), box("moov") ]);
const doubleMediaSegment = Buffer.concat([ box("moof"), box("mdat") ]);

// The double subject: a process TestLivestreamProcessFactory built over the row's signal, driven to the stage the real script reaches on its own.
async function startDoubleLivestream(stage: LivestreamStage, signal: AbortSignal): Promise<LivestreamUnderTest> {

  const factory = new TestLivestreamProcessFactory();

  factory.create(makeOptions(), { livestream: { url: "rtsp://test/stream" }, signal });

  const proc = expectAt(factory.createCalls, 0, "the process the factory built").process;

  switch(stage) {

    case "initAndSegmentQueued":

      proc.resolveInit(doubleInitSegment);
      proc.feed(doubleMediaSegment);

      break;

    case "sourceEndsAfterSegments":

      proc.resolveInit(doubleInitSegment);
      proc.feed(doubleMediaSegment);
      proc.feed(doubleMediaSegment);
      proc.end();

      break;

    case "sourceEndsBeforeInit":

      proc.end();

      break;

    case "spawned":

      break;
  }

  return proc;
}

// The box types a segment carries, joined in order. A row compares these rather than raw bytes, because the real process's bytes come from a script and the double's
// from this file, and the structure is what the two must agree on.
function boxSequence(bytes: Buffer): string {

  return Array.from(new Mp4BoxParser().consume(bytes), (parsed) => parsed.bytes.toString("latin1", 4, 8)).join("+");
}

// A stream item as a row compares it: its kind and the box types it carries.
function streamItem(item: Mp4Segment): string {

  return item.kind + " " + boxSequence(item.bytes);
}

// How an init wait settled: the box types it resolved with, or the name of the reason it rejected with. Awaiting the wait here is also what observes it.
async function initSettlement(initWait: Promise<Buffer>): Promise<string> {

  try {

    return boxSequence(await initWait);
  } catch(error: unknown) {

    return "rejected " + reasonName(error);
  }
}

// Run one livestream scenario against the double and against the real process through the shared parity runner, over this suite's starters.
async function assertEachLivestream<T>(expected: T, scenario: (start: StartLivestream) => Promise<T>): Promise<void> {

  await assertEachSubject({ double: startDoubleLivestream, real: startRealLivestream }, expected, scenario);
}

describe("LivestreamProcess - the real process and TestLivestreamProcess agree on the lifecycle", () => {

  // Every row ends a lifetime through the signal passed in the init, because that is the one lever a consumer holds over each subject: the interface carries no
  // abort, and the double built by its factory composes that signal exactly as the real process composes its parent.

  test("the signal passed in the init ends the process with its reason, and an init wait still pending rejects with that reason", async () => {

    await assertEachLivestream({ initWait: "rejected replaced", lifetime: "replaced" }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("spawned", controller.signal);

      const initWait = initSettlement(proc.getInitSegment());

      controller.abort(new HbpuAbortError("replaced"));

      return { initWait: await initWait, lifetime: lifetimeState(proc.signal) };
    });
  });

  test("each init wait dropped unobserved raises one unhandled rejection when the lifetime ends before the init segment", async () => {

    await assertEachLivestream({ unhandled: [ "replaced", "replaced" ] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("spawned", controller.signal);

      const unhandled = await captureUnhandledRejections(async (captured) => {

        void proc.getInitSegment();
        void proc.getInitSegment();
        controller.abort(new HbpuAbortError("replaced"));

        await settle();

        return captured.map(reasonName);
      });

      return { unhandled };
    });
  });

  test("a segment produced before the lifetime ended is handed over before the read returns", async () => {

    await assertEachLivestream({ segments: ["moof+mdat"] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("initAndSegmentQueued", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { segments: await Array.fromAsync(proc.segments(), boxSequence) };
    });
  });

  test("a read parked on an empty queue returns when the lifetime ends", async () => {

    await assertEachLivestream({ parkedBeforeTheEnd: true, segments: ["moof+mdat"] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("initAndSegmentQueued", controller.signal);

      let returned = false;

      const read = Array.fromAsync(proc.segments(), boxSequence).finally(() => {

        returned = true;
      });

      // The read takes the queued segment and parks on the empty queue within this turn, so it is still waiting when the lifetime ends.
      await settle();

      const parkedBeforeTheEnd = !returned;

      controller.abort(new HbpuAbortError("replaced"));

      return { parkedBeforeTheEnd, segments: await read };
    });
  });

  test("the caller's own signal ends that read alone, and the process lives on", async () => {

    await assertEachLivestream({ lifetime: "live", segments: ["moof+mdat"] }, async (start) => {

      const controller = new AbortController();
      const caller = new AbortController();

      await using proc = await start("initAndSegmentQueued", controller.signal);

      const read = Array.fromAsync(proc.segments({ signal: caller.signal }), boxSequence);

      await settle();
      caller.abort();

      const segments = await read;

      return { lifetime: lifetimeState(proc.signal), segments };
    });
  });

  test("the source ending after init lets the read hand over the last segment and return, and the lifetime ends closed", async () => {

    await assertEachLivestream({ init: "ftyp+moov", lifetime: "closed", segments: [ "moof+mdat", "moof+mdat" ] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("sourceEndsAfterSegments", controller.signal);

      const init = await initSettlement(proc.getInitSegment());
      const segments = await Array.fromAsync(proc.segments(), boxSequence);

      // The real read returns when stdout ends, and the process's own lifetime ends on the child's exit a moment later.
      await waitUntil(() => proc.signal.aborted, { description: "the lifetime to end once the source has ended" });

      return { init, lifetime: lifetimeState(proc.signal), segments };
    });
  });

  test("the source ending before init rejects the init wait with the closed reason", async () => {

    await assertEachLivestream({ initWait: "rejected closed", lifetime: "closed" }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("sourceEndsBeforeInit", controller.signal);

      const initWait = await initSettlement(proc.getInitSegment());

      await waitUntil(() => proc.signal.aborted, { description: "the lifetime to end once the source has ended" });

      return { initWait, lifetime: lifetimeState(proc.signal) };
    });
  });

  test("an init segment that resolved before the lifetime ended stays resolved", async () => {

    await assertEachLivestream({ initWait: "ftyp+moov", lifetime: "replaced" }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("initAndSegmentQueued", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { initWait: await initSettlement(proc.getInitSegment()), lifetime: lifetimeState(proc.signal) };
    });
  });

  test("stream() yields nothing when the lifetime ended before init", async () => {

    await assertEachLivestream({ items: [] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("spawned", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { items: await Array.fromAsync(proc.stream(), streamItem) };
    });
  });

  test("stream() yields the init item and then what was queued when the lifetime ended after init", async () => {

    await assertEachLivestream({ items: [ "init ftyp+moov", "media moof+mdat" ] }, async (start) => {

      const controller = new AbortController();

      await using proc = await start("initAndSegmentQueued", controller.signal);

      controller.abort(new HbpuAbortError("replaced"));

      return { items: await Array.fromAsync(proc.stream(), streamItem) };
    });
  });

  test("dispose ends the process with the shutdown reason, settles, and is safe to repeat", async () => {

    await assertEachLivestream({ afterFirst: "shutdown", afterSecond: "shutdown" }, async (start) => {

      const proc = await start("initAndSegmentQueued", new AbortController().signal);

      await proc[Symbol.asyncDispose]();

      const afterFirst = lifetimeState(proc.signal);

      await proc[Symbol.asyncDispose]();

      return { afterFirst, afterSecond: lifetimeState(proc.signal) };
    });
  });
});

describe("FfmpegRecordingProcess - audio target parity", () => {

  // The recording path derives its audio target from the transcode decision (transcode when requested or when a filter forces it) and the HKSV recording configuration's
  // audio codec. These cells lock the byte-identity of that decision against the pre-target behavior: the common no-filter copy case (which HBUP relies on for cameras
  // whose audio is already AAC), the filter-forces-transcode case, and the default-transcode case.

  // Construct a recording process without an `args` override so the command line is built, await its exit, and return the captured arg vector string.
  async function recordingArgs(recording: Partial<FMp4RecordingOptions>): Promise<string> {

    const logger = capturingLog();

    await using proc = new FfmpegRecordingProcess(makeOptions(logger), { recording, recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* The stand-in binary exits on seeing ffmpeg args - we are inspecting the construction-time command log, not the process. */ });

    return commandLineArgs(logger);
  }

  test("transcodeAudio false with no filters copies the already-encoded audio through untouched", async () => {

    const args = await recordingArgs({ transcodeAudio: false });

    assert.ok(args.includes("-codec:a copy"), "transcodeAudio false with no filters must copy the audio stream");
    assert.ok(!args.includes("-profile:a"), "the copy case must not invoke the audio encoder");
  });

  test("an audio filter forces a transcode even when transcodeAudio is false", async () => {

    const args = await recordingArgs({ audioFilters: ["highpass=f=200"], transcodeAudio: false });

    assert.ok(args.includes("-filter:a highpass=f=200"), "the audio filter must be applied ahead of the encoder");
    assert.ok(args.includes("-profile:a 38"), "the filter forces a transcode to the recording configuration's AAC_ELD codec (-profile:a 38)");
    assert.ok(args.includes("-ar 32k"), "the recording configuration's samplerate must drive -ar");
    assert.ok(args.includes("-ac 1"), "the recording configuration's channel count must drive -ac");
    assert.ok(!args.includes("-codec:a copy"), "a forced transcode must not copy the audio stream");
  });

  test("the default transcodeAudio transcodes to the recording configuration's audio codec", async () => {

    const args = await recordingArgs({});

    assert.ok(args.includes("-profile:a 38"), "the default transcode targets the recording configuration's AAC_ELD codec (-profile:a 38)");
    assert.ok(args.includes("-ar 32k"), "the recording configuration's samplerate must drive -ar");
    assert.ok(args.includes("-ac 1"), "the recording configuration's channel count must drive -ac");
    assert.ok(!args.includes("-codec:a copy"), "the default transcode must not copy the audio stream");
  });
});

describe("FfmpegRecordingProcess - caller video filters join the encoder chain", () => {

  // The encoder composes the one `-filter:v` chain a recording carries: its own scale and pixel-format work first, then the caller's filters at the tail. This block
  // builds a REAL FfmpegOptions rather than the stand-in the rest of the file uses, because that stand-in answers `recordEncoder` with a fixed two-token vector that
  // can never emit a filter chain - the composition under test is the encoder's own, so the encoder has to be the real one. Hardware decoding and transcoding are both
  // off, which selects the software handler deterministically on every platform.
  async function recordingArgsWithRealEncoder(recording: Partial<FMp4RecordingOptions>): Promise<readonly string[]> {

    const logger = capturingLog();

    const options = new FfmpegOptions({

      codecSupport: makeCodecs({ ffmpegExec: process.execPath, ffmpegVersion: "7.0" }),
      hardwareDecoding: false,
      hardwareTranscoding: false,
      log: logger,
      name: (): string => "test-camera"
    });

    await using proc = new FfmpegRecordingProcess(options, { recording, recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* The stand-in binary exits on seeing ffmpeg args - we are inspecting the composed command vector, not the process. */ });

    return proc.commandLine;
  }

  test("a caller filter joins the encoder's own chain rather than replacing it", async () => {

    const args = await recordingArgsWithRealEncoder({ videoFilters: ["hflip"] });

    // FFmpeg honors the last occurrence of a repeated per-stream option, so a second `-filter:v` would silently discard the encoder's scale and pixel-format work.
    assert.equal(args.filter((arg) => arg === "-filter:v").length, 1, "a recording command line must carry exactly one -filter:v option");

    // The chain is the single argument following the option name, its own commas separating the filters within it.
    const chain = args[args.indexOf("-filter:v") + 1] ?? "";

    assert.ok(chain.includes("scale="), "the encoder's own scaler must survive in the composed chain");
    assert.ok(chain.indexOf("scale=") < chain.indexOf("hflip"), "the encoder's scaler must precede the caller's filters");
    assert.ok(chain.endsWith("hflip"), "the caller's filters must sit at the tail of the chain");
  });
});

describe("FfmpegRecordingProcess and FfmpegLivestreamProcess - whole command lines (golden)", () => {

  /* Each row compares the complete, ordered vector a process reads back through `commandLine`, so a dropped, added or reordered argument fails here even
   * where the substring rows in this file still pass. The options are a real FfmpegOptions on an Apple Silicon host with FFmpeg 8 and hardware decoding and
   * transcoding on, advertising the VideoToolbox accelerator, its H.264 encoder and aac_at, so the decoder, the video encoder and the audio encoder each answer a
   * non-empty vector wherever a mode emits one. ffmpegExec is the Node binary, which exits on seeing FFmpeg's arguments, so a row reads the vector and never a
   * media pipeline.
   */

  // The scaler VideoToolbox runs on a recording's 1920x1080 request, shared by every recording row so each literal stays readable.
  const SCALE_VT_HKSV = "scale_vt=w=2*trunc(min(2*round(min(ih\\,1080)*iw/ih/2)\\,min(iw\\,1920))/2):h=2*trunc(min(2*round(min(iw\\,1920)*ih/iw/2)\\,min(ih\\,1080))/2)";

  function goldenOptions(): FfmpegOptions {

    return new FfmpegOptions({

      codecSupport: makeCodecs({

        encoders: { aac: ["aac_at"], h264: ["h264_videotoolbox"] },
        ffmpegExec: process.execPath,
        ffmpegVersion: "8.0",
        hostSystem: "macOS.Apple",
        hwAccels: ["videotoolbox"]
      }),
      hardwareDecoding: true,
      hardwareTranscoding: true,
      log: capturingLog(),
      name: (): string => "test-camera"
    });
  }

  async function recordingCommandLine(init: Omit<FfmpegRecordingInit, "recordingConfig"> = {}): Promise<readonly string[]> {

    await using proc = new FfmpegRecordingProcess(goldenOptions(), { ...init, recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* The stand-in binary exits on seeing ffmpeg args - we are inspecting the composed command vector, not the process. */ });

    return proc.commandLine;
  }

  async function livestreamCommandLine(init: FfmpegLivestreamInit): Promise<readonly string[]> {

    await using proc = new FfmpegLivestreamProcess(goldenOptions(), init);

    await proc.exited.catch(() => { /* The stand-in binary exits on seeing ffmpeg args - we are inspecting the composed command vector, not the process. */ });

    return proc.commandLine;
  }

  test("a recording with every default", async () => {

    assert.deepEqual(await recordingCommandLine(), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-probesize", "5000000",
      "-f", "mp4",
      "-i", "pipe:0",
      "-ss", "0ms",
      "-map", "0:v:0",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "main",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_HKSV,
      "-g:v", "120",
      "-bufsize", "4000k",
      "-maxrate", "2000k",
      "-b:v", "2000k",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera HKSV Event",
      "-map", "0:a:0?",
      "-codec:a", "aac_at",
      "-aac_at_mode", "cbr",
      "-profile:a", "38",
      "-ar", "32k",
      "-ac", "1",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a recording that copies its audio", async () => {

    assert.deepEqual(await recordingCommandLine({ recording: { transcodeAudio: false } }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-probesize", "5000000",
      "-f", "mp4",
      "-i", "pipe:0",
      "-ss", "0ms",
      "-map", "0:v:0",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "main",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_HKSV,
      "-g:v", "120",
      "-bufsize", "4000k",
      "-maxrate", "2000k",
      "-b:v", "2000k",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera HKSV Event",
      "-map", "0:a:0?",
      "-codec:a", "copy",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a recording whose audio filters lead its audio encoder", async () => {

    assert.deepEqual(await recordingCommandLine({ recording: { audioFilters: ["highpass=f=200"] } }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-probesize", "5000000",
      "-f", "mp4",
      "-i", "pipe:0",
      "-ss", "0ms",
      "-map", "0:v:0",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "main",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_HKSV,
      "-g:v", "120",
      "-bufsize", "4000k",
      "-maxrate", "2000k",
      "-b:v", "2000k",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera HKSV Event",
      "-map", "0:a:0?",
      "-filter:a", "highpass=f=200",
      "-codec:a", "aac_at",
      "-aac_at_mode", "cbr",
      "-profile:a", "38",
      "-ar", "32k",
      "-ac", "1",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a recording with audio off", async () => {

    assert.deepEqual(await recordingCommandLine({ recording: { enableAudio: false } }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-probesize", "5000000",
      "-f", "mp4",
      "-i", "pipe:0",
      "-ss", "0ms",
      "-map", "0:v:0",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "main",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_HKSV,
      "-g:v", "120",
      "-bufsize", "4000k",
      "-maxrate", "2000k",
      "-b:v", "2000k",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera HKSV Event",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a verbose recording", async () => {

    assert.deepEqual(await recordingCommandLine({ verbose: true }), [

      "-loglevel", "level+verbose",
      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-flags", "low_delay",
      "-probesize", "5000000",
      "-f", "mp4",
      "-i", "pipe:0",
      "-ss", "0ms",
      "-map", "0:v:0",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "main",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_HKSV,
      "-g:v", "120",
      "-bufsize", "4000k",
      "-maxrate", "2000k",
      "-b:v", "2000k",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera HKSV Event",
      "-map", "0:a:0?",
      "-codec:a", "aac_at",
      "-aac_at_mode", "cbr",
      "-profile:a", "38",
      "-ar", "32k",
      "-ac", "1",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a livestream with every default", async () => {

    assert.deepEqual(await livestreamCommandLine({ livestream: { url: "rtsp://primary/stream" } }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-avioflags", "direct",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://primary/stream",
      "-map", "0:v:0",
      "-codec:v", "copy",
      "-frag_duration", "1000000",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera Livestream Buffer",
      "-map", "0:a:0?",
      "-codec:a", "copy",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a livestream with an audio target", async () => {

    assert.deepEqual(await livestreamCommandLine({

      audio: { channels: 1, codec: AudioRecordingCodecType.AAC_LC, filters: ["highpass=f=200"], samplerate: AudioRecordingSamplerate.KHZ_16 },
      livestream: { url: "rtsp://primary/stream" }
    }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-avioflags", "direct",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://primary/stream",
      "-map", "0:v:0",
      "-codec:v", "copy",
      "-frag_duration", "1000000",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera Livestream Buffer",
      "-map", "0:a:0?",
      "-filter:a", "highpass=f=200",
      "-codec:a", "aac_at",
      "-aac_at_mode", "vbr",
      "-q:a", "2",
      "-profile:a", "1",
      "-ar", "16k",
      "-ac", "1",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a livestream with a raw separate audio input over RTSP", async () => {

    assert.deepEqual(await livestreamCommandLine({

      livestream: { audioInput: { channels: 1, format: "mulaw", sampleRate: 8000, url: "rtsp://secondary/audio" }, url: "rtsp://primary/stream" }
    }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-avioflags", "direct",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://primary/stream",
      "-f", "mulaw",
      "-ar", "8000",
      "-ac", "1",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://secondary/audio",
      "-map", "0:v:0",
      "-codec:v", "copy",
      "-frag_duration", "1000000",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera Livestream Buffer",
      "-map", "1:a:0?",
      "-codec:a", "copy",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a livestream with audio off, its separate audio input left out", async () => {

    assert.deepEqual(await livestreamCommandLine({ livestream: { audioInput: "rtsp://secondary/audio", enableAudio: false, url: "rtsp://primary/stream" } }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-avioflags", "direct",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://primary/stream",
      "-map", "0:v:0",
      "-codec:v", "copy",
      "-frag_duration", "1000000",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera Livestream Buffer",
      "-f", "mp4",
      "pipe:1"
    ]);
  });

  test("a livestream with its own segment length", async () => {

    assert.deepEqual(await livestreamCommandLine({ livestream: { url: "rtsp://primary/stream" }, segmentLength: 2000 }), [

      "-hide_banner",
      "-nostats",
      "-fflags", "+discardcorrupt",
      "-err_detect", "ignore_err",
      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld",
      "-max_delay", "500000",
      "-avioflags", "direct",
      "-rtsp_transport", "tcp",
      "-i", "rtsp://primary/stream",
      "-map", "0:v:0",
      "-codec:v", "copy",
      "-frag_duration", "2000000",
      "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
      "-flush_packets", "1",
      "-reset_timestamps", "1",
      "-metadata", "comment=test-camera Livestream Buffer",
      "-map", "0:a:0?",
      "-codec:a", "copy",
      "-f", "mp4",
      "pipe:1"
    ]);
  });
});

describe("FfmpegRecordingProcess - resolveRecordingOptions hardware-decoding gate", () => {

  // Build an FfmpegOptions stand-in whose FFmpeg version is configurable, plus a live capture of every `recordEncoder` invocation's arguments and of the pipeline state
  // every `videoDecoder` invocation receives. `resolveRecordingOptions` uses `options.config.codecSupport.ffmpegAtLeast(8)` to gate the default hardware-decoding value,
  // so this helper is the single point where FFmpeg version and hardware flags flow into record.ts's defaulting logic. The captures are live arrays the tests read after
  // each process construction has completed - the spies push into them in place, so callers always see every invocation.
  type SpyRecordEncoderOptions = Pick<VideoEncoderOptions, "hardwareDecoding" | "hardwareTranscoding" | "inputCodec" | "videoFilters">;

  function makeSpyingOptions(ffmpegVersion: string, hardwareDecoding: boolean,
    hardwareTranscoding = false): { captures: SpyRecordEncoderOptions[]; decoderCaptures: (SpyRecordEncoderOptions | undefined)[]; options: FfmpegOptions } {

    const captures: SpyRecordEncoderOptions[] = [];
    const decoderCaptures: (SpyRecordEncoderOptions | undefined)[] = [];

    const options = {

      audioEncoder: (): string[] => [ "-codec:a", "aac" ],
      config: {

        codecSupport: makeCodecs({ ffmpegExec: process.execPath, ffmpegVersion }),
        hardwareDecoding,
        hardwareTranscoding
      },
      debug: false,
      log: capturingLog(),
      name: () => "test-camera",
      recordEncoder: (encoderOptions: SpyRecordEncoderOptions): string[] => {

        captures.push(encoderOptions);

        return [ "-codec:v", "libx264" ];
      },
      videoDecoder: (state?: SpyRecordEncoderOptions): string[] => {

        decoderCaptures.push(state);

        return [];
      }
    } as unknown as FfmpegOptions;

    return { captures, decoderCaptures, options };
  }

  // Return the first captured call's options. Each spy belongs to one recording process - a row that builds more than one gives each its own spy - so every capture
  // array holds exactly one entry and the assertion reads unambiguously.
  function firstCapture(captures: SpyRecordEncoderOptions[]): SpyRecordEncoderOptions {

    assert.equal(captures.length, 1, "exactly one recordEncoder invocation must have occurred");

    return captures[0] ?? {};
  }

  test("FFmpeg 7.x clamps a caller-requested hardwareDecoding=true back to false", async () => {

    // Regression guard for the 7.x hardware-decoding workaround. `resolveRecordingOptions` returns `ffmpegAtLeast(8) ? hardwareDecoding : false` when the caller omits
    // `recording.hardwareDecoding`. A 7.x FFmpeg must resolve to false regardless of what the options config requested.
    const spy = makeSpyingOptions("7.0", true);

    await using proc = new FfmpegRecordingProcess(spy.options, { recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* Stand-in binary exits immediately. */ });

    assert.equal(firstCapture(spy.captures).hardwareDecoding, false,
      "FFmpeg 7.x must gate hardware decoding off even when the options config requested it");
  });

  test("FFmpeg 8.x passes a caller-requested hardwareDecoding=true through unchanged", async () => {

    const spy = makeSpyingOptions("8.0", true);

    await using proc = new FfmpegRecordingProcess(spy.options, { recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(spy.captures).hardwareDecoding, true,
      "FFmpeg 8.x must honor the options config's hardwareDecoding request");
  });

  test("FFmpeg 8.x with hardwareDecoding=false still resolves to false", async () => {

    // Identity sanity check: the gate must not turn off-into-on. When the config opted out, the resolution stays off regardless of FFmpeg version.
    const spy = makeSpyingOptions("8.0", false);

    await using proc = new FfmpegRecordingProcess(spy.options, { recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(spy.captures).hardwareDecoding, false);
  });

  test("the recording hands its decoder the very pipeline object it hands its encoder", async () => {

    // One description per pipeline: the decoder decides where its frames live from the same resolved hardware state the encoder reads. On FFmpeg 7.x the recording's
    // own default turns hardware decoding off, and the decoder is told so through that shared object rather than reading the class config, which asks for it.
    const spy = makeSpyingOptions("7.0", true, true);

    await using proc = new FfmpegRecordingProcess(spy.options, { recordingConfig: makeRecordingConfig() });

    await proc.exited.catch(() => { /* ignore. */ });

    assert.equal(spy.decoderCaptures.length, 1, "the decoder is asked exactly once");
    assert.equal(spy.decoderCaptures[0], firstCapture(spy.captures), "and it receives the object the encoder receives");
    assert.equal(firstCapture(spy.captures).hardwareDecoding, false, "which carries the recording's resolved decode state, not the class config's");
  });

  test("the recording's source codec reaches the decoder and the encoder through the one pipeline object", async () => {

    // Whether the decoder can run on hardware depends on the source's codec, and the encoder has to know the answer to place its upload, so the codec travels in the
    // shared pipeline object rather than as a separate decoder argument. The default codec reaches it too.
    const withCodec = makeSpyingOptions("8.0", true, true);

    await using av1 = new FfmpegRecordingProcess(withCodec.options, { recording: { codec: "av1" }, recordingConfig: makeRecordingConfig() });

    await av1.exited.catch(() => { /* ignore. */ });

    assert.equal(withCodec.decoderCaptures[0], firstCapture(withCodec.captures), "the decoder and the encoder receive one object");
    assert.equal(firstCapture(withCodec.captures).inputCodec, "av1", "which carries the recording's source codec");

    const withDefault = makeSpyingOptions("8.0", true, true);

    await using h264 = new FfmpegRecordingProcess(withDefault.options, { recordingConfig: makeRecordingConfig() });

    await h264.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(withDefault.captures).inputCodec, "h264", "an omitted codec reaches the pipeline as the recording's H.264 default");
  });

  test("explicit init.recording.hardwareDecoding overrides the version gate", async () => {

    // When the caller explicitly provides `recording.hardwareDecoding`, the defaulting logic is skipped entirely - the gate only sets the default. This test locks
    // in the rule that explicit caller input wins over version-based defaulting, so a plugin that knows better (e.g., has validated its own decoder availability)
    // can opt in on a 7.x host if it wants to.
    const spy = makeSpyingOptions("7.0", false);

    await using proc = new FfmpegRecordingProcess(spy.options, {

      recording: { hardwareDecoding: true },
      recordingConfig: makeRecordingConfig()
    });

    await proc.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(spy.captures).hardwareDecoding, true, "caller-supplied recording.hardwareDecoding must win over the FFmpeg 7.x default gate");
  });

  test("caller video filters reach the encoder, and an omitted list resolves to empty", async () => {

    // The recording assembler is the in-repo caller of the encoder's `videoFilters` input, so this locks in the hand-off itself rather than the composed chain the
    // encoder builds from it.
    const withFilters = makeSpyingOptions("8.0", false);

    await using filtered = new FfmpegRecordingProcess(withFilters.options, {

      recording: { videoFilters: ["hflip"] },
      recordingConfig: makeRecordingConfig()
    });

    await filtered.exited.catch(() => { /* ignore. */ });

    assert.deepEqual(firstCapture(withFilters.captures).videoFilters, ["hflip"], "the recording's caller filters must reach the encoder verbatim");

    const withoutFilters = makeSpyingOptions("8.0", false);

    await using bare = new FfmpegRecordingProcess(withoutFilters.options, { recordingConfig: makeRecordingConfig() });

    await bare.exited.catch(() => { /* ignore. */ });

    assert.deepEqual(firstCapture(withoutFilters.captures).videoFilters, [], "an omitted videoFilters must resolve to an empty list");
  });

  test("an explicit recording.hardwareTranscoding wins, and an omitted one takes the configured value", async () => {

    // The resolver defaults `hardwareTranscoding` from the options configuration and the assembler hands whatever it resolved to the encoder. The configured-true half
    // is what tells that pass-through apart from a hardcoded false, which an override-only assertion would accept either way.
    const overridden = makeSpyingOptions("8.0", false, false);

    await using explicit = new FfmpegRecordingProcess(overridden.options, {

      recording: { hardwareTranscoding: true },
      recordingConfig: makeRecordingConfig()
    });

    await explicit.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(overridden.captures).hardwareTranscoding, true, "caller-supplied recording.hardwareTranscoding must win over the options configuration");

    const configured = makeSpyingOptions("8.0", false, true);

    await using inherited = new FfmpegRecordingProcess(configured.options, { recordingConfig: makeRecordingConfig() });

    await inherited.exited.catch(() => { /* ignore. */ });

    assert.equal(firstCapture(configured.captures).hardwareTranscoding, true, "an omitted recording.hardwareTranscoding must resolve to the configured value");
  });
});

describe("FfmpegFMp4Process - assembler-to-process bridge", () => {

  // Build a stand-in script whose stdout emits a well-formed init + single media segment, then ENDS stdout (closing the pipe from the child's end), then exits with
  // the supplied code after a short delay. This sequencing is what the "closed" deferral test depends on: the assembler sees source-end FIRST (its internal
  // controller aborts with "closed"), then the child exits with the specified code - which the process's own `#onExit` handler translates into either "closed"
  // (exitCode 0) or "failed" (nonzero).
  function buildStdoutEndThenExitScript(exitCode: number): string[] {

    const boxes: Buffer[] = [

      box("ftyp", "isomavc1"),
      box("moov", "metadata"),
      box("moof", "first"),
      box("mdat", "payload")
    ];

    const script = "process.stderr.write(\"ready\\n\");" +
      "process.stdout.write(Buffer.from(" + JSON.stringify(encodeBoxSequence(boxes)) + ", \"base64\"), () => {" +
      "  process.stdout.end(() => {" +
      "    setTimeout(() => process.exit(" + exitCode.toString() + "), 50);" +
      "  });" +
      "});" +
      "process.stdin.on(\"data\", () => {}); process.stdin.on(\"end\", () => {});";

    return [ "-e", script ];
  }

  test("assembler \"closed\" does NOT pre-empt the process's own exit reason (nonzero exit stays \"failed\")", async () => {

    // The guarantee the bridge must hold: when the assembler's source ends naturally, the assembler aborts its signal with `HbpuAbortError("closed")`. If the bridge
    // forwarded that reason to the process, a subsequent nonzero child exit would be silently reclassified as "closed" - hiding real errors. The bridge defers on
    // "closed" so the process's own `#onExit` handler is the authoritative source for the exit reason. We force a nonzero exit here to expose any regression in that
    // deferral: if the bridge propagated "closed" prematurely, the process's reason would be "closed"; with deferral, the process exits with code 2 and the reason is
    // "failed".
    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildStdoutEndThenExitScript(2),
      recordingConfig: makeRecordingConfig()
    });

    await proc.exited.catch(() => { /* Nonzero exit resolves with the exit info; catch in case of spawn error. */ });

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "failed" });
    assert.equal(proc.hasError, true);
  });

  test("source-stream error on stdout propagates through the assembler's \"failed\" wrap to the process signal", async () => {

    // The complement of the deferral: when the assembler aborts for any reason OTHER than "closed" - here a source-stream error - the bridge must propagate that
    // reason onto the process's signal so the FFmpeg child is actively torn down rather than left to stall. We trigger the path deterministically by destroying the
    // base class's stdout Readable with a synthetic error after the assembler has started draining. The drain loop observes the error, wraps it in
    // `HbpuAbortError("failed", { cause: syntheticError })` at the single classification point in `mp4-assembler.ts`, and the bridge's listener forwards that reason
    // to `process.abort(reason)`. Reaching past the public surface to `_stdout` is unusual but intentional: the internal stream error is the only trigger for the
    // bridge's propagation branch, and the structural cast makes the test-time coupling explicit rather than hiding it behind a production interface.
    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildInitOnlyIdleScript(),
      recordingConfig: makeRecordingConfig()
    });

    // Wait for init so the assembler has started draining and is parked on the next-chunk read. Without this the drain loop might not yet be observing the stream,
    // and the destroy would race against the assembler's startup rather than its steady-state drain.
    await proc.getInitSegment();

    const sourceError = new Error("synthetic stdout error");
    const readable = (proc as unknown as { _stdout: Readable })._stdout;

    readable.destroy(sourceError);

    await proc.exited.catch(() => { /* The process exits as a consequence of the bridge-driven abort; exit outcome is not the subject. */ });

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "failed" });

    // The assertion above establishes, at runtime, that signal.reason is a failed HbpuAbortError; the assembler classification described above attaches the synthetic
    // stream error as its cause. The platform types signal.reason as `any`, so this cast gives the assertion below a checked shape to read `cause` through.
    const reason = proc.signal.reason as { cause?: unknown };

    assert.equal(reason.cause, sourceError,
      "the synthetic source error must survive as the abort reason's `cause` - the classification wrap must not drop the chain");
  });

  test("external abort wins over the assembler's subsequent signal propagation (double-abort guard)", async () => {

    // Complementary guard on the same bridge: when the process is aborted externally first, the assembler's signal aborts as a consequence (through AbortSignal.any
    // composition), and the bridge fires - but finds `process.aborted === true` and short-circuits. The externally-supplied reason survives unchanged. This locks
    // in the ordering contract: external abort is authoritative; the bridge never overwrites an already-set reason.
    await using proc = new FfmpegRecordingProcess(makeOptions(), {

      args: buildInitOnlyIdleScript(),
      recordingConfig: makeRecordingConfig()
    });

    await proc.getInitSegment();

    proc.abort(new HbpuAbortError("replaced"));

    await proc.exited;

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "replaced" });
  });
});

describe("FfmpegFMp4Process - an assembler per output", () => {

  // An fMP4 process that hands its base an output count and exposes each output's assembler and pipe, standing in for a process whose command line writes more
  // than one output.
  class MultiOutputProcess extends FfmpegFMp4Process {

    public constructor(options: FfmpegOptions, init: FfmpegProcessInit, { outputCount, segmentTimeout }: { outputCount?: number; segmentTimeout?: number } = {}) {

      super(options, init, segmentTimeout, outputCount);
    }

    public assembler(output: number): Mp4SegmentAssembler {

      return this.assemblerOf(output);
    }

    public pipe(output: number): Readable {

      return present(this._outputPipes[output], "output pipe " + output.toString());
    }
  }

  // An output's boxes: an initialization segment and one media segment, each carrying the output's position so one output's bytes cannot pass for another's.
  function outputBoxes(output: number): Buffer[] {

    const tag = output.toString();

    return [ box("ftyp", "isomavc1"), box("moov", "output" + tag), box("moof", "fragment" + tag), box("mdat", "payload" + tag) ];
  }

  // Build a stand-in script that writes each output's boxes to its pipe in one synchronous write, the first to standard output and each after it to descriptor 3
  // onward, then runs `ending`, the script's own source, with `closeSync` and `writeSync` in scope.
  function buildOutputsScript(outputs: readonly Buffer[][], ending: string): string[] {

    const writes = outputs.map((boxes, index) => "writeSync(" + ((index === 0) ? 1 : (index + 2)).toString() + ", Buffer.from(" +
      JSON.stringify(encodeBoxSequence(boxes)) + ", \"base64\"));").join(" ");

    return [ "-e", "process.stderr.write(\"ready\\n\"); import(\"node:fs\").then(({ closeSync, writeSync }) => { " + writes + " " + ending + " });" ];
  }

  // Each row hands its process the row's own signal, so a row the runner abandons on its timeout ends its child, which would otherwise hold the file open, its
  // disposal never reached.
  test("each output's assembler yields its own pipe's segments, and the members a one-output consumer reads take the first output's", async (t) => {

    const outputs = [ outputBoxes(0), outputBoxes(1), outputBoxes(2) ];

    await using proc = new MultiOutputProcess(makeOptions(), { args: buildOutputsScript(outputs, "setTimeout(() => process.exit(0), 50);"), signal: t.signal },
      { outputCount: 3 });

    for(const [ index, boxes ] of outputs.entries()) {

      // Each output's stream ends when its pipe does, so the reads are independent and in turn.
      // eslint-disable-next-line no-await-in-loop
      assert.deepEqual(await Array.fromAsync(proc.assembler(index).stream(), ({ bytes }) => bytes), [ Buffer.concat(boxes.slice(0, 2)), Buffer.concat(boxes.slice(2)) ],
        "output " + index.toString() + " yields the segments written to its pipe");
    }

    assert.deepEqual(await proc.getInitSegment(), await proc.assembler(0).initSegment, "the process's initialization segment is the first output's");
    assert.equal((await proc.exited).exitCode, 0);
  });

  test("a failure on a further output ends the process with that output's reason", async (t) => {

    await using proc = new MultiOutputProcess(makeOptions(), { args: buildOutputsScript([ outputBoxes(0), outputBoxes(1), outputBoxes(2) ],
      "setInterval(() => {}, 100000);"), signal: t.signal }, { outputCount: 3 });

    await proc.assembler(2).initSegment;

    const sourceError = new Error("synthetic error on a further output");

    proc.pipe(2).destroy(sourceError);

    await waitUntil(() => proc.aborted, { description: "the further output's failure ends the process", timeoutMs: 5000 });

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "failed" });
    assert.equal((proc.signal.reason as { cause?: unknown }).cause, sourceError, "the further output's error is the reason's cause");
  });

  test("a timeout on a further output ends the process with the timeout reason", async (t) => {

    const clock = new TestClock();

    // Only the further output writes, so only its window is armed: an assembler arms its window once its initialization segment arrives, and standard output's
    // never does.
    await using proc = new MultiOutputProcess(makeOptions(capturingLog(), clock), { args: buildOutputsScript([ [], outputBoxes(1) ], "setInterval(() => {}, 100000);"),
      signal: t.signal }, { outputCount: 2, segmentTimeout: 1000 });

    await proc.assembler(1).initSegment;
    await waitUntil(() => clock.pending > 0, { description: "the further output's assembler arms its window on the options clock", timeoutMs: 5000 });

    clock.advance(999);

    assert.equal(proc.aborted, false, "one millisecond short of the window, nothing has fired");

    clock.advance(1);

    await waitUntil(() => proc.aborted, { description: "the further output's timeout ends the process", timeoutMs: 5000 });

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "timeout" });
  });

  test("a clean end of a further output leaves the process live until its own exit names the ending", async (t) => {

    // The further output's pipe closes once its boxes are written, and the child exits with code 2 only once its standard input ends.
    await using proc = new MultiOutputProcess(makeOptions(), { args: buildOutputsScript([ outputBoxes(0), outputBoxes(1) ],
      "closeSync(3); process.stdin.on(\"end\", () => process.exit(2)); process.stdin.resume();"), signal: t.signal }, { outputCount: 2 });

    await waitUntil(() => proc.assembler(1).aborted, { description: "the further output's assembler reads its pipe's end", timeoutMs: 5000 });

    assert.throws(() => proc.assembler(1).signal.throwIfAborted(), { constructor: HbpuAbortError, name: "closed" });
    assert.equal(proc.aborted, false, "a clean end of one output leaves the process live");

    proc.stdin.end();
    await proc.exited;

    assert.throws(() => proc.signal.throwIfAborted(), { constructor: HbpuAbortError, name: "failed" });
  });

  test("a process of one output holds exactly one assembler, standard output's, which the public members read", async (t) => {

    await using proc = new MultiOutputProcess(makeOptions(), { args: buildOutputsScript([outputBoxes(0)], "setInterval(() => {}, 100000);"), signal: t.signal });

    assert.deepEqual(await proc.getInitSegment(), await proc.assembler(0).initSegment);
    assert.throws(() => proc.assembler(1), { constructor: RangeError }, "no assembler stands past standard output's");
  });
});
