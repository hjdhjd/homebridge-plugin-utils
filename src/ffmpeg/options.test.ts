/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/options.test.ts: Unit tests for the FfmpegOptions encoder / decoder arg builder. Pure-function coverage driven by an in-memory FfmpegCodecs stand-in so the
 * permutations of host system (macOS.Apple / macOS.Intel / raspbian / generic+QSV / plain generic), hardware decoding/transcoding flags, and encoder options are
 * exercised without spawning any processes.
 *
 * The class under test only consumes a narrow slice of `FfmpegCodecs` - the capability predicates (`hasDecoder`, `hasEncoder`, `hasHwAccel`) and the readonly scalars
 * (`cpuGeneration`, `gpuMem`, `hostSystem`). Those are what the fixture builder supplies; the real probe / spawn
 * infrastructure is out of scope for this file and covered separately by `codecs.test.ts` plus the integration suite at the bottom of this file, which auto-enables
 * when an FFmpeg binary is discoverable on PATH. See `integration.helpers.ts` for the full gate semantics.
 */
import { AudioRecordingCodecType, H264Level, H264Profile } from "./hap-enums.ts";
import type { FfmpegOptionsConfig, HevcPipelineOptions, HevcTarget, VideoEncoderOptions } from "./options.ts";
import { after, before, describe, test } from "node:test";
import { capturingLog, linesAt, makeScratchRoot, silentLog } from "../testing/index.ts";
import type { CodecsInit } from "./codecs.helpers.ts";
import { FfmpegCodecs } from "./codecs.ts";
import { FfmpegExec } from "./exec.ts";
import { FfmpegOptions } from "./options.ts";
import { RPI4_HW_TRANSCODE_MAX_PIXELS } from "./settings.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { ffmpegIntegrationEnabled } from "./integration.helpers.ts";
import { join } from "node:path";
import { makeCodecs } from "./codecs.helpers.ts";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Shape of the hardware-mode argument to makeOptions, with the crop and the log a row may also set. Kept as its own type so the named MODE presets below can be
// typed against it without importing from the function signature.
interface MakeOptionsFlags {

  crop?: FfmpegOptionsConfig["crop"];
  hardwareDecoding?: boolean;
  hardwareTranscoding?: boolean;
  log?: FfmpegOptionsConfig["log"];
}

// Build a config + FfmpegOptions pair in one call. We intentionally pass the caller's hardware flags through so the test can observe the resolved state on the
// returned instance's `config` after construction - `configureHwAccel` is free to flip them.
function makeOptions(codecsInit: CodecsInit, flags: MakeOptionsFlags = {}):
{ config: FfmpegOptionsConfig; options: FfmpegOptions } {

  const config: FfmpegOptionsConfig = {

    codecSupport: makeCodecs(codecsInit),
    hardwareDecoding: flags.hardwareDecoding ?? false,
    hardwareTranscoding: flags.hardwareTranscoding ?? false,
    log: flags.log ?? silentLog(),
    name: (): string => "test-camera",
    ...(flags.crop ? { crop: flags.crop } : {})
  };

  return { config, options: new FfmpegOptions(config) };
}

// Platform codec presets. Each captures the minimum codec / accelerator / host combination that makes the targeted FFmpeg hardware path live. Tests spread a preset and
// override only what varies per case (cpuGeneration, host variant for Intel Mac, extra decoders for AV1), so the test body surfaces its *variation* rather than
// re-declaring the shared platform scaffold. The axis that shifts between tests, cpuGeneration, intentionally stays off the presets.

// Intel QSV hardware acceleration. H.264 encode + H.264/HEVC decode are the baseline that makes configureHwAccel autopromote hardware decoding on a generic host.
const QSV_CODECS: CodecsInit = {

  decoders: { h264: ["h264_qsv"], hevc: ["hevc_qsv"] },
  encoders: { h264: ["h264_qsv"] },
  hostSystem: "generic",
  hwAccels: ["qsv"]
};

// Apple VideoToolbox hardware acceleration. `hostSystem` defaults to macOS.Apple; Intel Mac tests override with `{ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }`.
const VIDEOTOOLBOX_CODECS: CodecsInit = {

  encoders: { h264: ["h264_videotoolbox"] },
  hostSystem: "macOS.Apple",
  hwAccels: ["videotoolbox"]
};

// Raspberry Pi V4L2 hardware acceleration. `gpuMem: 256` sits comfortably above the RPI4_GPU_MINIMUM floor; tests that specifically exercise the under-floor fallback
// spread with `{ ...RASPBIAN_CODECS, gpuMem: 64 }`.
const RASPBIAN_CODECS: CodecsInit = {

  encoders: { h264: ["h264_v4l2m2m"] },
  gpuMem: 256,
  hostSystem: "raspbian"
};

// Each platform preset with the HEVC and Opus encoders its host advertises beside its H.264 encoder: libx265 and libopus everywhere, and the platform's hardware HEVC
// encoder where it has one. Each spread keeps the preset's own H.264 list, since configureHwAccel resolves hardware transcoding against it, and an `encoders` override
// without it would turn hardware transcoding off.
const VIDEOTOOLBOX_HEVC_CODECS: CodecsInit = {

  ...VIDEOTOOLBOX_CODECS,
  encoders: { ...VIDEOTOOLBOX_CODECS.encoders, hevc: [ "hevc_videotoolbox", "libx265" ], opus: ["libopus"] }
};

const QSV_HEVC_CODECS: CodecsInit = {

  ...QSV_CODECS,
  encoders: { ...QSV_CODECS.encoders, hevc: [ "hevc_qsv", "libx265" ], opus: ["libopus"] }
};

const RASPBIAN_HEVC_CODECS: CodecsInit = {

  ...RASPBIAN_CODECS,
  encoders: { ...RASPBIAN_CODECS.encoders, hevc: ["libx265"], opus: ["libopus"] }
};

const GENERIC_HEVC_CODECS: CodecsInit = {

  encoders: { hevc: ["libx265"], opus: ["libopus"] },
  hostSystem: "generic"
};

// Hardware-mode presets. Named combinations of the two plugin-level flags (`hardwareDecoding`, `hardwareTranscoding`) that the tests branch on. Software-only
// mode is the default - `makeOptions(codecs)` with no second arg produces it - so it needs no preset. Tests use these three named presets instead of repeating
// hardwareDecoding/hardwareTranscoding booleans per call site.
const HW_FULL:      MakeOptionsFlags = { hardwareDecoding: true,  hardwareTranscoding: true  };
const HW_TRANSCODE: MakeOptionsFlags = { hardwareDecoding: false, hardwareTranscoding: true  };
const HW_DECODE:    MakeOptionsFlags = { hardwareDecoding: true,  hardwareTranscoding: false };

// Canonical HomeKit-shaped encoder options used as the input to streamEncoder / recordEncoder / defaultVideoEncoderOptions. The fields that individual tests vary
// (hardwareDecoding, hardwareTranscoding, smartQuality, fps vs inputFps, etc.) are overridden via the spread in each call.
const BASE_ENCODER_OPTIONS: VideoEncoderOptions = {

  bitrate: 3000,
  fps: 30,
  height: 1080,
  idrInterval: 2,
  inputFps: 30,
  level: H264Level.LEVEL4_0,
  profile: H264Profile.HIGH,
  smartQuality: true,
  width: 1920
};

// The timing arguments every encoded output ends with, H.264 and HEVC alike, written out literally as every whole argument list below expects them.
const TIMING_ARGS = [ "-fps_mode", "passthrough", "-enc_time_base:v", "filter" ];

// Caller-supplied CPU-side filters used by the videoFilters boundary rows. Opaque to the encoder: it runs them after its scaler in caller order, always in system
// memory. More than one entry, so the rows also lock in that the encoder joins them with ", ".
const CALLER_VIDEO_FILTERS = [ "fps=30", "minterpolate=fps=30:mi_mode=mci:mc_mode=aobmc" ];

// Every chain's scaler for the canonical 1920x1080 request, written out literally so no row derives its expectation from the code it checks. The box is the request
// held to the source on each axis, the software scaler fits the source's aspect inside it, and each GPU scaler takes the same arithmetic over iw and ih.
const SCALE_1080P = "scale=w=min(iw\\,1920):h=min(ih\\,1080):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto";
const GPU_FIT_1080P = "w=2*trunc(min(2*round(min(ih\\,1080)*iw/ih/2)\\,min(iw\\,1920))/2):h=2*trunc(min(2*round(min(iw\\,1920)*ih/iw/2)\\,min(ih\\,1080))/2)";
const SCALE_VT_1080P = "scale_vt=" + GPU_FIT_1080P;
const VPP_QSV_1080P = "vpp_qsv=format=nv12:" + GPU_FIT_1080P;

// The same scalers for a 640x360 request, which the HEVC pipeline rows give their smaller target.
const SCALE_360P = "scale=w=min(iw\\,640):h=min(ih\\,360):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto";
const GPU_FIT_360P = "w=2*trunc(min(2*round(min(ih\\,360)*iw/ih/2)\\,min(iw\\,640))/2):h=2*trunc(min(2*round(min(iw\\,640)*ih/iw/2)\\,min(ih\\,360))/2)";
const SCALE_VT_360P = "scale_vt=" + GPU_FIT_360P;
const VPP_QSV_360P = "vpp_qsv=format=nv12:" + GPU_FIT_360P;

// Assert an ordered `-key value` pair is present in the args array. FFmpeg option parsing is strictly positional, so the key and value must appear adjacently.
function assertHasArg(args: readonly string[], key: string, value?: string): void {

  const index = args.indexOf(key);

  assert.notEqual(index, -1, "expected arg " + key + " in " + JSON.stringify(args));

  if(value !== undefined) {

    assert.equal(args[index + 1], value, "expected arg " + key + " to be followed by " + value);
  }
}

// Extract the value that follows `-filter:v` in an FFmpeg args array, asserting it is present. Returns the comma-separated filter chain string so callers can reason
// about filter ordering and substring presence with simple .includes / indexOf checks.
function filterChain(args: readonly string[]): string {

  const index = args.indexOf("-filter:v");

  assert.notEqual(index, -1, "expected a -filter:v arg in " + JSON.stringify(args));

  const chain = args[index + 1];

  assert.ok(chain, "expected -filter:v to be followed by a filter chain");

  return chain;
}

describe("FfmpegOptions - configureHwAccel", () => {

  test("disables hardware decoding when the requested hardware accelerator is missing on macOS", () => {

    // Request hardware decoding on macOS.Apple without advertising the `videotoolbox` accelerator. configureHwAccel's validator path must flip the decoding flag to
    // false and leave the user with software decoding; the side effect is the whole point of the bidirectional flag semantics.
    const { config } = makeOptions({ hostSystem: "macOS.Apple" }, HW_DECODE);

    assert.equal(config.hardwareDecoding, false);
  });

  test("disables both flags on Raspberry Pi when GPU memory is below the minimum threshold", () => {

    // RPI4_GPU_MINIMUM is 128 MB. At 64 MB we are below the floor; both flags fall back to software regardless of what the caller requested.
    const { config } = makeOptions({ ...RASPBIAN_CODECS, gpuMem: 64 }, HW_FULL);

    assert.equal(config.hardwareDecoding, false);
    assert.equal(config.hardwareTranscoding, false);
  });

  test("disables hardware decoding on Raspberry Pi even with enough GPU memory, per the current FFmpeg 7 workaround", () => {

    // The Raspberry Pi branch comments out the decoder validation and unconditionally disables hardware decoding (the h264_v4l2m2m decoder is flaky on FFmpeg 7+). The
    // encoder path stays available when the encoder codec is advertised.
    const { config } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.equal(config.hardwareDecoding, false, "RPi hardware decoding is disabled regardless of GPU memory");
    assert.equal(config.hardwareTranscoding, true, "RPi hardware encoding stays on when the encoder codec is advertised");
  });

  test("turns Intel Quick Sync on automatically when QSV codecs and hwaccel are all present", () => {

    // Generic host + full QSV codec set + qsv hwaccel = autopromote hardware decoding to true even when the caller only asked for hardware transcoding. Exercises the
    // "generic + qsv" autodetect branch.
    const { config } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.equal(config.hardwareDecoding, true, "QSV autopromotes hardware decoding to true");
    assert.equal(config.hardwareTranscoding, true);
  });

  test("falls back to software when the generic host has no QSV support", () => {

    // Both flags must be disabled when nothing QSV-adjacent is advertised. The default-case fallback in the generic branch covers this.
    const { config } = makeOptions({ hostSystem: "generic" }, HW_TRANSCODE);

    assert.equal(config.hardwareTranscoding, false);
    assert.equal(config.hardwareDecoding, false);
  });

  test("disables hardware transcoding on macOS when the h264_videotoolbox encoder is missing", () => {

    // configureHwAccel's transcoding block runs validateEncoder("h264_videotoolbox") on macOS. When the encoder is not advertised by the codec support, the validator
    // flips hardwareTranscoding to false. Decoding is independent - it runs its own validation against hwAccels and is unrelated to the encoder check.
    const { config } = makeOptions({ hostSystem: "macOS.Apple", hwAccels: ["videotoolbox"] }, HW_FULL);

    assert.equal(config.hardwareTranscoding, false, "missing h264_videotoolbox encoder must disable hardware transcoding");
    assert.equal(config.hardwareDecoding, true, "hardware decoding validation is independent of the encoder check");
  });

  test("disables hardware transcoding on Raspberry Pi when the h264_v4l2m2m encoder is missing", () => {

    // On raspbian, validateEncoder("h264_v4l2m2m") gates hardwareTranscoding. Without the encoder the fallback is software transcoding. GPU memory is set above the
    // floor so configureHwAccel reaches the encoder validation step rather than short-circuiting on memory.
    const { config } = makeOptions({ gpuMem: 256, hostSystem: "raspbian" }, HW_FULL);

    assert.equal(config.hardwareTranscoding, false, "missing h264_v4l2m2m encoder must disable hardware transcoding");
    assert.equal(config.hardwareDecoding, false, "RPi hardware decoding is always disabled regardless of the encoder state");
  });

  test("macOS.Intel behaves identically to macOS.Apple (same switch case)", () => {

    // The configureHwAccel switch groups macOS.Apple and macOS.Intel under one case. A parallel test on the Intel variant locks in that grouping so a future refactor
    // that accidentally splits them (e.g., separate Intel-specific validation) surfaces as a test failure.
    const { config } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);

    assert.equal(config.hardwareDecoding, true, "Intel Mac validates against videotoolbox the same way Apple Silicon does");
    assert.equal(config.hardwareTranscoding, true, "Intel Mac validates against h264_videotoolbox the same way Apple Silicon does");
  });
});

describe("FfmpegOptions - audioEncoder", () => {

  test("macOS prefers aac_at with AAC_ELD cbr by default", () => {

    const { options } = makeOptions({ encoders: { aac: ["aac_at"] }, hostSystem: "macOS.Apple" });
    const args = options.audioEncoder();

    assertHasArg(args, "-codec:a", "aac_at");
    assertHasArg(args, "-aac_at_mode", "cbr");
  });

  test("macOS aac_at AAC_LC uses vbr with -q:a 2", () => {

    const { options } = makeOptions({ encoders: { aac: ["aac_at"] }, hostSystem: "macOS.Apple" });
    const args = options.audioEncoder({ codec: AudioRecordingCodecType.AAC_LC });

    assertHasArg(args, "-codec:a", "aac_at");
    assertHasArg(args, "-aac_at_mode", "vbr");
    assertHasArg(args, "-q:a", "2");
  });

  test("macOS falls back to libfdk_aac when aac_at is unavailable", () => {

    // Even on macOS, a missing aac_at encoder forces the default path. We confirm the codec swap and the afterburner flag.
    const { options } = makeOptions({ encoders: { aac: ["libfdk_aac"] }, hostSystem: "macOS.Apple" });
    const args = options.audioEncoder();

    assertHasArg(args, "-codec:a", "libfdk_aac");
    assertHasArg(args, "-afterburner", "1");
  });

  test("non-macOS uses libfdk_aac; AAC_ELD has no vbr flag, AAC_LC adds -vbr 4", () => {

    const { options } = makeOptions({ encoders: { aac: ["libfdk_aac"] }, hostSystem: "generic" });
    const eldArgs = options.audioEncoder({ codec: AudioRecordingCodecType.AAC_ELD });

    assertHasArg(eldArgs, "-codec:a", "libfdk_aac");
    assert.equal(eldArgs.includes("-vbr"), false, "AAC_ELD must not carry -vbr");

    const lcArgs = options.audioEncoder({ codec: AudioRecordingCodecType.AAC_LC });

    assertHasArg(lcArgs, "-vbr", "4");
  });

  test("returns an empty array when no AAC encoder is advertised on a non-macOS host", () => {

    // The default path only emits arguments when libfdk_aac is present; without it, the caller gets an empty array. Tests the "essentially dead in the water" branch.
    const { options } = makeOptions({ hostSystem: "generic" });

    assert.deepEqual(options.audioEncoder(), []);
  });
});

describe("FfmpegOptions - audioDecoder", () => {

  test("is the fixed string \"libfdk_aac\"", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.equal(options.audioDecoder, "libfdk_aac");
  });
});

describe("FfmpegOptions - videoDecoder", () => {

  test("returns empty args when hardware decoding is disabled", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.deepEqual(options.videoDecoder({ inputCodec: "h264" }), []);
  });

  test("returns empty args for an unknown codec regardless of hardware state", () => {

    // An unknown codec resolves hardware decoding off in the pipeline resolver, so the return is empty even on hosts that decode H.264 on hardware, and typos can never
    // leak into argv.
    for(const options of [ makeOptions({ hostSystem: "generic" }).options, makeOptions(QSV_CODECS, HW_TRANSCODE).options,
      makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL).options ]) {

      assert.deepEqual(options.videoDecoder({ inputCodec: "vp9" }), []);
    }
  });

  test("macOS hardware decoder emits -hwaccel videotoolbox", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);
    const args = options.videoDecoder({ inputCodec: "h264" });

    assertHasArg(args, "-hwaccel", "videotoolbox");
  });

  test("macOS keeps decoded frames on the GPU with -hwaccel_output_format videotoolbox_vld when a hardware encoder consumes them", () => {

    // The decoder carries an extra pair of args for explicit output-format selection, emitted for a pipeline whose encoder runs on the GPU too.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.videoDecoder({ inputCodec: "h264" });

    assertHasArg(args, "-hwaccel_output_format", "videotoolbox_vld");
  });

  test("QSV h264 decoder emits -hwaccel qsv, output format qsv, and h264_qsv codec", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.videoDecoder({ inputCodec: "h264" });

    assertHasArg(args, "-hwaccel", "qsv");
    assertHasArg(args, "-hwaccel_output_format", "qsv");
    assertHasArg(args, "-codec:v", "h264_qsv");
  });

  test("QSV AV1 decoding is disabled when the CPU generation is less than 11", () => {

    // AV1 decode on Intel QSV requires 11th-generation silicon or newer. When the probed CPU generation falls below that, the decoder arg list must be empty even
    // though the codec is advertised. This guards the "hardware advertises but silicon cannot" gap that the class narrows deliberately.
    const { options } = makeOptions({

      ...QSV_CODECS,
      cpuGeneration: 10,
      decoders: { ...QSV_CODECS.decoders, av1: ["av1_qsv"] }
    }, HW_TRANSCODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), []);
  });

  test("QSV AV1 decoding is enabled on CPU generation 11 or newer", () => {

    const { options } = makeOptions({

      ...QSV_CODECS,
      cpuGeneration: 12,
      decoders: { ...QSV_CODECS.decoders, av1: ["av1_qsv"] }
    }, HW_TRANSCODE);
    const args = options.videoDecoder({ inputCodec: "av1" });

    assertHasArg(args, "-codec:v", "av1_qsv");
  });

  test("a pipeline that names no source codec describes an H.264 source", () => {

    // The source codec defaults to H.264 on both sides of the pipeline, so omitting it - or the whole pipeline - selects the H.264 decoder.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.videoDecoder(), [ "-hwaccel", "qsv", "-hwaccel_output_format", "qsv", "-codec:v", "h264_qsv" ]);
    assert.deepEqual(options.videoDecoder({ hardwareTranscoding: false }), [ "-hwaccel", "qsv", "-codec:v", "h264_qsv" ]);
  });

  test("normalizes h265 input to hevc", () => {

    // The codec normalization happens before the QSV map lookup. A pipeline can name its source "h265" and get HEVC-QSV args back.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.videoDecoder({ inputCodec: "h265" });

    assertHasArg(args, "-codec:v", "hevc_qsv");
  });

  test("macOS emits identical h264/hevc videotoolbox args (codec-agnostic for supported codecs)", () => {

    // The macOS branch in videoDecoder is codec-agnostic for h264 and hevc - both receive the same -hwaccel videotoolbox args. AV1 is gated separately (see the gate
    // tests below), so it's deliberately NOT asserted equal here.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const h264Args = options.videoDecoder({ inputCodec: "h264" });
    const hevcArgs = options.videoDecoder({ inputCodec: "hevc" });

    assert.deepEqual(h264Args, hevcArgs, "macOS videoDecoder must emit identical args for h264 and hevc");
    assertHasArg(h264Args, "-hwaccel", "videotoolbox");
    assertHasArg(h264Args, "-hwaccel_output_format", "videotoolbox_vld");
  });

  test("macOS AV1 hardware decode is enabled on Apple Silicon M3+ (every condition met)", () => {

    // AV1 hardware decode via VideoToolbox requires: (a) Apple Silicon M3+ (cpuGeneration >= 3), (b) hostSystem macOS.Apple. Each must hold. cpuGeneration mirrors
    // the M-series generation (M3 maps to 3, M4 maps to 4, ...).
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, cpuGeneration: 3 }, HW_FULL);
    const args = options.videoDecoder({ inputCodec: "av1" });

    assertHasArg(args, "-hwaccel", "videotoolbox");
    assertHasArg(args, "-hwaccel_output_format", "videotoolbox_vld");
  });

  test("macOS AV1 hardware decode returns [] on pre-M3 Apple Silicon (cpuGeneration < 3)", () => {

    // M1 and M2 lack AV1 hardware decode. Emitting -hwaccel videotoolbox anyway would cause FFmpeg to either fall back to software or error. Returning [] makes the
    // fallback explicit and safe.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, cpuGeneration: 2 }, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), [], "AV1 on pre-M3 Apple Silicon must return [] so FFmpeg falls back to software decode");
  });

  test("macOS.Intel AV1 hardware decode returns [] (no Intel VT AV1 support ever)", () => {

    // Intel Macs never shipped AV1 hardware decode through VideoToolbox, so the gate returns [] - Intel Mac is a hard "no" for AV1.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), [], "AV1 on Intel Mac must return []");
  });

  test("macOS h264/hevc still emit args on pre-M3 Apple Silicon (the AV1 gate is AV1-specific)", () => {

    // Regression guard: the AV1 gate must not accidentally block h264 or hevc on older silicon. Without this test a future refactor could widen the gate and silently
    // break hardware decode for the common-case codecs on M1 / M2.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, cpuGeneration: 2 }, HW_DECODE);

    assertHasArg(options.videoDecoder({ inputCodec: "h264" }), "-hwaccel", "videotoolbox");
    assertHasArg(options.videoDecoder({ inputCodec: "hevc" }), "-hwaccel", "videotoolbox");
  });

  test("macOS.Intel h264/hevc still emit args (the AV1 gate is AV1-specific)", () => {

    // Same regression guard for Intel Mac: the AV1 gate must not accidentally block h264 or hevc.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_DECODE);

    assertHasArg(options.videoDecoder({ inputCodec: "h264" }), "-hwaccel", "videotoolbox");
    assertHasArg(options.videoDecoder({ inputCodec: "hevc" }), "-hwaccel", "videotoolbox");
  });
});

describe("FfmpegOptions - decoded frame residency", () => {

  // Where a pipeline's decoded frames live follows its next consumer: a hardware decoder feeding a hardware encoder keeps them on the GPU, and one feeding a software
  // encoder hands them over in system memory in the stream's own format. One pipeline description decides both the decoder's output-format flag and the chain's
  // transfers, so these rows drive the decoder and the encoder from the same options object, the way a caller does.
  const softwareEncode: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, hardwareTranscoding: false };

  test("a hardware decode feeding a software encode asks for no GPU output and downloads nothing on a generic QSV host", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.videoDecoder({ ...softwareEncode, inputCodec: "h264" }), [ "-hwaccel", "qsv", "-codec:v", "h264_qsv" ],
      "the decoder hands its frames over in system memory");
    assert.equal(filterChain(options.streamEncoder(softwareEncode)), SCALE_1080P,
      "so the software chain runs on the CPU from its first filter, with no download");
  });

  test("a hardware decode feeding a software encode asks for no GPU output and downloads nothing on macOS", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.deepEqual(options.videoDecoder({ ...softwareEncode, inputCodec: "h264" }), [ "-hwaccel", "videotoolbox" ],
      "the decoder hands its frames over in system memory");
    assert.equal(filterChain(options.streamEncoder(softwareEncode)), SCALE_1080P,
      "so the software chain runs on the CPU from its first filter, with no download");
  });

  test("a configuration that decodes on hardware and encodes in software describes that pipeline when no state is passed", () => {

    // The class config is the default pipeline, so on a decode-only macOS configuration the decoder and the encoder both default to the software-encode pairing.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "h264" }), [ "-hwaccel", "videotoolbox" ], "the decoder hands its frames over in system memory");
    assert.equal(filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS)).includes("hwdownload"), false, "and the software encode it feeds downloads nothing");
  });

  test("a hardware decode feeding a hardware encode still keeps its frames on the GPU", () => {

    const qsv = makeOptions(QSV_CODECS, HW_TRANSCODE).options;
    const macOS = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL).options;

    for(const decoderArgs of [ qsv.videoDecoder({ inputCodec: "h264" }), qsv.videoDecoder({ ...BASE_ENCODER_OPTIONS, inputCodec: "h264" }) ]) {

      assertHasArg(decoderArgs, "-hwaccel_output_format", "qsv");
    }

    for(const decoderArgs of [ macOS.videoDecoder({ inputCodec: "h264" }), macOS.videoDecoder({ ...BASE_ENCODER_OPTIONS, inputCodec: "h264" }) ]) {

      assertHasArg(decoderArgs, "-hwaccel_output_format", "videotoolbox_vld");
    }

    assert.equal(filterChain(qsv.streamEncoder(BASE_ENCODER_OPTIONS)).includes("hwdownload"), false, "the QSV hardware chain stays on the GPU");
    assert.equal(filterChain(macOS.streamEncoder(BASE_ENCODER_OPTIONS)).includes("hwdownload"), false, "and so does the VideoToolbox one");
  });

  test("the decoder resolves the pipeline's flags exactly as the encoders do, so a flag can only be turned off", () => {

    // A decode-only class config: a per-call request for hardware encoding is clamped away, and a per-call opt-out of hardware decoding is honored.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ hardwareTranscoding: true, inputCodec: "h264" }), [ "-hwaccel", "videotoolbox" ],
      "a hardware encode the class config has turned off cannot be requested per call");
    assert.deepEqual(options.videoDecoder({ hardwareDecoding: false, inputCodec: "h264" }), [], "and a pipeline that decodes in software emits no decoder args");
  });

  test("a source the host's hardware decoder cannot take decodes in software on both sides of the pipeline", () => {

    // The codec gate lives in the one pipeline resolver, so the decoder and the encoder read the same answer. A source the hardware cannot take - AV1 before Apple M3,
    // on an Intel Mac, or before 11th-generation Intel silicon, or a codec outside the supported set - gets no hardware decoder args, and the hardware encode it
    // feeds uploads the frames it receives in system memory, with the device that upload needs.
    const cases: { codec: string; host: CodecsInit; init: string; name: string; scaler: string; upload: string }[] = [

      { codec: "av1", host: { ...VIDEOTOOLBOX_CODECS, cpuGeneration: 2 }, init: "videotoolbox=hw", name: "M2",
        scaler: "scale_vt=", upload: "format=nv12, hwupload, " },
      { codec: "av1", host: { ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, init: "videotoolbox=hw", name: "Intel Mac",
        scaler: "scale_vt=", upload: "format=nv12, hwupload, " },
      { codec: "vp9", host: { ...VIDEOTOOLBOX_CODECS, cpuGeneration: 3 }, init: "videotoolbox=hw", name: "an unsupported codec on M3",
        scaler: "scale_vt=", upload: "format=nv12, hwupload, " },
      { codec: "av1", host: { ...QSV_CODECS, cpuGeneration: 10 }, init: "qsv=hw", name: "10th-generation Quick Sync", scaler: "vpp_qsv=", upload: "hwupload, " },
      { codec: "vp9", host: { ...QSV_CODECS, cpuGeneration: 12 }, init: "qsv=hw", name: "an unsupported codec on Quick Sync", scaler: "vpp_qsv=", upload: "hwupload, " }
    ];

    for(const { codec, host, init, name, scaler, upload } of cases) {

      const { options } = makeOptions(host, (host.hostSystem === "generic") ? HW_TRANSCODE : HW_FULL);
      const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, inputCodec: codec };
      const args = options.streamEncoder(pipeline);

      assert.deepEqual(options.videoDecoder(pipeline), [], name + ": the decoder emits no hardware args");
      assert.ok(filterChain(args).startsWith(upload + scaler), name + ": the chain uploads ahead of its GPU scaler - got " + filterChain(args));
      assertHasArg(args, "-init_hw_device", init);
      assert.deepEqual(options.recordEncoder(pipeline), options.streamEncoder({ ...pipeline, smartQuality: false }), name + ": recordings read the same pipeline");
    }
  });

  test("a source the host's hardware decoder can take keeps its frames on the GPU from decoder to encoder", () => {

    // The counterpart rows: AV1 on Apple M3 and on 11th-generation Quick Sync decodes on hardware, so the decoder keeps its frames on the GPU and the chain neither
    // uploads nor initializes a device of its own.
    const cases: { decoder: string[]; host: CodecsInit; name: string }[] = [

      { decoder: [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ], host: { ...VIDEOTOOLBOX_CODECS, cpuGeneration: 3 }, name: "M3" },
      { decoder: [ "-hwaccel", "qsv", "-hwaccel_output_format", "qsv", "-codec:v", "av1_qsv" ], host: { ...QSV_CODECS, cpuGeneration: 11 },
        name: "11th-generation Quick Sync" }
    ];

    for(const { decoder, host, name } of cases) {

      const { options } = makeOptions(host, (host.hostSystem === "generic") ? HW_TRANSCODE : HW_FULL);
      const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, inputCodec: "av1" };
      const args = options.streamEncoder(pipeline);

      assert.deepEqual(options.videoDecoder(pipeline), decoder, name + ": the decoder keeps its frames on the GPU");
      assert.equal(filterChain(args).includes("hwupload"), false, name + ": the chain uploads nothing - got " + filterChain(args));
      assert.equal(args.includes("-init_hw_device"), false, name + ": and initializes no device of its own");
    }
  });

  test("caller filters move a VideoToolbox pipeline's decoded frames into system memory, and leave a Quick Sync pipeline's on the GPU", () => {

    // VideoToolbox's scaler cannot fix its output format, so caller filters run the whole chain on the CPU, starting where the decoder hands its frames over. Quick
    // Sync's scaler fixes the transfer format, so its pipeline keeps the frames on the GPU through the scaler and downloads them after it.
    const withFilters: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS };

    for(const host of [ "macOS.Apple", "macOS.Intel" ]) {

      const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: host }, HW_FULL);
      const gpuOutput = [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ];

      assert.deepEqual(options.videoDecoder({ ...withFilters, inputCodec: "hevc" }), [ "-hwaccel", "videotoolbox" ], host + ": frames reach the chain in system memory");
      assert.deepEqual(options.videoDecoder({ ...withFilters, inputCodec: "hevc", videoFilters: [] }), gpuOutput,
        host + ": an empty filter list keeps the frames on the GPU");
      assert.deepEqual(options.videoDecoder({ inputCodec: "hevc" }), gpuOutput, host + ": omitting the pipeline describes one with no caller filters");
    }

    const qsv = makeOptions(QSV_CODECS, HW_TRANSCODE).options;

    assertHasArg(qsv.videoDecoder({ ...withFilters, inputCodec: "hevc" }), "-hwaccel_output_format", "qsv");
    assert.ok(filterChain(qsv.streamEncoder(withFilters)).startsWith("vpp_qsv=format=nv12:"), "the Quick Sync chain opens with its GPU scaler");
  });
});

describe("FfmpegOptions - hardware decoder refusal", () => {

  // A refusal is the host's hardware decoder declining the stream it was handed, which FfmpegProcess reads on FFmpeg's stderr and reports through
  // markHardwareDecoderRefusal. These rows run on a macOS Apple host with hardware decoding and transcoding on, where an unmarked pipeline keeps its decoded frames
  // on the GPU, and they hold a marked instance to the pipeline its caller would get by passing hardwareDecoding: false.
  const host: CodecsInit = VIDEOTOOLBOX_CODECS;
  const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, inputCodec: "h264" };
  const softwareDecode: VideoEncoderOptions = { ...pipeline, hardwareDecoding: false };

  test("a marked instance decodes in software and uploads to its hardware encoder, exactly as a caller's hardwareDecoding: false", () => {

    const { options } = makeOptions(host, HW_FULL);
    const unmarked = { record: options.recordEncoder(pipeline), stream: options.streamEncoder(pipeline) };
    const expected = { record: options.recordEncoder(softwareDecode), stream: options.streamEncoder(softwareDecode) };

    // The software-decode pipeline differs from the unmarked one on this host, so the equalities below show the mark moving the arguments rather than leaving them.
    assert.notDeepEqual(expected.stream, unmarked.stream, "a caller's software decode uploads where the unmarked pipeline keeps its frames on the GPU");
    assert.notDeepEqual(expected.record, unmarked.record, "and so does the recording built from it");

    options.markHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [], "the marked instance's decoder asks for no hardware decode");
    assert.deepEqual(options.streamEncoder(pipeline), expected.stream, "its livestream encoder takes the software-decode arguments");
    assert.deepEqual(options.recordEncoder(pipeline), expected.record, "and so does its recording encoder");
    assert.equal(filterChain(options.streamEncoder(pipeline)), "format=nv12, hwupload, " + SCALE_VT_1080P, "the chain uploads ahead of the GPU scaler");
    assertHasArg(options.streamEncoder(pipeline), "-init_hw_device", "videotoolbox=hw");
  });

  test("a reset restores the arguments the instance described before the mark", () => {

    const { options } = makeOptions(host, HW_FULL);
    const unmarked = { record: options.recordEncoder(pipeline), stream: options.streamEncoder(pipeline) };

    options.markHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [], "the mark takes the decoder off the hardware");

    options.resetHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ],
      "the reset puts the decoder back on the hardware, its frames kept on the GPU");
    assert.deepEqual(options.streamEncoder(pipeline), unmarked.stream, "the livestream encoder takes its unmarked arguments again");
    assert.deepEqual(options.recordEncoder(pipeline), unmarked.record, "and so does the recording encoder");
  });

  test("a mark leaves config.hardwareDecoding as construction resolved it", () => {

    const { options } = makeOptions(host, HW_FULL);

    options.markHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [], "the mark takes the decoder off the hardware");
    assert.equal(options.config.hardwareDecoding, true, "while the resolved flag still reads what construction resolved");
  });

  test("on an instance resolved without hardware decoding, a mark and a reset leave the decoder in software and the resolved flag false", () => {

    // The caller turns hardware decoding off here, so construction resolves it off on this host, and a reset restores that rather than the hardware decoder.
    const { options } = makeOptions(host, HW_TRANSCODE);

    assert.equal(options.config.hardwareDecoding, false, "construction resolved hardware decoding off");

    options.markHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [], "a mark leaves the decoder in software");
    assert.equal(options.config.hardwareDecoding, false, "and the resolved flag false");

    options.resetHardwareDecoderRefusal();

    assert.deepEqual(options.videoDecoder(pipeline), [], "a reset leaves the decoder in software, as construction resolved it");
    assert.equal(options.config.hardwareDecoding, false, "and the resolved flag false");
  });

  test("hardwareDecoderRefused reads false at construction, true once marked, and false after a reset", () => {

    const { options } = makeOptions(host, HW_FULL);

    assert.equal(options.hardwareDecoderRefused, false, "a new instance carries no refusal");

    options.markHardwareDecoderRefusal();

    assert.equal(options.hardwareDecoderRefused, true, "a mark sets it");

    options.resetHardwareDecoderRefusal();

    assert.equal(options.hardwareDecoderRefused, false, "and a reset clears it");
  });

  // The sentence a mark logs reads the resolved transcoding flag, since a refusal leaves hardware encoding on wherever it was on.
  const sentenceCases: { flags: MakeOptionsFlags; name: string; sentence: string }[] = [

    { flags: HW_FULL, name: "hardware encoding on",
      sentence: "The hardware video decoder could not open this stream. It will be decoded in software, and hardware encoding stays on." },
    { flags: HW_DECODE, name: "software encoding", sentence: "The hardware video decoder could not open this stream. It will be decoded in software." }
  ];

  for(const { flags, name, sentence } of sentenceCases) {

    test("with " + name + ", repeated marks log the sentence once, and a mark after a reset logs it again", () => {

      const log = capturingLog();
      const { options } = makeOptions(host, { ...flags, log });

      // Construction logs its own hardware line, so the reading starts after it.
      const start = log.entries.length;

      options.markHardwareDecoderRefusal();
      options.markHardwareDecoderRefusal();

      assert.deepEqual(linesAt(log.entries.slice(start), "info"), [sentence], "a repeat mark logs nothing more");

      options.resetHardwareDecoderRefusal();
      options.markHardwareDecoderRefusal();

      assert.deepEqual(linesAt(log.entries.slice(start), "info"), [ sentence, sentence ], "a mark after a reset logs the sentence again");
    });
  }
});

describe("FfmpegOptions - 10-bit sources", () => {

  // Every HomeKit stream is 8-bit H.264, so every pipeline has to turn a 10-bit source into 8-bit somewhere FFmpeg can do it. These rows lock in where each path does
  // it: libx264 through its input format, Quick Sync in its GPU scaler, and VideoToolbox in the upload that closes a chain running on the CPU or in the encoder
  // itself when its frames arrive on the GPU. The integration suite at the bottom of this file runs the same argv against real 8-bit and 10-bit sources where the
  // host allows.

  test("every libx264 encode fixes its input to 8-bit yuv420p, whichever host and decoder feed it", () => {

    // libx264 takes 10-bit input too, and a 10-bit source it was handed as-is would ask for a bit depth that no H.264 profile HomeKit requests can carry, so the
    // encoder refuses to open. Each row is a different route into libx264: plain software, a hardware decoder feeding a software encode on each platform, caller
    // filters at the tail, and the Raspberry Pi recording fallback.
    const cases: { args: string[]; name: string }[] = [

      { args: makeOptions({ hostSystem: "generic" }).options.streamEncoder(BASE_ENCODER_OPTIONS), name: "plain software" },
      { args: makeOptions({ hostSystem: "generic" }).options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }),
        name: "plain software with caller filters" },
      { args: makeOptions(QSV_CODECS, HW_TRANSCODE).options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareTranscoding: false }),
        name: "Quick Sync decode feeding libx264" },
      { args: makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE).options.streamEncoder(BASE_ENCODER_OPTIONS),
        name: "VideoToolbox decode feeding libx264" },
      { args: makeOptions(RASPBIAN_CODECS, HW_FULL).options.recordEncoder(BASE_ENCODER_OPTIONS), name: "Raspberry Pi recording fallback" }
    ];

    for(const { args, name } of cases) {

      assertHasArg(args, "-codec:v", "libx264");
      assertHasArg(args, "-pix_fmt", "yuv420p");
      assert.equal(args.filter((arg) => arg === "-pix_fmt").length, 1, name + ": the input format is fixed exactly once");
    }
  });

  test("the Raspberry Pi recording fallback converts through libx264's input format alone", () => {

    // The fallback resolves the hardware encoder it falls back from, but a software encode transfers nothing, so the chain carries no leading format filter of its
    // own - libx264's input format is the one place its 8-bit conversion is decided.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.deepEqual(options.recordEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3000k",
      "-b:v", "3000k",
      ...TIMING_ARGS
    ]);
  });

  test("every Quick Sync chain hands h264_qsv nv12 from its one vpp_qsv, whatever the decode mode, crop, or caller filters", () => {

    // h264_qsv takes only 8-bit surfaces, and vpp_qsv otherwise keeps the input's format, so a 10-bit source would reach the encoder as p010. The scaler fixes nv12 on
    // every path, which also makes the download ahead of caller filters valid, and no path reaches h264_qsv without passing through it.
    for(const crop of [ undefined, { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } ]) {

      const { options } = makeOptions(QSV_CODECS, { ...HW_TRANSCODE, ...(crop ? { crop } : {}) });

      for(const hardwareDecoding of [ undefined, false ]) {

        for(const videoFilters of [ undefined, CALLER_VIDEO_FILTERS ]) {

          const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, ...((hardwareDecoding === undefined) ? {} : { hardwareDecoding }),
            ...(videoFilters ? { videoFilters } : {}) };

          for(const args of [ options.streamEncoder(pipeline), options.recordEncoder(pipeline) ]) {

            const chain = filterChain(args);
            const label = JSON.stringify({ crop: Boolean(crop), hardwareDecoding, videoFilters: Boolean(videoFilters) }) + " - got " + chain;

            assertHasArg(args, "-codec:v", "h264_qsv");
            assert.equal(chain.split("vpp_qsv=").length - 1, 1, "exactly one Quick Sync scaler: " + label);
            assert.ok(chain.includes("vpp_qsv=format=nv12:"), "the scaler fixes nv12: " + label);
            assert.equal(chain.includes("format=same"), false, "no scaler keeps the source's format: " + label);
          }
        }
      }
    }
  });

  test("no VideoToolbox chain downloads frames, because no download fixed to one format can carry a 10-bit source", () => {

    // scale_vt keeps the format of the frames context it was handed, so a download after it could only ever serve one bit depth. Whatever the decode mode, crop, or
    // caller filters, a VideoToolbox chain either stays on the GPU to the encoder or runs on the CPU and uploads at its tail.
    for(const hostSystem of [ "macOS.Apple", "macOS.Intel" ]) {

      for(const crop of [ undefined, { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } ]) {

        const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem }, { ...HW_FULL, ...(crop ? { crop } : {}) });

        for(const hardwareDecoding of [ undefined, false ]) {

          for(const videoFilters of [ undefined, CALLER_VIDEO_FILTERS ]) {

            const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, ...((hardwareDecoding === undefined) ? {} : { hardwareDecoding }),
              ...(videoFilters ? { videoFilters } : {}) };
            const chain = filterChain(options.streamEncoder(pipeline));
            const label = hostSystem + " " + JSON.stringify({ crop: Boolean(crop), hardwareDecoding, videoFilters: Boolean(videoFilters) }) + " - got " + chain;

            assert.equal(chain.includes("hwdownload"), false, "no download: " + label);

            // Wherever the chain uploads, the upload closes a CPU chain or opens a GPU one, and it always converts to the transfer format first.
            if(chain.includes("hwupload")) {

              assert.ok(chain.includes("format=nv12, hwupload"), "the upload converts to nv12 first: " + label);
              assert.ok(chain.endsWith("hwupload") || chain.includes("hwupload, scale_vt="), "the upload closes the chain or feeds scale_vt: " + label);
            }
          }
        }
      }
    }
  });

  test("the decoder, the upload, and the device init agree about where every pipeline's frames are", () => {

    // One pipeline description decides each of them, so they can never disagree. Across every hardware host, source, crop, decode mode, and caller-filter choice: a
    // decoder that keeps its frames on the GPU feeds a chain that neither uploads nor scales in software; a decoder that emits no hardware args
    // feeds a hardware encode that uploads wherever its platform uploads; a chain that uploads initializes the device its upload needs, and only such a chain does;
    // crop always opens the chain on frames in system memory; and caller filters always run in system memory, after any GPU stage has handed its frames back.
    const hosts: { codecs: CodecsInit; flags: MakeOptionsFlags; name: string }[] = [

      { codecs: VIDEOTOOLBOX_CODECS, flags: HW_FULL, name: "macOS.Apple" },
      { codecs: { ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, flags: HW_FULL, name: "macOS.Intel" },
      { codecs: QSV_CODECS, flags: HW_TRANSCODE, name: "Quick Sync" },
      { codecs: RASPBIAN_CODECS, flags: HW_FULL, name: "Raspberry Pi" }
    ];

    // HEVC, which every hardware decoder takes, and AV1 on silicon too old to decode it and on silicon new enough to.
    const sources = [ { cpuGeneration: 2, inputCodec: "hevc" }, { cpuGeneration: 2, inputCodec: "av1" }, { cpuGeneration: 12, inputCodec: "av1" } ];

    for(const { codecs, flags, name } of hosts) {

      // Whether this platform's hardware encode takes frames from system memory through an explicit upload.
      const platformUploads = (name === "Quick Sync") || name.startsWith("macOS");

      for(const { cpuGeneration, inputCodec } of sources) {

        for(const crop of [ undefined, { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } ]) {

          const { options } = makeOptions({ ...codecs, cpuGeneration }, { ...flags, ...(crop ? { crop } : {}) });

          for(const hardwareDecoding of [ undefined, false ]) {

            for(const videoFilters of [ undefined, CALLER_VIDEO_FILTERS ]) {

              const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, ...((hardwareDecoding === undefined) ? {} : { hardwareDecoding }), inputCodec,
                ...(videoFilters ? { videoFilters } : {}) };
              const args = options.streamEncoder(pipeline);
              const chain = filterChain(args);
              const decoderArgs = options.videoDecoder(pipeline);
              const framesOnGpu = decoderArgs.includes("-hwaccel_output_format");
              const label = name + " " + JSON.stringify({ cpuGeneration, crop: Boolean(crop), hardwareDecoding, inputCodec, videoFilters: Boolean(videoFilters) }) +
                " - got " + chain;

              assert.equal(args.includes("-init_hw_device"), chain.includes("hwupload"), "the device is initialized exactly when the chain uploads: " + label);

              if(framesOnGpu) {

                assert.equal(chain.includes("hwupload"), false, "GPU frames are not uploaded: " + label);
                assert.equal(chain.includes("scale="), false, "GPU frames never reach the software scaler: " + label);
              }

              if(!decoderArgs.length && platformUploads) {

                assert.ok(chain.includes("hwupload"), "frames decoded in software are uploaded to the hardware encoder: " + label);
              }

              if(crop) {

                assert.equal(framesOnGpu, false, "a crop keeps the decoded frames in system memory: " + label);
                assert.ok(chain.startsWith("crop="), "crop opens the chain, ahead of every transfer: " + label);
              }

              if(videoFilters) {

                const ahead = chain.slice(0, chain.indexOf(videoFilters[0] ?? ""));

                assert.ok(ahead.lastIndexOf("hwdownload") >= ahead.lastIndexOf("hwupload"), "no upload stands between the caller filters and system memory: " + label);
                assert.ok(!framesOnGpu || ahead.includes("hwdownload"), "GPU frames are downloaded ahead of the caller filters: " + label);
              }
            }
          }
        }
      }
    }
  });
});

describe("FfmpegOptions - streamEncoder (software path)", () => {

  test("falls back to libx264 with smart-quality CRF when hardware transcoding is off", () => {

    const { options } = makeOptions({ hostSystem: "generic" });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });

    assertHasArg(args, "-codec:v", "libx264");
    assertHasArg(args, "-preset", "veryfast");
    assertHasArg(args, "-profile:v", "high");
    assertHasArg(args, "-level:v", "4.0");
    assertHasArg(args, "-bf", "0");
    assertHasArg(args, "-crf", "20");
    assertHasArg(args, "-maxrate", "3064k");
    assertHasArg(args, "-bufsize", "6000k");
  });

  test("libx264 without smart quality uses -b:v and omits -crf", () => {

    const { options } = makeOptions({ hostSystem: "generic" });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

    assertHasArg(args, "-b:v", "3000k");
    assertHasArg(args, "-maxrate", "3000k");
    assert.equal(args.includes("-crf"), false, "non-smart-quality path must not emit -crf");
  });

  test("libx264 fed by a hardware decode runs its whole chain on the CPU with no hwdownload", () => {

    // A hardware decoder feeding a software encode hands its frames over in system memory, so the libx264 chain needs no download ahead of its scale. Exercised on
    // macOS, whose decoder would otherwise keep frames on the GPU.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);
    const chain = filterChain(args);

    assertHasArg(args, "-codec:v", "libx264");
    assert.equal(chain.includes("hwdownload"), false, "libx264 path with HW decode must emit no hwdownload - got " + chain);
    assert.ok(chain.startsWith("scale="), "the chain opens with the CPU-side scale - got " + chain);
  });
});

describe("FfmpegOptions - streamEncoder (hardware paths)", () => {

  test("macOS.Apple hardware path emits h264_videotoolbox with smart-quality q:v 90", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });

    assertHasArg(args, "-codec:v", "h264_videotoolbox");
    assertHasArg(args, "-allow_sw", "1");
    assertHasArg(args, "-realtime", "1");
    assertHasArg(args, "-level:v", "0");
    assertHasArg(args, "-q:v", "90");
  });

  test("macOS.Apple without smart quality uses -b:v instead of -q:v", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

    assertHasArg(args, "-b:v", "3000k");
    assert.equal(args.includes("-q:v"), false);
  });

  test("macOS.Intel hardware path always uses -b:v (no q:v option available)", () => {

    // On Intel-based Macs the hardware API cannot honor a quality constraint, so -b:v is unconditional regardless of smartQuality.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });

    assertHasArg(args, "-codec:v", "h264_videotoolbox");
    assertHasArg(args, "-b:v", "3000k");
    assert.equal(args.includes("-q:v"), false);
  });

  test("macOS hardware encoding only (software decoding) emits -init_hw_device videotoolbox=hw", () => {

    // When hardware transcoding is on but hardware decoding is off, the class initializes the hardware device explicitly. On macOS this is a VideoToolbox device.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false });

    assertHasArg(args, "-init_hw_device", "videotoolbox=hw");
    assertHasArg(args, "-filter_hw_device", "hw");
  });

  test("raspbian hardware path emits h264_v4l2m2m with numeric profile and reset_timestamps", () => {

    // The RPi encoder wants numeric profile values (not "high"/"main" strings) and always sets -reset_timestamps 1. This path also skips level overrides entirely - the
    // v4l2m2m encoder manages levels itself.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);

    assertHasArg(args, "-codec:v", "h264_v4l2m2m");
    assertHasArg(args, "-profile:v", "100");
    assertHasArg(args, "-reset_timestamps", "1");
    assertHasArg(args, "-b:v", "3000k");
  });

  test("generic QSV hardware path emits h264_qsv with smart-quality -global_quality 20", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });

    assertHasArg(args, "-codec:v", "h264_qsv");
    assertHasArg(args, "-level:v", "0");
    assertHasArg(args, "-global_quality", "20");
  });

  test("QSV hardware encoding without hardware decoding emits -init_hw_device qsv=hw", () => {

    // Force software decoding at the options level (the class-level config with QSV autopromotes hardwareDecoding to true) so we exercise the SW-decode + HW-transcode
    // init path.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false });

    assertHasArg(args, "-init_hw_device", "qsv=hw");
  });

  test("hardware-transcoding flag in encoder options is clamped by the class-level capability", () => {

    // Even if the caller passes `hardwareTranscoding: true` in the options, an FfmpegOptions instance constructed with software-only resolved config must fall back to
    // libx264. This is the "options.ts is the single source of truth for resolved capability" contract.
    const { options } = makeOptions({ hostSystem: "generic" });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareTranscoding: true });

    assertHasArg(args, "-codec:v", "libx264");
  });

  test("QSV smart quality holds its quality under a ceiling of twice the target bitrate", () => {

    // FFmpeg honors -global_quality beside a -maxrate only when a -b:v that differs from the ceiling comes with them. Drop the -b:v and it encodes at a fixed quantizer
    // of its own; make the two equal and it encodes at constant bitrate. Either one discards the quality, so we check the relationship at more than one bitrate.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    for(const { bitrate, ceiling, target } of [ { bitrate: 1000, ceiling: "2000k", target: "1936k" }, { bitrate: 2000, ceiling: "4000k", target: "3936k" } ]) {

      const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, bitrate, smartQuality: true });

      assertHasArg(args, "-global_quality", "20");
      assertHasArg(args, "-maxrate", ceiling);
      assertHasArg(args, "-b:v", target);
    }
  });

  test("QSV without smart quality uses constant bitrate instead of -global_quality", () => {

    // When the caller opts out of smart quality, QSV holds the target bitrate: -b:v equal to -maxrate selects constant bitrate.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

    assertHasArg(args, "-b:v", "3000k");
    assertHasArg(args, "-maxrate", "3000k");
    assert.equal(args.includes("-global_quality"), false, "QSV with smartQuality=false must not emit -global_quality");
  });

  test("macOS.Intel hardware path has no smartQuality fork: always -b:v, smartQuality only affects -maxrate headroom", () => {

    // macOS.Intel's hardware encoder lacks a quality-constraint mode, so -b:v is unconditional regardless of smartQuality. smartQuality still affects -maxrate
    // (adds HOMEKIT_STREAMING_HEADROOM when true), but no -q:v ever appears. This locks in both the presence of -b:v and the absence of -q:v across both
    // smartQuality values.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);
    const smartTrue = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });
    const smartFalse = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

    assertHasArg(smartTrue, "-b:v", "3000k");
    assertHasArg(smartTrue, "-maxrate", "3064k");
    assert.equal(smartTrue.includes("-q:v"), false, "macOS.Intel must never emit -q:v regardless of smartQuality - got " + JSON.stringify(smartTrue));

    assertHasArg(smartFalse, "-b:v", "3000k");
    assertHasArg(smartFalse, "-maxrate", "3000k");
    assert.equal(smartFalse.includes("-q:v"), false, "macOS.Intel must never emit -q:v regardless of smartQuality - got " + JSON.stringify(smartFalse));
  });

  test("raspbian hardware path has no smartQuality fork: always -b:v, smartQuality only affects -maxrate headroom", () => {

    // The same guarantee holds for raspbian's v4l2m2m encoder: always -b:v, no quality-constraint mode available. smartQuality only shifts -maxrate.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const smartTrue = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });
    const smartFalse = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

    assertHasArg(smartTrue, "-b:v", "3000k");
    assertHasArg(smartTrue, "-maxrate", "3064k");
    assert.equal(smartTrue.includes("-q:v"), false, "raspbian must never emit -q:v regardless of smartQuality - got " + JSON.stringify(smartTrue));
    assert.equal(smartTrue.includes("-global_quality"), false, "raspbian must never emit -global_quality regardless of smartQuality");

    assertHasArg(smartFalse, "-b:v", "3000k");
    assertHasArg(smartFalse, "-maxrate", "3000k");
    assert.equal(smartFalse.includes("-q:v"), false, "raspbian must never emit -q:v regardless of smartQuality - got " + JSON.stringify(smartFalse));
    assert.equal(smartFalse.includes("-global_quality"), false, "raspbian must never emit -global_quality regardless of smartQuality");
  });

  test("macOS hardware-decode + hardware-transcode omits -init_hw_device (decoder already set it up)", () => {

    // getHardwareDeviceInit only fires when the chain uploads. When both sides are hardware and the chain scales on the GPU, the frames stay on the decoder's device
    // context from end to end and a device of our own would be redundant. This test locks that contract.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);

    assert.equal(args.includes("-init_hw_device"), false, "HW-decode + HW-transcode must not re-init the hardware device");
  });

  test("raspbian software-decode + hardware-transcode omits -init_hw_device (v4l2m2m needs no init)", () => {

    // The raspbian branch in getHardwareDeviceInit is an explicit break - v4l2m2m does not require device initialization. RPi's configureHwAccel force-disables
    // hardwareDecoding, so SW-decode + HW-transcode is the only practical path; asserting no init stands as the contract even as the decoder path evolves.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);

    assert.equal(args.includes("-init_hw_device"), false, "raspbian v4l2m2m hardware path must not emit -init_hw_device");
  });
});

describe("FfmpegOptions - frame-rate changes through the fps filter", () => {

  /* On every H.264 arm the encoder takes every frame the filter graph makes, in the graph's time base, and FFmpeg refuses an output rate beside that, so every arm
   * changes its frame rate through the fps filter, placed by one rule: a lowered rate leads the chain, ahead of crop, any transfer and the scaler; a raised rate
   * follows the scaler, ahead of the caller's filters, a Quick Sync download and the upload that closes a chain on the CPU; and an equal rate adds none. Each case
   * writes out its chain up to and including the scaler and what follows the scaler, and each rate composes them by that rule.
   */

  // A caller filter that cannot be mistaken for the encoder's own fps filter, and the centered quarter-area crop with the filter it renders.
  const callerFilters = ["hflip"];
  const crop = { height: 0.5, width: 0.5, x: 0.25, y: 0.25 };
  const cropFilter = "crop=w=iw*0.5:h=ih*0.5:x=iw*0.25:y=ih*0.25";

  const cases: { codecs: CodecsInit; flags: MakeOptionsFlags; name: string; pipeline?: Partial<VideoEncoderOptions>; scaling: string; tail: string }[] = [

    { codecs: { hostSystem: "generic" }, flags: {}, name: "libx264", scaling: SCALE_1080P, tail: "" },
    { codecs: { hostSystem: "generic" }, flags: {}, name: "libx264 with caller filters", pipeline: { videoFilters: callerFilters }, scaling: SCALE_1080P,
      tail: ", hflip" },
    { codecs: VIDEOTOOLBOX_CODECS, flags: HW_FULL, name: "macOS.Apple with the frames on the GPU", scaling: SCALE_VT_1080P, tail: "" },
    { codecs: VIDEOTOOLBOX_CODECS, flags: HW_FULL, name: "macOS.Apple from a software decode", pipeline: { hardwareDecoding: false },
      scaling: "format=nv12, hwupload, " + SCALE_VT_1080P, tail: "" },
    { codecs: VIDEOTOOLBOX_CODECS, flags: { ...HW_FULL, crop }, name: "macOS.Apple with a crop", scaling: cropFilter + ", format=nv12, hwupload, " + SCALE_VT_1080P,
      tail: "" },
    { codecs: VIDEOTOOLBOX_CODECS, flags: HW_FULL, name: "macOS.Apple with caller filters, the chain on the CPU", pipeline: { videoFilters: callerFilters },
      scaling: SCALE_1080P, tail: ", hflip, format=nv12, hwupload" },
    { codecs: { ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, flags: HW_FULL, name: "macOS.Intel with the frames on the GPU", scaling: SCALE_VT_1080P,
      tail: "" },
    { codecs: RASPBIAN_CODECS, flags: HW_FULL, name: "Raspberry Pi", scaling: "format=yuv420p, " + SCALE_1080P, tail: "" },
    { codecs: RASPBIAN_CODECS, flags: HW_FULL, name: "Raspberry Pi with caller filters", pipeline: { videoFilters: callerFilters },
      scaling: "format=yuv420p, " + SCALE_1080P, tail: ", hflip" },
    { codecs: QSV_CODECS, flags: HW_TRANSCODE, name: "Quick Sync with the frames on the GPU", scaling: VPP_QSV_1080P, tail: "" },
    { codecs: QSV_CODECS, flags: HW_TRANSCODE, name: "Quick Sync from a software decode", pipeline: { hardwareDecoding: false }, scaling: "hwupload, " + VPP_QSV_1080P,
      tail: "" },
    { codecs: QSV_CODECS, flags: HW_TRANSCODE, name: "Quick Sync with caller filters", pipeline: { videoFilters: callerFilters }, scaling: VPP_QSV_1080P,
      tail: ", hwdownload, format=nv12, hflip" }
  ];

  // Each rate against the input's rate, with the chain the rule composes for it.
  const rates: { chain: (scaling: string, tail: string) => string; fps: number; name: string }[] = [

    { chain: (scaling, tail) => "fps=15, " + scaling + tail, fps: 15, name: "a lowered rate leads the chain" },
    { chain: (scaling, tail) => scaling + ", fps=60" + tail, fps: 60, name: "a raised rate follows the scaler" },
    { chain: (scaling, tail) => scaling + tail, fps: 30, name: "an equal rate adds no fps filter" }
  ];

  for(const { codecs, flags, name, pipeline, scaling, tail } of cases) {

    for(const rate of rates) {

      test(name + ": " + rate.name + ", and no output rate is set", () => {

        const { options } = makeOptions(codecs, flags);
        const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, ...pipeline, fps: rate.fps, inputFps: 30 });

        assert.equal(filterChain(args), rate.chain(scaling, tail));
        assert.equal(args.includes("-r"), false, "no argument list sets an output rate - got " + JSON.stringify(args));
      });
    }
  }

  test("every H.264 argument list closes on the timing arguments an HEVC target's output closes on", () => {

    // One definition holds the timing arguments, so on every host and every route into an H.264 encoder, the Raspberry Pi recording fallback among them, the H.264
    // argument list closes exactly as each HEVC target's output does.
    const target: HevcTarget = { bitrate: 2000, fps: 30, height: 1080, idrInterval: 4, peakBitrate: 3000, width: 1920 };
    const hosts: { codecs: CodecsInit; flags: MakeOptionsFlags; name: string }[] = [

      { codecs: GENERIC_HEVC_CODECS, flags: {}, name: "software" },
      { codecs: VIDEOTOOLBOX_HEVC_CODECS, flags: HW_FULL, name: "macOS.Apple" },
      { codecs: { ...VIDEOTOOLBOX_HEVC_CODECS, hostSystem: "macOS.Intel" }, flags: HW_FULL, name: "macOS.Intel" },
      { codecs: RASPBIAN_HEVC_CODECS, flags: HW_FULL, name: "Raspberry Pi" },
      { codecs: QSV_HEVC_CODECS, flags: HW_TRANSCODE, name: "Quick Sync" }
    ];

    for(const { codecs, flags, name } of hosts) {

      const { options } = makeOptions(codecs, flags);
      const hevcTail = (options.hevcPipeline({ inputCodec: "h264", inputFps: 30, targets: [target] }).outputArgs[0] ?? []).slice(-TIMING_ARGS.length);

      assert.deepEqual(hevcTail, TIMING_ARGS, name + ": the HEVC target's output ends with the timing arguments");

      for(const args of [ options.streamEncoder(BASE_ENCODER_OPTIONS), options.recordEncoder(BASE_ENCODER_OPTIONS) ]) {

        assert.deepEqual(args.slice(-TIMING_ARGS.length), hevcTail, name + ": the H.264 argument list closes as the HEVC target's output does - got " +
          JSON.stringify(args));
      }
    }
  });
});

describe("FfmpegOptions - recordEncoder", () => {

  test("defaults to software libx264 on raspbian regardless of hardware transcoding flag", () => {

    // RPi cannot do hardware HKSV recording at present, so recordEncoder intentionally routes to defaultVideoEncoderOptions. This is behavior HKSV relies on.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const args = options.recordEncoder(BASE_ENCODER_OPTIONS);

    assertHasArg(args, "-codec:v", "libx264");
  });

  test("uses streamEncoder on non-raspbian platforms (including hardware paths)", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.recordEncoder(BASE_ENCODER_OPTIONS);

    assertHasArg(args, "-codec:v", "h264_videotoolbox");
  });

  test("always disables smart quality for record encoding", () => {

    // Recording mutates the caller's options - `smartQuality = false` - before delegating. Behavior assertion: the -crf flag that smart-quality libx264 emits must not
    // appear here.
    const { options } = makeOptions({ hostSystem: "generic" });
    const args = options.recordEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: true });

    assert.equal(args.includes("-crf"), false, "record encoding must force smartQuality off, which suppresses -crf");
    assertHasArg(args, "-b:v", "3000k");
  });

  test("delegates to streamEncoder on generic QSV hosts (hardware path reachable through recordEncoder)", () => {

    // recordEncoder's switch has a `default` branch that falls through to streamEncoder. The existing macOS test covers one instance of that delegation; this test
    // exercises the QSV path specifically so regressions that short-circuit the generic branch (e.g., "recordEncoder on generic always routes to libx264") would fail.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const args = options.recordEncoder(BASE_ENCODER_OPTIONS);

    // QSV recordEncoder must route through streamEncoder's QSV branch.
    assertHasArg(args, "-codec:v", "h264_qsv");
    assert.equal(args.includes("-global_quality"), false, "recordEncoder forces smartQuality=false, so QSV's -global_quality must not appear");

    // With smartQuality forced off, -maxrate equals -b:v, so QSV encodes at constant bitrate.
    assertHasArg(args, "-b:v", "3000k");
    assertHasArg(args, "-maxrate", "3000k");
  });
});

describe("FfmpegOptions - cropFilter", () => {

  test("returns a no-op filter when cropping is disabled", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.equal(options.cropFilter, "crop=w=iw*100:h=ih*100:x=iw*0:y=ih*0");
  });

  test("builds a crop filter from the configured rectangle", () => {

    const { options } = makeOptions({ hostSystem: "generic" }, { crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });

    assert.equal(options.cropFilter, "crop=w=iw*0.5:h=ih*0.5:x=iw*0.25:y=ih*0.25");
  });

  test("hardware-path streamEncoder includes the crop filter when configured", () => {

    // Hardware path: crop is spliced into the filter chain ahead of the platform-specific scaler (see streamEncoder's videoFilters construction).
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, { ...HW_FULL, crop: { height: 0.5, width: 0.5, x: 0.0, y: 0.0 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("crop=w=iw*0.5"), "hardware-path filter chain must splice in the configured crop filter - got " + chain);
  });

  test("software-path streamEncoder includes the crop filter when configured", () => {

    // Software path: crop applies uniformly regardless of transcode backend. The libx264 pipeline splices crop between the hardware transfer step and the scale step so
    // the scaler's aspect ratio calculations operate on the cropped region, matching the placement on the hardware path and the snapshot path.
    const { options } = makeOptions({ hostSystem: "generic" }, { crop: { height: 0.5, width: 0.5, x: 0.0, y: 0.0 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("crop=w=iw*0.5"), "software-path filter chain must splice in the configured crop filter - got " + chain);
  });

  test("raspbian hardware path includes the crop filter when configured", () => {

    // Per-platform crop coverage: ensure the hardware-path crop splice is present on raspbian, not just macOS. A refactor that moved the crop splice into a platform
    // handler and forgot to include it in raspbian's handler would go uncaught without this test.
    const { options } = makeOptions(RASPBIAN_CODECS, { ...HW_FULL, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("crop=w=iw*0.5"), "raspbian hardware-path filter chain must splice in the configured crop filter - got " + chain);
  });

  test("QSV hardware path includes the crop filter when configured", () => {

    // Per-platform crop coverage: same rule for the generic QSV hardware path. Crop runs on the frames in system memory, ahead of the upload into vpp_qsv.
    const { options } = makeOptions(QSV_CODECS, { ...HW_TRANSCODE, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("crop=w=iw*0.5"), "QSV hardware-path filter chain must splice in the configured crop filter - got " + chain);
    assert.ok(chain.indexOf("crop=") < chain.indexOf("hwupload"), "crop runs ahead of the upload - got " + chain);
  });

  // Crop ordering rule: `crop` is a CPU-side filter and always sits on the CPU side of any transfer. Tests assert the exact ordering across the crop scenarios on a
  // real transfer-direction matrix, so a future refactor cannot silently emit `[crop, hwdownload, scale]` (which would ask crop to operate on GPU frames) or
  // `[hwupload, crop, scale_vt]` (same problem after upload).

  test("crop ordering (software path, HW-decode + SW-encode): [crop, scale] - the decoder hands frames over on the CPU, so crop leads", () => {

    // A hardware decoder feeding a software encode hands its frames over in system memory, so no transfer leads the chain and crop is its first filter. Exercised on
    // macOS, whose decoder would otherwise keep frames on the GPU.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS,
      { ...HW_DECODE, crop: { height: 0.75, width: 0.75, x: 0.0, y: 0.0 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    const cropIdx = chain.indexOf("crop=w=iw*0.75");
    const scaleIdx = chain.indexOf(SCALE_1080P);

    assert.equal(chain.includes("hwdownload"), false, "no download is needed ahead of crop - got " + chain);
    assert.equal(cropIdx, 0, "crop opens the chain so it operates on the frames the decoder handed over - got " + chain);
    assert.ok(scaleIdx > cropIdx, "scale must follow crop so aspect ratio calculations reflect the cropped region - got " + chain);
  });

  test("crop ordering (software path, SW-decode + SW-encode): [crop, scale] - no transfer, crop first", () => {

    // Fully software pipeline - no transfer emitted. Crop is still first so the scaler operates on the cropped region.
    const { options } = makeOptions({ hostSystem: "generic" }, { crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    const cropIdx = chain.indexOf("crop=w=iw*0.5");
    const scaleIdx = chain.indexOf(SCALE_1080P);

    assert.ok(cropIdx >= 0, "expected crop in chain - got " + chain);
    assert.equal(chain.includes("hwdownload"), false, "no HW decode, so no download filter expected - got " + chain);
    assert.equal(chain.includes("hwupload"), false, "no HW encode, so no upload filter expected - got " + chain);
    assert.ok(scaleIdx > cropIdx, "scale must follow crop - got " + chain);
  });

  test("crop ordering (hardware path, SW-decode + HW-encode): [crop, hwupload, scaler]", () => {

    // Transfer is an upload (CPU->GPU). Crop sits BEFORE upload so it sees CPU frames before they move to the GPU. Exercised on macOS, where the upload filter is
    // `hwupload` and the scaler is `scale_vt`.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS,
      { ...HW_FULL, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const chain = filterChain(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false }));

    const cropIdx = chain.indexOf("crop=w=iw*0.5");
    const uploadIdx = chain.indexOf("hwupload");
    const scalerIdx = chain.indexOf("scale_vt=");

    assert.ok(cropIdx >= 0, "expected crop in chain - got " + chain);
    assert.ok(uploadIdx > cropIdx, "hwupload must follow crop so frames transition GPU-ward AFTER the CPU-side crop - got " + chain);
    assert.ok(scalerIdx > uploadIdx, "scale_vt must follow hwupload so it operates on GPU frames - got " + chain);
  });

  test("crop ordering (hardware path, HW-decode + HW-encode): the decoder hands frames over in system memory, so [crop, hwupload, scaler]", () => {

    // On a GPU frame FFmpeg's crop only records the region in the frame's metadata, which scale_vt never reads, so a crop ahead of scale_vt on GPU frames is silently
    // lost. A configured crop therefore keeps the decoded frames in system memory: crop cuts the region itself, and the chain takes the shape a software decode takes -
    // the upload that converts to the transfer format, then the GPU scaler - with the device that upload needs initialized explicitly.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS,
      { ...HW_FULL, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);

    assert.deepEqual(options.videoDecoder({ ...BASE_ENCODER_OPTIONS, inputCodec: "hevc" }), [ "-hwaccel", "videotoolbox" ],
      "the decoder hands its frames over in system memory");
    assert.equal(filterChain(args), "crop=w=iw*0.5:h=ih*0.5:x=iw*0.25:y=ih*0.25, format=nv12, hwupload, " + SCALE_VT_1080P);
    assertHasArg(args, "-init_hw_device", "videotoolbox=hw");
    assertHasArg(args, "-filter_hw_device", "hw");
  });

  test("crop ordering (Quick Sync, HW-decode + HW-encode): the decoder hands frames over in system memory, so [crop, hwupload, vpp_qsv]", () => {

    // vpp_qsv builds its input region from the link size at the surface's own origin and never reads the crop metadata FFmpeg's crop leaves on a GPU frame, so a crop
    // ahead of it on GPU frames would cut the cropped size from the top-left corner instead of the configured offset. A configured crop keeps the decoded frames in
    // system memory, where crop cuts the region itself before the upload into the Quick Sync scaler.
    const { options } = makeOptions(QSV_CODECS, { ...HW_TRANSCODE, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);

    assert.deepEqual(options.videoDecoder({ ...BASE_ENCODER_OPTIONS, inputCodec: "hevc" }), [ "-hwaccel", "qsv", "-codec:v", "hevc_qsv" ],
      "the decoder hands its frames over in system memory");
    assert.equal(filterChain(args), "crop=w=iw*0.5:h=ih*0.5:x=iw*0.25:y=ih*0.25, hwupload, " + VPP_QSV_1080P);
    assertHasArg(args, "-init_hw_device", "qsv=hw");
    assertHasArg(args, "-filter_hw_device", "hw");
  });
});

describe("FfmpegOptions - hardware transfer filter matrix (upload paths)", () => {

  // The upload branches of getHardwareTransferFilters fire when software decode + hardware transcode is requested. Observed by passing `hardwareDecoding: false` in the
  // encoder options to an instance whose class-level hardwareTranscoding is true. The filter appears inside the streamEncoder's `-filter:v` chain via
  // hardwareFilterChain.

  test("macOS emits hwupload for software-decode + hardware-transcode", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const chain = filterChain(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false }));
    const pinIdx = chain.indexOf("format=nv12");
    const uploadIdx = chain.indexOf("hwupload");

    assert.ok(uploadIdx >= 0, "macOS hardware-transcode-from-software-decode must splice in hwupload - got " + chain);
    assert.ok((pinIdx >= 0) && (pinIdx < uploadIdx), "the nv12 marker must precede hwupload so the frames context carries nv12 - got " + chain);
  });

  test("raspbian emits format=yuv420p for software-decode + hardware-transcode", () => {

    // RPi's upload branch pushes `format=yuv420p` to prime the v4l2m2m encoder's expected input layout. Note that in a real RPi config, hardwareDecoding is always off
    // (configureHwAccel force-disables it), so every RPi hardware-transcode path IS a software-decode-plus-hardware-transcode path - this assertion matters
    // for the common-case RPi filter chain, not a corner case.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("format=yuv420p"), "RPi hardware-transcode must splice in format=yuv420p - got " + chain);
  });

  test("generic QSV host emits hwupload for software-decode + hardware-transcode", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const chain = filterChain(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false }));

    assert.ok(chain.includes("hwupload"), "generic QSV hardware-transcode-from-software-decode must splice in hwupload - got " + chain);
  });
});

describe("FfmpegOptions - scale filter per platform", () => {

  // `hardwareFilterChain` is called from `streamEncoder`'s hardware branch only. Each platform has its own scaler - macOS uses the hardware VideoToolbox scaler
  // (scale_vt), raspbian always uses software scaling, generic with QSV uses the QSV post-processor (vpp_qsv). We observe the chosen scaler by inspecting the
  // streamEncoder filter chain on each platform.

  test("macOS.Apple hardware-transcode uses scale_vt", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes(SCALE_VT_1080P), "macOS hardware path must use scale_vt - got " + chain);
  });

  test("macOS.Intel hardware-transcode uses scale_vt (same branch as Apple)", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes(SCALE_VT_1080P), "Intel Mac must share the scale_vt branch with Apple Silicon - got " + chain);
  });

  test("raspbian hardware-transcode uses software scale (v4l2m2m does not have a hardware scaler)", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.equal(chain.includes("scale_vt="), false);
    assert.equal(chain.includes("vpp_qsv="), false);
    assert.ok(chain.includes(SCALE_1080P), "RPi hardware path must use the software scale filter - got " + chain);
  });

  test("generic QSV hardware-transcode uses vpp_qsv with format=nv12", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const chain = filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS));

    assert.ok(chain.includes("vpp_qsv=format=nv12"), "generic QSV hardware path must use vpp_qsv - got " + chain);
    assert.ok(chain.includes(VPP_QSV_1080P), "vpp_qsv must carry the width and height of the fit rule - got " + chain);
  });
});

describe("FfmpegOptions - the fit rule (fitFilter and every chain's scaler)", () => {

  // Every chain fits its output inside the requested width and height by one rule, and fitFilter hands a consumer that same rule as a scale filter. These rows read
  // the rendering itself; the integration suite below reads the sizes real FFmpeg produces from it.

  test("fitFilter renders the canonical request as the scaler the software chain carries", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.equal(options.fitFilter({ height: 1080, width: 1920 }), SCALE_1080P);
    assert.equal(filterChain(options.streamEncoder(BASE_ENCODER_OPTIONS)), SCALE_1080P, "the software chain scales by fitFilter's rule");
  });

  test("fitFilter writes a portrait request's width and height each into its own slot", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.equal(options.fitFilter({ height: 1280, width: 960 }),
      "scale=w=min(iw\\,960):h=min(ih\\,1280):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto");
  });

  // A request whose width and height differ, so a box built from the wrong dimension shows as a missing or stray expression. Each chain names the scaler it must
  // carry, so a row cannot pass on a chain other than the one it names.
  const request: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, height: 1080, width: 1280 };
  const chains: { args: () => string[]; name: string; scaler: string }[] = [

    { args: () => makeOptions({ hostSystem: "generic" }).options.streamEncoder(request), name: "the generic software chain", scaler: "scale=" },
    { args: () => makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL).options.streamEncoder(request), name: "macOS hardware", scaler: "scale_vt=" },
    { args: () => makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL).options.streamEncoder({ ...request, videoFilters: CALLER_VIDEO_FILTERS }),
      name: "macOS hardware with caller filters", scaler: "scale=" },
    { args: () => makeOptions(RASPBIAN_CODECS, HW_FULL).options.streamEncoder(request), name: "Raspberry Pi hardware", scaler: "scale=" },
    { args: () => makeOptions(QSV_CODECS, HW_TRANSCODE).options.streamEncoder(request), name: "Quick Sync hardware", scaler: "vpp_qsv=" },
    { args: () => makeOptions(RASPBIAN_CODECS, HW_FULL).options.recordEncoder(request), name: "recordEncoder on the Raspberry Pi", scaler: "scale=" },
    { args: () => makeOptions(QSV_CODECS, HW_TRANSCODE).options.recordEncoder(request), name: "recordEncoder on Quick Sync", scaler: "vpp_qsv=" }
  ];

  for(const { args, name, scaler } of chains) {

    test("a 1280x1080 request bounds the width by 1280 and the height by 1080 on " + name, () => {

      const chain = filterChain(args());

      assert.ok(chain.includes(scaler), "expected the " + scaler + " scaler - got " + chain);
      assert.ok(chain.includes("min(iw\\,1280)"), "the width box must read the requested width - got " + chain);
      assert.ok(chain.includes("min(ih\\,1080)"), "the height box must read the requested height - got " + chain);
      assert.equal(chain.includes("min(iw\\,1080)"), false, "the width box must never read the requested height - got " + chain);
    });
  }
});

describe("FfmpegOptions - maxSourcePixels", () => {

  test("caps the stream context at 1080p on raspbian when hardware transcoding is enabled", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.equal(options.maxSourcePixels("stream"), RPI4_HW_TRANSCODE_MAX_PIXELS);
  });

  test("returns Infinity for the stream context when no hardware transcoding is active", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.equal(options.maxSourcePixels("stream"), Infinity);
  });

  test("returns Infinity for the stream context on non-raspbian hosts even with hardware transcoding enabled", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.equal(options.maxSourcePixels("stream"), Infinity);
  });

  test("returns Infinity for the stream context on macOS.Intel with hardware transcoding enabled (only raspbian is capped)", () => {

    // The raspbian-specific cap is the only special case in maxSourcePixels. This test explicitly locks in Intel Mac (distinct from the Apple Silicon case covered
    // above) so the absence of a per-Intel cap is frozen behavior.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);

    assert.equal(options.maxSourcePixels("stream"), Infinity);
  });

  test("returns Infinity for the stream context on generic QSV hosts with hardware transcoding enabled", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.equal(options.maxSourcePixels("stream"), Infinity);
  });

  // Record-context coverage. The headline new fact: HKSV recording is uncapped on every host today, including a fully-hardware Raspberry Pi, because recording
  // software-encodes on the Pi and therefore never touches the GPU pixel ceiling that constrains the live stream.
  test("returns Infinity for the record context on raspbian with full hardware transcoding (recording software-encodes, so it is uncapped)", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.equal(options.maxSourcePixels("record"), Infinity);
  });

  test("returns Infinity for the record context on raspbian with transcode-only hardware (recording software-encodes, so it is uncapped)", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_TRANSCODE);

    assert.equal(options.maxSourcePixels("record"), Infinity);
  });

  test("returns Infinity for the record context on a non-raspbian hardware transcode host", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.equal(options.maxSourcePixels("record"), Infinity);
  });

  // Agreement rule. The ceiling and the encoder choice both derive from hardwareEncodes, so on a fully-hardware Pi the record context must report both an uncapped
  // source (Infinity) AND a software encoder (libx264, never h264_v4l2m2m). Asserting the pair co-located freezes the shared-predicate wiring: a future change that flips
  // one without the other would fail here. This deliberately restates the libx264 fact from the recordEncoder block, kept to the single assertion pair the rule
  // needs.
  test("agreement rule on raspbian: the record context is uncapped AND recordEncoder emits the software encoder", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);
    const args = options.recordEncoder(BASE_ENCODER_OPTIONS);

    assert.equal(options.maxSourcePixels("record"), Infinity);
    assertHasArg(args, "-codec:v", "libx264");
  });

  // Per-call-downgrade regression test, protecting the per-call downgrade path that production code exercises (record.ts passes a per-call hardwareTranscoding flag into
  // recordEncoder). On a non-raspbian hardware-capable host, recordEncoder consults the CLASS predicate (hardware) and delegates to streamEncoder, which then re-resolves
  // the per-call flag to software. Asserting that the per-call downgrade still wins protects the guarantee the whole behavior-neutrality proof rests on: the predicate
  // only gates the short-circuit, never the final encoder choice.
  test("honors a per-call hardwareTranscoding:false downgrade on a non-raspbian hardware host (emits the software encoder)", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const args = options.recordEncoder({ ...BASE_ENCODER_OPTIONS, hardwareTranscoding: false });

    assertHasArg(args, "-codec:v", "libx264");
  });
});

describe("FfmpegOptions - hardwareEncodes", () => {

  // A host that resolves hardware transcoding true and imposes no record-context exclusion (VideoToolbox) runs both contexts on the hardware encoder. This asserts
  // the baseline the marker and the source ceiling both key on.
  test("reports both contexts on the hardware encoder for a resolved-hardware non-raspbian host", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.equal(options.hardwareEncodes("stream"), true);
    assert.equal(options.hardwareEncodes("record"), true);
  });

  // The record-context exclusion asserted: on a fully-hardware Raspberry Pi the live stream runs on h264_v4l2m2m while HKSV recording software-encodes, so the stream
  // context is on the hardware encoder and the record context is not.
  test("excludes only the record context on a fully-hardware raspbian host", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.equal(options.hardwareEncodes("stream"), true);
    assert.equal(options.hardwareEncodes("record"), false);
  });

  // Hardware transcoding resolved off - even on a host whose accelerator is present (VideoToolbox with decode-only) - reports software for both contexts, since the
  // predicate gates on the resolved hardwareTranscoding flag before any per-context rule.
  test("reports software for both contexts when hardware transcoding is resolved off", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);

    assert.equal(options.hardwareEncodes("stream"), false);
    assert.equal(options.hardwareEncodes("record"), false);
  });

  // The resolved-versus-requested distinction asserted: a generic host requests hardware transcoding but advertises no QSV, so configureHwAccel resolves the flag to
  // false and both contexts report software - the caller asked for hardware and the probe said no.
  test("reports software for both contexts when hardware was requested but the probe found no accelerator", () => {

    const { options } = makeOptions({ hostSystem: "generic" }, HW_TRANSCODE);

    assert.equal(options.hardwareEncodes("stream"), false);
    assert.equal(options.hardwareEncodes("record"), false);
  });
});

describe("FfmpegOptions - H.264 profile / level encoding", () => {

  test("BASELINE / MAIN / HIGH profiles map to their canonical string values", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    const baseline = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.BASELINE });

    assertHasArg(baseline, "-profile:v", "baseline");

    const main = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.MAIN });

    assertHasArg(main, "-profile:v", "main");

    const high = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.HIGH });

    assertHasArg(high, "-profile:v", "high");
  });

  test("LEVEL3_1 / LEVEL3_2 / LEVEL4_0 map to their canonical level values on the libx264 path", () => {

    // The libx264 path honors the caller's requested level; only the macOS hardware path overrides to 0.
    const { options } = makeOptions({ hostSystem: "generic" });

    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, level: H264Level.LEVEL3_1 }), "-level:v", "3.1");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, level: H264Level.LEVEL3_2 }), "-level:v", "3.2");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, level: H264Level.LEVEL4_0 }), "-level:v", "4.0");
  });

  test("raspbian hardware path emits numeric profile values (BASELINE=66, MAIN=77, HIGH=100)", () => {

    // The v4l2m2m encoder wants the numeric H.264 profile encoding (66 / 77 / 100), not the "baseline" / "main" / "high" strings. getH264Profile's `numeric=true`
    // branch drives this. Cover all three profile values explicitly.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.BASELINE }), "-profile:v", "66");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.MAIN }), "-profile:v", "77");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.HIGH }), "-profile:v", "100");
  });

  test("macOS hardware path emits string profile values (BASELINE / MAIN / HIGH)", () => {

    // Unlike raspbian, macOS hardware encoders want the string encoding. Cover BASELINE and MAIN explicitly to complement the existing HIGH-only hardware test.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.BASELINE }), "-profile:v", "baseline");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.MAIN }), "-profile:v", "main");
  });

  test("QSV hardware path emits string profile values (BASELINE / MAIN)", () => {

    // QSV uses the same string profile encoding as macOS. Cover BASELINE and MAIN to complement the existing HIGH-only QSV test.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.BASELINE }), "-profile:v", "baseline");
    assertHasArg(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, profile: H264Profile.MAIN }), "-profile:v", "main");
  });
});

describe("FfmpegOptions - command-line snapshots (golden)", () => {

  // Full-arg-list snapshots for canonical platform x mode x codec scenarios. Each asserts the complete, ordered emission via `deepEqual`. These tests complement the
  // per-arg tests elsewhere in the file: per-arg tests verify individual behaviors in isolation and survive emit drift around them, whereas these snapshots catch
  // arg-list drift - a silently-added arg, a reordering, or a derivation change that slipped through - by failing loudly. When the emission shape legitimately
  // changes, updating the affected snapshots is the point: the diff forces the author to confront exactly what shifted.

  test("libx264 software encoder with HomeKit defaults (no crop, no HW)", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("libx264 software encoder with crop configured", () => {

    // Software-path filter-chain rule: on the libx264 path, `crop=...` sits on the CPU side of the filter chain - between the hardware-transfer step (empty here,
    // since this is SW-decode + SW-encode) and the scale filter. Crop always operates on system-memory frames, and the scaler must see the cropped region so aspect
    // ratio math reflects the crop.
    const { options } = makeOptions({ hostSystem: "generic" }, { crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", "crop=w=iw*0.5:h=ih*0.5:x=iw*0.25:y=ih*0.25, " + SCALE_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("libx264 software encoder with HW decode + SW transcode (no download on macOS - the decoder hands frames over on the CPU)", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("macOS.Apple VideoToolbox full HW with HomeKit defaults", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-q:v", "90",
      ...TIMING_ARGS
    ]);
  });

  test("macOS.Apple VideoToolbox SW decode + HW transcode (init_hw_device + hwupload)", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false }), [

      "-init_hw_device", "videotoolbox=hw",
      "-filter_hw_device", "hw",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", "format=nv12, hwupload, " + SCALE_VT_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-q:v", "90",
      ...TIMING_ARGS
    ]);
  });

  test("macOS.Intel VideoToolbox SW decode + HW transcode (init_hw_device + hwupload, Intel case)", () => {

    // macOS.Intel shares getHardwareDeviceInit and hardwareFilterChain branches with macOS.Apple. This snapshot locks the grouping so a future refactor that
    // accidentally splits the Intel case from Apple (e.g., separate Intel-specific init args) fails. Intel uses -b:v always, no -q:v.
    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false }), [

      "-init_hw_device", "videotoolbox=hw",
      "-filter_hw_device", "hw",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", "format=nv12, hwupload, " + SCALE_VT_1080P,
      "-b:v", "3000k",
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      ...TIMING_ARGS
    ]);
  });

  test("macOS.Intel VideoToolbox full HW (b:v not q:v)", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_1080P,
      "-b:v", "3000k",
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      ...TIMING_ARGS
    ]);
  });

  test("raspbian v4l2m2m full HW (numeric profile, reset_timestamps, format=yuv420p upload)", () => {

    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "h264_v4l2m2m",
      "-profile:v", "100",
      "-bf", "0",
      "-noautoscale",
      "-reset_timestamps", "1",
      "-filter:v", "format=yuv420p, " + SCALE_1080P,
      "-b:v", "3000k",
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      ...TIMING_ARGS
    ]);
  });

  test("generic QSV full HW with smart quality (global_quality under its ceiling + vpp_qsv)", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), [

      "-codec:v", "h264_qsv",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", VPP_QSV_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "6000k",
      "-b:v", "5936k",
      "-global_quality", "20",
      ...TIMING_ARGS
    ]);
  });

  test("generic QSV full HW without smart quality (b:v replaces global_quality, no headroom on maxrate)", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false }), [

      "-codec:v", "h264_qsv",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", VPP_QSV_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3000k",
      "-b:v", "3000k",
      ...TIMING_ARGS
    ]);
  });

  test("videoDecoder: AV1 on M3+ Apple Silicon emits VideoToolbox args", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, cpuGeneration: 3 }, HW_FULL);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), [

      "-hwaccel", "videotoolbox",
      "-hwaccel_output_format", "videotoolbox_vld"
    ]);
  });

  test("videoDecoder: AV1 on pre-M3 Apple Silicon returns []", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, cpuGeneration: 2 }, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), []);
  });

  test("videoDecoder: AV1 on Intel Mac returns [] (no VideoToolbox AV1 support ever)", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, HW_DECODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), []);
  });

  test("videoDecoder: AV1 on Intel QSV gen 12 emits QSV args", () => {

    const { options } = makeOptions({

      ...QSV_CODECS,
      cpuGeneration: 12,
      decoders: { ...QSV_CODECS.decoders, av1: ["av1_qsv"] }
    }, HW_TRANSCODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), [

      "-hwaccel", "qsv",
      "-hwaccel_output_format", "qsv",
      "-codec:v", "av1_qsv"
    ]);
  });

  test("videoDecoder: AV1 on Intel QSV gen 10 returns []", () => {

    const { options } = makeOptions({

      ...QSV_CODECS,
      cpuGeneration: 10,
      decoders: { ...QSV_CODECS.decoders, av1: ["av1_qsv"] }
    }, HW_TRANSCODE);

    assert.deepEqual(options.videoDecoder({ inputCodec: "av1" }), []);
  });
});

describe("FfmpegOptions - videoFilters boundary (caller-supplied CPU-side filters)", () => {

  // Full-argv snapshots for the caller-filter boundary. Each row locks in the complete emission via deepEqual so a filter appended in the wrong position, a
  // missing transfer, or a spurious one fails loudly. The platform scalers are the same constants the golden snapshots above read. The caller filters follow the
  // scaler and always run in system memory: after a download on Quick Sync, whose scaler hands its output over in the transfer format, and on VideoToolbox in a chain
  // that runs on the CPU from the decoder onward and uploads at its tail.

  // The caller filters as the encoder appends them: the leading separator that joins them onto a non-empty chain, then the caller's filters comma-joined.
  const callerTail = ", " + CALLER_VIDEO_FILTERS.join(", ");

  // The VideoToolbox chain with caller filters: software scale, the caller's filters, and the upload that converts to the transfer format and closes the chain.
  const vtCpuChain = SCALE_1080P + callerTail + ", format=nv12, hwupload";

  test("software path appends the caller filters at the chain tail with a single separator", () => {

    const { options } = makeOptions({ hostSystem: "generic" });

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P + callerTail,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("software path with hardware decoding needs no download, and the caller filters sit at the tail", () => {

    // A hardware decoder feeding a software encode hands its frames over in system memory, so the chain opens with scale and the caller filters go at the very tail.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_DECODE);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P + callerTail,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("macOS VideoToolbox runs a chain with caller filters on the CPU and uploads at its tail", () => {

    // scale_vt cannot choose its output format, so a 10-bit source decoded on the GPU would reach a download as p010, which no download fixed to one format can emit.
    // With caller filters the decoder hands its frames over in system memory instead, the software scaler and the caller's filters run there, and the chain closes
    // by converting to the transfer format and uploading, with the device that upload needs initialized explicitly.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const pipeline: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS };

    assert.deepEqual(options.videoDecoder({ ...pipeline, inputCodec: "hevc" }), [ "-hwaccel", "videotoolbox" ], "the decoder hands its frames over in system memory");
    assert.deepEqual(options.streamEncoder(pipeline), [

      "-init_hw_device", "videotoolbox=hw",
      "-filter_hw_device", "hw",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", vtCpuChain,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-q:v", "90",
      ...TIMING_ARGS
    ]);
  });

  test("generic QSV bridges a download after vpp_qsv ahead of the caller filters", () => {

    // vpp_qsv runs on the GPU, so the caller filters must be preceded by a download - the row that fails against a platform-blind bridge. The scaler hands its output
    // over in nv12 and the download names nv12, so the two agree for 8-bit and 10-bit sources.
    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-codec:v", "h264_qsv",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", VPP_QSV_1080P + ", hwdownload, format=nv12" + callerTail,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "6000k",
      "-b:v", "5936k",
      "-global_quality", "20",
      ...TIMING_ARGS
    ]);
  });

  test("raspbian keeps its upload transfer, software-scales, and appends the caller filters with no bridge", () => {

    // Raspbian forces software decoding, so the chain opens with the format=yuv420p upload transfer, then software scale. The software scaler is CPU-resident and
    // raspbian's download branch is empty, so the caller filters attach with no bridge.
    const { options } = makeOptions(RASPBIAN_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-codec:v", "h264_v4l2m2m",
      "-profile:v", "100",
      "-bf", "0",
      "-noautoscale",
      "-reset_timestamps", "1",
      "-filter:v", "format=yuv420p, " + SCALE_1080P + callerTail,
      "-b:v", "3000k",
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      ...TIMING_ARGS
    ]);
  });

  test("a SW-decode + HW-transcode macOS chain with caller filters also runs on the CPU and uploads once, at its tail", () => {

    // Software decode paired with hardware transcode already hands the chain its frames in system memory, so caller filters take the same CPU chain as a hardware
    // decode does: software scale, the caller's filters, then the one upload - rather than an upload into the GPU scaler and a download back out for the filters.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-init_hw_device", "videotoolbox=hw",
      "-filter_hw_device", "hw",
      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", vtCpuChain,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-q:v", "90",
      ...TIMING_ARGS
    ]);
  });

  test("a software chain adds no transfer token for the caller filters even with hardware available", () => {

    // The resolved shape is hardwareDecoding false with a per-call hardwareTranscoding: false override, so the call runs the software chain despite the class having
    // hardware available. The hardwareDecoding assertion matters: a decode-true construction would legitimately emit the pre-existing decode-side
    // download. This row isolates the fact that the caller-filter mechanism adds nothing to a software chain - the outcome that replaces the consumer's
    // hand-written raw-hint bridge.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);

    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false, hardwareTranscoding: false, videoFilters: CALLER_VIDEO_FILTERS }), [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P + callerTail,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ]);
  });

  test("macOS hardware argv is byte-identical to the baseline when videoFilters is omitted or empty", () => {

    // The GPU-resident macOS chain must not gain a download bridge or a trailing separator when there are no caller filters. Both the omitted field and an explicit
    // empty array reproduce the baseline argv exactly.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const baseline = [

      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", SCALE_VT_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-q:v", "90",
      ...TIMING_ARGS
    ];

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), baseline);
    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: [] }), baseline);
  });

  test("generic QSV hardware argv is byte-identical to the baseline when videoFilters is omitted or empty", () => {

    const { options } = makeOptions(QSV_CODECS, HW_TRANSCODE);
    const baseline = [

      "-codec:v", "h264_qsv",
      "-profile:v", "high",
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", VPP_QSV_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "6000k",
      "-b:v", "5936k",
      "-global_quality", "20",
      ...TIMING_ARGS
    ];

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), baseline);
    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: [] }), baseline);
  });

  test("plain software argv is byte-identical to the baseline when videoFilters is omitted or empty", () => {

    const { options } = makeOptions({ hostSystem: "generic" });
    const baseline = [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", "high",
      "-level:v", "4.0",
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", SCALE_1080P,
      "-g:v", "60",
      "-bufsize", "6000k",
      "-maxrate", "3064k",
      "-crf", "20",
      ...TIMING_ARGS
    ];

    assert.deepEqual(options.streamEncoder(BASE_ENCODER_OPTIONS), baseline);
    assert.deepEqual(options.streamEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: [] }), baseline);
  });

  test("recordEncoder threads the caller filters through its delegation to streamEncoder", () => {

    // recordEncoder overrides smartQuality and delegates to streamEncoder; the videoFilters are carried by the full options object with no explicit threading.
    // The emitted -filter:v value is asserted exactly to prove the filters survive the delegation.
    const { options } = makeOptions(VIDEOTOOLBOX_CODECS, HW_FULL);
    const chain = filterChain(options.recordEncoder({ ...BASE_ENCODER_OPTIONS, videoFilters: CALLER_VIDEO_FILTERS }));

    assert.equal(chain, vtCpuChain);
  });
});

describe("FfmpegOptions - recordEncoder equivalence with streamEncoder", () => {

  // Contract: on non-raspbian platforms, recordEncoder is pure delegation to streamEncoder with smartQuality forced off. Any drift between the two entry points would
  // surface as a difference in the emitted arg lists. Parametric across each non-raspbian platform preset so the delegation chain stays observable as the code evolves.

  const equivalenceCases: { codecs: CodecsInit; flags: MakeOptionsFlags; name: string }[] = [

    { codecs: { hostSystem: "generic" }, flags: HW_FULL, name: "software libx264 (no HW)" },
    { codecs: VIDEOTOOLBOX_CODECS, flags: HW_FULL, name: "macOS.Apple VideoToolbox full HW" },
    { codecs: { ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, flags: HW_FULL, name: "macOS.Intel VideoToolbox full HW" },
    { codecs: QSV_CODECS, flags: HW_TRANSCODE, name: "generic QSV full HW" }
  ];

  for(const { codecs, flags, name } of equivalenceCases) {

    test("recordEncoder on " + name + " matches streamEncoder({ ...options, smartQuality: false })", () => {

      const { options } = makeOptions(codecs, flags);
      const recordArgs = options.recordEncoder(BASE_ENCODER_OPTIONS);
      const streamArgs = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });

      assert.deepEqual(recordArgs, streamArgs, "recordEncoder and streamEncoder(smartQuality: false) must emit identical arg lists on non-raspbian platforms");
    });
  }

  test("recordEncoder does not mutate the caller's options (safe to pass shared fixtures)", () => {

    // Read-only input contract: recordEncoder must treat the caller's options as immutable so shared fixtures can pass safely across multiple encoder invocations
    // without surprise cross-test pollution. Internally, recordEncoder clones with `{ ...options, smartQuality: false }` rather than mutating; this test locks
    // in the contract so any future shortcut that writes back to the input surfaces as a visible failure.
    const { options } = makeOptions({ hostSystem: "generic" });
    const caller: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, smartQuality: true };

    options.recordEncoder(caller);

    assert.equal(caller.smartQuality, true, "recordEncoder must not mutate its input's smartQuality");
  });
});

describe("FfmpegOptions - post-construction config observability sweep", () => {

  // configureHwAccel mutates `config.hardwareDecoding` and `config.hardwareTranscoding` during construction based on the (platform, advertised codecs, flags) triple.
  // This parametric sweep locks in the resolved state across the canonical (platform preset x mode preset) matrix so any future change to configureHwAccel's resolution
  // rules surfaces as an explicit test-expectation update rather than silently shifting observable behavior.

  interface ResolutionCase {

    codecs: CodecsInit;
    expected: { hardwareDecoding: boolean; hardwareTranscoding: boolean };
    flags: MakeOptionsFlags | undefined;
    name: string;
  }

  const sweepCases: ResolutionCase[] = [

    // Software-only cases: everything falls back to false regardless of what the caller requested.
    { codecs: { hostSystem: "generic" }, expected: { hardwareDecoding: false, hardwareTranscoding: false }, flags: undefined, name: "plain generic + no HW requested" },
    { codecs: { hostSystem: "generic" }, expected: { hardwareDecoding: false, hardwareTranscoding: false }, flags: HW_FULL,
      name: "plain generic + HW_FULL (no QSV advertised)" },
    { codecs: { hostSystem: "generic" }, expected: { hardwareDecoding: false, hardwareTranscoding: false }, flags: HW_TRANSCODE,
      name: "plain generic + HW_TRANSCODE (no QSV advertised)" },

    // macOS VideoToolbox: encoder + hwaccel advertised, so hardware is fully honored.
    { codecs: VIDEOTOOLBOX_CODECS, expected: { hardwareDecoding: true, hardwareTranscoding: true }, flags: HW_FULL, name: "VIDEOTOOLBOX_CODECS + HW_FULL" },
    { codecs: VIDEOTOOLBOX_CODECS, expected: { hardwareDecoding: true, hardwareTranscoding: false }, flags: HW_DECODE, name: "VIDEOTOOLBOX_CODECS + HW_DECODE" },
    { codecs: { ...VIDEOTOOLBOX_CODECS, hostSystem: "macOS.Intel" }, expected: { hardwareDecoding: true, hardwareTranscoding: true }, flags: HW_FULL,
      name: "VIDEOTOOLBOX_CODECS macOS.Intel + HW_FULL" },

    // Raspberry Pi: configureHwAccel force-disables hwDecoding on raspbian even with sufficient GPU memory, per the FFmpeg 7 decoder workaround.
    { codecs: RASPBIAN_CODECS, expected: { hardwareDecoding: false, hardwareTranscoding: true }, flags: HW_FULL,
      name: "RASPBIAN_CODECS + HW_FULL (sufficient GPU memory)" },
    { codecs: { ...RASPBIAN_CODECS, gpuMem: 64 }, expected: { hardwareDecoding: false, hardwareTranscoding: false }, flags: HW_FULL,
      name: "RASPBIAN_CODECS gpuMem: 64 + HW_FULL (below floor)" },

    // Intel QSV: advertising the full QSV codec set autopromotes hardwareDecoding to true even when the caller only asked for transcoding.
    { codecs: QSV_CODECS, expected: { hardwareDecoding: true, hardwareTranscoding: true }, flags: HW_TRANSCODE, name: "QSV_CODECS + HW_TRANSCODE (autopromote)" },
    { codecs: QSV_CODECS, expected: { hardwareDecoding: true, hardwareTranscoding: true }, flags: HW_FULL, name: "QSV_CODECS + HW_FULL" }
  ];

  for(const { codecs, expected, flags, name } of sweepCases) {

    test("configureHwAccel resolves " + name + " to " + JSON.stringify(expected), () => {

      const { config } = makeOptions(codecs, flags);

      assert.equal(config.hardwareDecoding, expected.hardwareDecoding, "hardwareDecoding mismatch for: " + name);
      assert.equal(config.hardwareTranscoding, expected.hardwareTranscoding, "hardwareTranscoding mismatch for: " + name);
    });
  }
});

describe("FfmpegOptions - opusEncoder", () => {

  test("libopus in low-delay mode at 48 kHz, with the default channel count and packet time", () => {

    const { options } = makeOptions(GENERIC_HEVC_CODECS);

    assert.deepEqual(options.opusEncoder({ bitrate: 32 }), [ "-codec:a", "libopus", "-application", "lowdelay", "-frame_duration", "20", "-b:a", "32k", "-ac", "1", "-ar",
      "48000" ]);
  });

  test("the channel count and packet time follow the options", () => {

    const { options } = makeOptions(GENERIC_HEVC_CODECS);

    assert.deepEqual(options.opusEncoder({ bitrate: 64, channels: 2, packetTime: 10 }), [ "-codec:a", "libopus", "-application", "lowdelay", "-frame_duration", "10",
      "-b:a", "64k", "-ac", "2", "-ar", "48000" ]);
  });

  test("a host without libopus answers an empty array", () => {

    const { options } = makeOptions({ encoders: { hevc: ["libx265"] }, hostSystem: "generic" });

    assert.deepEqual(options.opusEncoder({ bitrate: 32 }), []);
  });
});

describe("FfmpegOptions - hevcPipeline (golden)", () => {

  // Whole answers for each arm, written out literally as the H.264 snapshots are. The targets are a full-size target at the input's rate and a smaller one at half of
  // it, so every multi-target row shows the split, a chain that keeps its frames' times and a chain the fps filter re-times.
  const FULL: HevcTarget = { bitrate: 2000, fps: 30, height: 1080, idrInterval: 4, peakBitrate: 3000, width: 1920 };
  const HALF: HevcTarget = { bitrate: 500, fps: 15, height: 360, idrInterval: 4, peakBitrate: 750, width: 640 };
  const PIPELINE: HevcPipelineOptions = { inputCodec: "hevc", inputFps: 30, targets: [ FULL, HALF ] };

  // Each arm's encoder arguments for each target, its keyframe interval counted in frames at the rate the target encodes at.
  const VIDEOTOOLBOX_FULL = [ "-codec:v", "hevc_videotoolbox", "-allow_sw", "1", "-realtime", "1", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "120",
    "-b:v", "2000k", "-maxrate", "3000k", "-bufsize", "4000k" ];
  const VIDEOTOOLBOX_HALF = [ "-codec:v", "hevc_videotoolbox", "-allow_sw", "1", "-realtime", "1", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "60",
    "-b:v", "500k", "-maxrate", "750k", "-bufsize", "1000k" ];
  const QSV_FULL = [ "-codec:v", "hevc_qsv", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "120", "-adaptive_i", "0", "-b:v", "2000k", "-maxrate", "3000k",
    "-bufsize", "4000k" ];
  const QSV_HALF = [ "-codec:v", "hevc_qsv", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "60", "-adaptive_i", "0", "-b:v", "500k", "-maxrate", "750k",
    "-bufsize", "1000k" ];
  const X265_FULL = [ "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "120",
    "-keyint_min", "120", "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=30", "-b:v", "2000k", "-maxrate", "3000k", "-bufsize", "4000k" ];
  const X265_HALF = [ "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "60",
    "-keyint_min", "60", "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=15", "-b:v", "500k", "-maxrate", "750k", "-bufsize", "1000k" ];

  // Every encoded target's output arguments end with its sample-entry tag and the timing arguments, on every arm.
  const TAIL = [ "-tag:v", "hvc1", ...TIMING_ARGS ];

  // The answers more than one row expects: VideoToolbox from frames kept on the GPU, VideoToolbox from a software decode, and libx265 from a software decode.
  const VIDEOTOOLBOX_ON_GPU = {

    decoderArgs: [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ],
    graphArgs: [ "-filter_complex", "[0:v:0]split=2[split0][split1]; [split0]" + SCALE_VT_1080P + "[hevc0]; [split1]fps=15, " + SCALE_VT_360P + "[hevc1]" ],
    outputArgs: [ [ "-map", "[hevc0]", ...VIDEOTOOLBOX_FULL, ...TAIL ], [ "-map", "[hevc1]", ...VIDEOTOOLBOX_HALF, ...TAIL ] ],
    retimed: [ false, true ]
  };

  const VIDEOTOOLBOX_FROM_SOFTWARE_DECODE = {

    decoderArgs: [],
    graphArgs: [ "-init_hw_device", "videotoolbox=hw", "-filter_hw_device", "hw", "-filter_complex", "[0:v:0]format=nv12, hwupload, split=2[split0][split1]; [split0]" +
      SCALE_VT_1080P + "[hevc0]; [split1]fps=15, " + SCALE_VT_360P + "[hevc1]" ],
    outputArgs: [ [ "-map", "[hevc0]", ...VIDEOTOOLBOX_FULL, ...TAIL ], [ "-map", "[hevc1]", ...VIDEOTOOLBOX_HALF, ...TAIL ] ],
    retimed: [ false, true ]
  };

  const X265_FROM_SOFTWARE_DECODE = {

    decoderArgs: [],
    graphArgs: [ "-filter_complex", "[0:v:0]split=2[split0][split1]; [split0]" + SCALE_1080P + "[hevc0]; [split1]fps=15, " + SCALE_360P + "[hevc1]" ],
    outputArgs: [ [ "-map", "[hevc0]", ...X265_FULL, ...TAIL ], [ "-map", "[hevc1]", ...X265_HALF, ...TAIL ] ],
    retimed: [ false, true ]
  };

  test("VideoToolbox with the frames on the GPU from its decoder through the split and scale_vt to hevc_videotoolbox", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline(PIPELINE), VIDEOTOOLBOX_ON_GPU);
  });

  test("Apple silicon with a software decode uploads once ahead of the split for every hardware encode", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, hardwareDecoding: false }), VIDEOTOOLBOX_FROM_SOFTWARE_DECODE);
  });

  test("Apple silicon with a hardware decode and a software encode hands libx265 its frames in system memory", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, hardwareTranscoding: false }), { ...X265_FROM_SOFTWARE_DECODE, decoderArgs: [ "-hwaccel", "videotoolbox" ] });
  });

  test("an Intel Mac takes the same VideoToolbox answer as Apple silicon", () => {

    const { options } = makeOptions({ ...VIDEOTOOLBOX_HEVC_CODECS, hostSystem: "macOS.Intel" }, HW_FULL);

    assert.deepEqual(options.hevcPipeline(PIPELINE), VIDEOTOOLBOX_ON_GPU);
  });

  test("Quick Sync keeps the frames on the GPU from the Quick Sync decoder through the split and vpp_qsv to hevc_qsv", () => {

    const { options } = makeOptions(QSV_HEVC_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.hevcPipeline(PIPELINE), {

      decoderArgs: [ "-hwaccel", "qsv", "-hwaccel_output_format", "qsv", "-codec:v", "hevc_qsv" ],
      graphArgs: [ "-filter_complex", "[0:v:0]split=2[split0][split1]; [split0]" + VPP_QSV_1080P + "[hevc0]; [split1]fps=15, " + VPP_QSV_360P + "[hevc1]" ],
      outputArgs: [ [ "-map", "[hevc0]", ...QSV_FULL, ...TAIL ], [ "-map", "[hevc1]", ...QSV_HALF, ...TAIL ] ],
      retimed: [ false, true ]
    });
  });

  test("Quick Sync with a software decode uploads once ahead of the split for every hardware encode", () => {

    const { options } = makeOptions(QSV_HEVC_CODECS, HW_TRANSCODE);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, hardwareDecoding: false }), {

      decoderArgs: [],
      graphArgs: [ "-init_hw_device", "qsv=hw", "-filter_hw_device", "hw", "-filter_complex", "[0:v:0]hwupload, split=2[split0][split1]; [split0]" + VPP_QSV_1080P +
        "[hevc0]; [split1]fps=15, " + VPP_QSV_360P + "[hevc1]" ],
      outputArgs: [ [ "-map", "[hevc0]", ...QSV_FULL, ...TAIL ], [ "-map", "[hevc1]", ...QSV_HALF, ...TAIL ] ],
      retimed: [ false, true ]
    });
  });

  test("a Raspberry Pi has no hardware HEVC encoder, so it encodes with libx265 from a software decode", () => {

    const { options } = makeOptions(RASPBIAN_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline(PIPELINE), X265_FROM_SOFTWARE_DECODE);
  });

  test("a generic host without Quick Sync encodes with libx265 from a software decode", () => {

    const { options } = makeOptions(GENERIC_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline(PIPELINE), X265_FROM_SOFTWARE_DECODE);
  });

  test("a caller that turns hardware off on Apple silicon gets a software decode and libx265", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, hardwareDecoding: false, hardwareTranscoding: false }), X265_FROM_SOFTWARE_DECODE);
  });

  test("a hardware decoder refusal the instance has recorded decodes in software and uploads for the hardware encodes", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    options.markHardwareDecoderRefusal();

    assert.deepEqual(options.hevcPipeline(PIPELINE), VIDEOTOOLBOX_FROM_SOFTWARE_DECODE);
  });

  test("a configured crop leaves the pipeline's answer exactly as it is without one, frames on the GPU included", () => {

    // The H.264 decoder of the cropped instance hands its frames over in system memory, which shows the crop is live on that instance, while the HEVC pipeline
    // applies no crop and so keeps its frames on the GPU.
    const codecs = VIDEOTOOLBOX_HEVC_CODECS;
    const { options: cropped } = makeOptions(codecs, { ...HW_FULL, crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 } });
    const { options: uncropped } = makeOptions(codecs, HW_FULL);

    assert.deepEqual(cropped.videoDecoder({ inputCodec: "hevc" }), [ "-hwaccel", "videotoolbox" ]);
    assert.deepEqual(cropped.hevcPipeline(PIPELINE), uncropped.hevcPipeline(PIPELINE));
    assert.deepEqual(cropped.hevcPipeline(PIPELINE), VIDEOTOOLBOX_ON_GPU);
  });

  test("one target is the same graph without a split, from frames on the GPU and from a software decode", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, targets: [FULL] }), {

      decoderArgs: [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ],
      graphArgs: [ "-filter_complex", "[0:v:0]" + SCALE_VT_1080P + "[hevc0]" ],
      outputArgs: [[ "-map", "[hevc0]", ...VIDEOTOOLBOX_FULL, ...TAIL ]],
      retimed: [false]
    });

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, hardwareDecoding: false, targets: [FULL] }), {

      decoderArgs: [],
      graphArgs: [ "-init_hw_device", "videotoolbox=hw", "-filter_hw_device", "hw", "-filter_complex", "[0:v:0]format=nv12, hwupload, " + SCALE_VT_1080P + "[hevc0]" ],
      outputArgs: [[ "-map", "[hevc0]", ...VIDEOTOOLBOX_FULL, ...TAIL ]],
      retimed: [false]
    });
  });

  test("a target above the input's rate carries no rate filter and encodes at the input's rate", () => {

    // The target above the input's rate encodes at the input's, so its keyframe interval in frames is the full target's.
    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, targets: [{ ...FULL, fps: 60 }] }), {

      decoderArgs: [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ],
      graphArgs: [ "-filter_complex", "[0:v:0]" + SCALE_VT_1080P + "[hevc0]" ],
      outputArgs: [[ "-map", "[hevc0]", ...VIDEOTOOLBOX_FULL, ...TAIL ]],
      retimed: [false]
    });
  });

  test("targets below the input's rate, at a rate that divides it and at one that does not, each go through the fps filter", () => {

    const { options } = makeOptions(VIDEOTOOLBOX_HEVC_CODECS, HW_FULL);

    assert.deepEqual(options.hevcPipeline({ ...PIPELINE, targets: [ HALF, { ...HALF, fps: 20 } ] }), {

      decoderArgs: [ "-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld" ],
      graphArgs: [ "-filter_complex", "[0:v:0]split=2[split0][split1]; [split0]fps=15, " + SCALE_VT_360P + "[hevc0]; [split1]fps=20, " + SCALE_VT_360P + "[hevc1]" ],
      outputArgs: [
        [ "-map", "[hevc0]", ...VIDEOTOOLBOX_HALF, ...TAIL ],
        [ "-map", "[hevc1]", "-codec:v", "hevc_videotoolbox", "-allow_sw", "1", "-realtime", "1", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", "80", "-b:v",
          "500k", "-maxrate", "750k", "-bufsize", "1000k", ...TAIL ]
      ],
      retimed: [ true, true ]
    });
  });

  test("the libx265 arm states the rate each target encodes at, the input's for a same-rate target and the fps filter's for a reduced one", () => {

    // The first target asks for more than the input's rate, so it encodes at the input's, and the second goes through the fps filter at its own.
    const { options } = makeOptions(GENERIC_HEVC_CODECS, HW_FULL);
    const { outputArgs } = options.hevcPipeline({ inputCodec: "h264", inputFps: 25, targets: [ { ...FULL, fps: 30 }, HALF ] });

    assert.deepEqual(outputArgs.map((args) => args[args.indexOf("-x265-params") + 1]),
      [ "log-level=error:open-gop=0:scenecut=0:fps=25", "log-level=error:open-gop=0:scenecut=0:fps=15" ]);
  });
});

describe("FfmpegOptions - transcodingSupport", () => {

  const cases: { codecs: CodecsInit; expected: { hevcHardwareEncoder: string | null; hevcSoftwareEncoder: string | null; opusEncoder: boolean }; flags: MakeOptionsFlags;
    name: string; }[] = [

    { codecs: VIDEOTOOLBOX_HEVC_CODECS, expected: { hevcHardwareEncoder: "hevc_videotoolbox", hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_FULL,
      name: "Apple silicon" },
    { codecs: { ...VIDEOTOOLBOX_HEVC_CODECS, hostSystem: "macOS.Intel" },
      expected: { hevcHardwareEncoder: "hevc_videotoolbox", hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_FULL, name: "an Intel Mac" },
    { codecs: { ...VIDEOTOOLBOX_CODECS, encoders: { ...VIDEOTOOLBOX_CODECS.encoders, hevc: ["libx265"], opus: ["libopus"] } },
      expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_FULL, name: "a Mac whose FFmpeg has no hevc_videotoolbox" },
    { codecs: QSV_HEVC_CODECS, expected: { hevcHardwareEncoder: "hevc_qsv", hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_TRANSCODE,
      name: "Quick Sync" },
    { codecs: { ...QSV_CODECS, encoders: { ...QSV_CODECS.encoders, hevc: ["libx265"], opus: ["libopus"] } },
      expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_TRANSCODE, name: "Quick Sync whose FFmpeg has no hevc_qsv" },
    { codecs: RASPBIAN_HEVC_CODECS, expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_FULL, name: "a Raspberry Pi" },
    { codecs: GENERIC_HEVC_CODECS, expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_FULL,
      name: "a generic host without Quick Sync" },
    { codecs: VIDEOTOOLBOX_HEVC_CODECS, expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true }, flags: HW_DECODE,
      name: "Apple silicon with hardware transcoding off" },
    { codecs: { hostSystem: "generic" }, expected: { hevcHardwareEncoder: null, hevcSoftwareEncoder: null, opusEncoder: false }, flags: HW_FULL,
      name: "a host whose FFmpeg has neither libx265 nor libopus" }
  ];

  for(const { codecs, expected, flags, name } of cases) {

    test(name + " reports " + JSON.stringify(expected), () => {

      const { options } = makeOptions(codecs, flags);

      assert.deepEqual(options.transcodingSupport, expected);
    });
  }

  test("the hardware encoder the report names is the one the pipeline encodes with", () => {

    const hosts: [ CodecsInit, MakeOptionsFlags ][] = [ [ VIDEOTOOLBOX_HEVC_CODECS, HW_FULL ], [ QSV_HEVC_CODECS, HW_TRANSCODE ], [ RASPBIAN_HEVC_CODECS, HW_FULL ] ];

    for(const [ codecs, flags ] of hosts) {

      const { options } = makeOptions(codecs, flags);
      const [args] = options.hevcPipeline({ inputCodec: "h264", inputFps: 30, targets: [{ bitrate: 500, fps: 30, height: 360, idrInterval: 4, peakBitrate: 750,
        width: 640 }] }).outputArgs;

      assert.equal(args?.[args.indexOf("-codec:v") + 1], options.transcodingSupport.hevcHardwareEncoder ?? "libx265");
    }
  });
});

describe("FfmpegOptions - HEVC and Opus leave the configuration alone", () => {

  test("opusEncoder, hevcPipeline and transcodingSupport write nothing to config, which keeps describing H.264", () => {

    // A host whose hardware HEVC encoder is missing is the case a write would tempt: the pipeline encodes in software there, while the H.264 configuration stays on
    // hardware.
    const hosts: [ CodecsInit, MakeOptionsFlags ][] = [

      [ { ...VIDEOTOOLBOX_CODECS, encoders: { ...VIDEOTOOLBOX_CODECS.encoders, hevc: ["libx265"] } }, HW_FULL ],
      [ QSV_HEVC_CODECS, HW_TRANSCODE ]
    ];

    for(const [ codecs, flags ] of hosts) {

      const { config, options } = makeOptions(codecs, flags);
      const before = { ...config };

      assert.equal(options.transcodingSupport.hevcSoftwareEncoder, "libx265");
      options.opusEncoder({ bitrate: 32 });
      options.hevcPipeline({ inputCodec: "hevc", inputFps: 30, targets: [{ bitrate: 500, fps: 15, height: 360, idrInterval: 4, peakBitrate: 750, width: 640 }] });
      options.hevcPipeline({ hardwareDecoding: false, hardwareTranscoding: false, inputCodec: "h264", inputFps: 30, targets: [{ bitrate: 500, fps: 30, height: 360,
        idrInterval: 4, peakBitrate: 750, width: 640 }] });

      assert.deepEqual(config, before);
      assert.equal(config.hardwareTranscoding, true);
    }
  });
});

describe("FfmpegOptions integration (real ffmpeg binary)", { skip: !ffmpegIntegrationEnabled }, () => {

  // End-to-end integration tests that take arg lists emitted by streamEncoder and spawn the host's real FFmpeg binary to validate them. Unit-level snapshots elsewhere
  // in the file verify the exact arg-list contents; these tests verify the arg lists are semantically correct - FFmpeg parses them without error. The suite runs
  // whenever an FFmpeg binary is discoverable on PATH, and can be forced on or off via FFMPEG_INTEGRATION=1 / FFMPEG_INTEGRATION=0.
  //
  // Each test probes the host's real capabilities first, then skips cases the host cannot exercise (e.g., VideoToolbox on Linux, QSV on macOS). This keeps the test
  // meaningful-or-skipped rather than uniformly-broken on heterogeneous CI.

  // Synthesized silent-black input source. Produces a deterministic 1-second, 1920x1080, 30fps yuv420p stream that FFmpeg can feed into any encoder under test without
  // depending on an external test asset.
  const INPUT_ARGS = [ "-hide_banner", "-nostats", "-f", "lavfi", "-i", "color=black:s=1920x1080:r=30", "-t", "1" ];

  // Output to /dev/null (via the null muxer) so no file is written. Pair with encoder args - the arg list under test goes between INPUT_ARGS and OUTPUT_ARGS.
  const OUTPUT_ARGS = [ "-f", "null", "-" ];

  let realCodecs: FfmpegCodecs;

  before(async (t) => {

    // Probe factory returns either a populated instance or `null` on failure. If probing fails here the integration suite has no useful work to do, so we assert the
    // non-null before threading `realCodecs` into the per-test config below.
    const probed = await FfmpegCodecs.probe({ log: silentLog() }, { signal: t.signal });

    assert.ok(probed, "FfmpegCodecs.probe() must succeed for the integration suite to run");

    realCodecs = probed;
  });

  // Construct FfmpegOptions against the real FfmpegCodecs probe so the encoder path selection reflects the actual host's capabilities and cpuGeneration.
  // The hardware flags are the caller's intent - `configureHwAccel` runs in the constructor and resolves them against real capabilities just as it would in production.
  const buildOptions = (flags: { crop?: FfmpegOptionsConfig["crop"]; hardwareDecoding: boolean; hardwareTranscoding: boolean }): FfmpegOptions => {

    const config: FfmpegOptionsConfig = {

      codecSupport: realCodecs,
      ...(flags.crop ? { crop: flags.crop } : {}),
      hardwareDecoding: flags.hardwareDecoding,
      hardwareTranscoding: flags.hardwareTranscoding,
      log: silentLog(),
      name: (): string => "integration-test"
    };

    return new FfmpegOptions(config);
  };

  // Run the host's FFmpeg with the composed arg list and return the exit code + stderr. Uses execFile so no shell interpolation is possible. A non-zero exit is not a
  // test failure here - callers inspect stderr and the exit code themselves so tests can verify both "FFmpeg accepted the args" and "FFmpeg rejected them with the
  // expected diagnostic."
  const runFfmpeg = async (row: AbortSignal, encoderArgs: readonly string[]): Promise<{ exitCode: number; stderr: string }> => {

    try {

      const { stderr } = await execFileAsync(realCodecs.ffmpegExec, [ ...INPUT_ARGS, ...encoderArgs, ...OUTPUT_ARGS ], { signal: row });

      return { exitCode: 0, stderr };
    } catch(error) {

      // Node's execFile rejection is an ExecException-shaped error carrying stdout/stderr/code beyond the generic Error type that util.promisify exposes; the cast
      // makes that additional shape explicit for the fields this helper actually reads.
      const execError = error as { code?: number; stderr?: string };

      return { exitCode: execError.code ?? -1, stderr: execError.stderr ?? "" };
    }
  };

  test("libx264 software encoder args run cleanly against real FFmpeg", async (t) => {

    // Software-only path is universally available and has no platform gate. We explicitly request no HW to force the libx264 fallback regardless of what the host
    // actually supports.
    const options = buildOptions({ hardwareDecoding: false, hardwareTranscoding: false });
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "libx264 encoder args must be accepted by FFmpeg; stderr: " + result.stderr);
  });

  test("libx264 software encoder with smartQuality=false runs cleanly", async (t) => {

    const options = buildOptions({ hardwareDecoding: false, hardwareTranscoding: false });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, smartQuality: false });
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "libx264 no-smartQuality args must be accepted; stderr: " + result.stderr);
  });

  // Hardware-encode-with-CPU-input scenarios. The synthetic `-f lavfi color=...` input produces CPU-resident frames, so we exercise the "SW decode + HW transcode"
  // path at the encoder-options level (hardwareDecoding: false) which causes streamEncoder to emit `hwupload` / `format=yuv420p` / etc into the filter chain. This is a
  // real production scenario (camera providing an H.264 stream that the plugin software-decodes, then hardware-encodes to HomeKit), and it is the integration scenario
  // that is representable against a CPU input. The "HW decode + HW transcode" path requires a pre-decoded GPU-resident source, which needs a real encoded input asset -
  // out of scope for synthetic integration.

  test("h264_videotoolbox hardware encoder args run cleanly (SW decode + HW transcode; skipped when VideoToolbox is unavailable)", async (t) => {

    if(!realCodecs.hasEncoder("h264", "h264_videotoolbox") || !realCodecs.hasHwAccel("videotoolbox")) {

      t.skip("host does not advertise h264_videotoolbox / videotoolbox");

      return;
    }

    const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false });
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "h264_videotoolbox (SW decode + HW transcode) args must be accepted; stderr: " + result.stderr);
  });

  test("h264_qsv hardware encoder args run cleanly (SW decode + HW transcode; skipped when QSV is unavailable)", async (t) => {

    if(!realCodecs.hasEncoder("h264", "h264_qsv") || !realCodecs.hasHwAccel("qsv")) {

      t.skip("host does not advertise h264_qsv / qsv");

      return;
    }

    const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false });
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "h264_qsv (SW decode + HW transcode) args must be accepted; stderr: " + result.stderr);
  });

  test("h264_v4l2m2m hardware encoder args run cleanly (skipped when v4l2m2m is unavailable)", async (t) => {

    if(!realCodecs.hasEncoder("h264", "h264_v4l2m2m")) {

      t.skip("host does not advertise h264_v4l2m2m");

      return;
    }

    // RPi's configureHwAccel force-disables hardwareDecoding, so the emitted chain already includes `format=yuv420p` upload. No further encoder-options override needed.
    const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "h264_v4l2m2m encoder args must be accepted; stderr: " + result.stderr);
  });

  test("recordEncoder args (smartQuality forced off) run cleanly", async (t) => {

    // recordEncoder's delegation to streamEncoder with smartQuality=false is the production HKSV path. Validates the full HKSV-shaped arg list parses.
    const options = buildOptions({ hardwareDecoding: false, hardwareTranscoding: false });
    const args = options.recordEncoder(BASE_ENCODER_OPTIONS);
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "recordEncoder args must be accepted by FFmpeg; stderr: " + result.stderr);
  });

  test("streamEncoder args with crop filter run cleanly", async (t) => {

    // Regression guard for the crop fix: the software path must produce a filter chain FFmpeg actually parses.
    const config: FfmpegOptionsConfig = {

      codecSupport: realCodecs,
      crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 },
      hardwareDecoding: false,
      hardwareTranscoding: false,
      log: silentLog(),
      name: (): string => "integration-test"
    };
    const options = new FfmpegOptions(config);
    const args = options.streamEncoder(BASE_ENCODER_OPTIONS);
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "streamEncoder + crop args must be accepted by FFmpeg; stderr: " + result.stderr);
  });

  test("caller videoFilters over the VideoToolbox path run cleanly (skipped when VideoToolbox is unavailable)", async (t) => {

    if(!realCodecs.hasEncoder("h264", "h264_videotoolbox") || !realCodecs.hasHwAccel("videotoolbox")) {

      t.skip("host does not advertise h264_videotoolbox / videotoolbox");

      return;
    }

    /* Caller filters run a VideoToolbox chain on the CPU: software scale, the caller's filters, then the conversion to the transfer format and the upload that hands
     * the encoder its frames, with the device that upload needs initialized explicitly. Only a real FFmpeg graph configuration can prove the upload finds its device
     * and the encoder takes what it produces - the unit snapshots lock in the argument order but cannot tell a working chain from a broken one.
     */
    const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });

    // A small request keeps the caller filters' motion interpolation cheap, because the chain scales ahead of them. The chain's shape is what the row proves, and
    // interpolating full-size frames would only slow it.
    const args = options.streamEncoder({ ...BASE_ENCODER_OPTIONS, hardwareDecoding: false, height: 180, videoFilters: CALLER_VIDEO_FILTERS, width: 320 });
    const result = await runFfmpeg(t.signal, args);

    assert.equal(result.exitCode, 0, "VideoToolbox + caller videoFilters args must be accepted by FFmpeg; stderr: " + result.stderr);
  });

  test("snapshot-shaped args decode on VideoToolbox and encode a JPEG from 8-bit H.264 and 10-bit HEVC sources (skipped when VideoToolbox is unavailable)",
    async (t) => {

      if(!realCodecs.hasHwAccel("videotoolbox")) {

        t.skip("host does not advertise videotoolbox");

        return;
      }

      /* A snapshot decodes on hardware and encodes a JPEG in software, so it hands the decoder the software-encode pipeline and receives the frames in system memory in
       * the stream's own format. Both source depths have to come through: 8-bit frames arrive as nv12 and 10-bit frames as p010le, and a download fixed to one format
       * could only ever serve one of them. The fixtures are synthesized into a scratch directory so the test depends on no external asset.
       */
      await using scratch = await makeScratchRoot("hbpu-frame-residency-");
      const fixtures = [

        { codec: "h264", encoder: "libx264", file: join(scratch.path, "8bit.mp4"), label: "8-bit H.264", source: [ "-pix_fmt", "yuv420p" ] },
        { codec: "hevc", encoder: "libx265", file: join(scratch.path, "10bit.mp4"), label: "10-bit HEVC", source: [ "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1" ] }
      ];
      const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });

      for(const { codec, encoder, file, label, source } of fixtures) {

        if(!realCodecs.hasEncoder(codec, encoder)) {

          t.diagnostic("host does not advertise " + encoder + ", so the " + label + " fixture cannot be synthesized");

          continue;
        }

        // eslint-disable-next-line no-await-in-loop
        await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "1",
          "-c:v", encoder, ...source, file ], { signal: t.signal });

        const decoderArgs = options.videoDecoder({ hardwareTranscoding: false, inputCodec: codec });

        assertHasArg(decoderArgs, "-hwaccel", "videotoolbox");
        assert.equal(decoderArgs.includes("-hwaccel_output_format"), false,
          label + ": a software-encode pipeline must not ask the decoder to keep frames on the GPU");

        // eslint-disable-next-line no-await-in-loop
        const { stdout } = await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-nostats", "-loglevel", "error", ...decoderArgs, "-i", file,
          "-fps_mode", "vfr", "-frames:v", "1", "-q:v", "2", "-filter:v", options.fitFilter({ height: 180, width: 320 }), "-f", "image2pipe", "-c:v", "mjpeg",
          "pipe:1" ], { encoding: "buffer", signal: t.signal });

        assert.ok(stdout.length > 0, label + ": the snapshot must produce output");
        assert.deepEqual([ stdout[0], stdout[1] ], [ 0xFF, 0xD8 ], label + ": the output must open with the JPEG start-of-image marker");
      }
    });

  describe("8-bit H.264 output from 8-bit and 10-bit sources", () => {

    /* Every HomeKit stream is 8-bit H.264, so every pipeline shape has to turn a 10-bit source into 8-bit somewhere FFmpeg can do it. Each row hands the library's
     * own decoder and encoder argv one pipeline description, runs them against a synthesized 8-bit H.264 source and a 10-bit HEVC source, and reads the encoded
     * stream back to confirm it is 8-bit H.264. The sources are synthesized once into a scratch directory, so the rows depend on no external asset.
     */
    const SOURCES = [

      { codec: "h264", encoder: "libx264", file: "8bit.mp4", label: "8-bit H.264", source: [ "-pix_fmt", "yuv420p" ] },
      { codec: "hevc", encoder: "libx265", file: "10bit.mp4", label: "10-bit HEVC", source: [ "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1" ] }
    ];

    // AV1 sources for the rows that exercise the hardware decoder's codec gate.
    const AV1_SOURCES = [

      { codec: "av1", encoder: "libsvtav1", file: "8bit-av1.mp4", label: "8-bit AV1", source: [ "-pix_fmt", "yuv420p", "-preset", "10" ] },
      { codec: "av1", encoder: "libsvtav1", file: "10bit-av1.mp4", label: "10-bit AV1", source: [ "-pix_fmt", "yuv420p10le", "-preset", "10" ] }
    ];

    // A HomeKit-shaped request smaller than the sources, so every chain actually scales.
    const PIPELINE: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, height: 240, width: 426 };

    // The folder the sources are synthesized into. Every row reads it, so it outlives each of them: the suite's before hook makes it and its after hook disposes it.
    let scratch: AsyncDisposable & { readonly path: string };

    before(async (t) => {

      scratch = await makeScratchRoot("hbpu-bit-depth-");

      for(const { codec, encoder, file, source } of [ ...SOURCES, ...AV1_SOURCES ]) {

        if(realCodecs.hasEncoder(codec, encoder)) {

          // eslint-disable-next-line no-await-in-loop
          await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-t", "1",
            "-c:v", encoder, ...source, join(scratch.path, file) ], { signal: t.signal });
        }
      }
    });

    after(async () => {

      await scratch[Symbol.asyncDispose]();
    });

    // Encode each source through one pipeline description, its source codec included, and assert each result is 8-bit H.264 at the expected size - the sources fitted
    // inside the pipeline's width and height unless a row crops first. With an input and no output, FFmpeg prints the input's stream layout and exits non-zero, which
    // is all the read-back needs, so the rejection is where the layout comes from.
    //
    // size                              The expected output dimensions. Defaults to the uncropped sources fitted inside the pipeline's width and height.
    // sources                           The sources to encode. Defaults to the 8-bit H.264 and 10-bit HEVC pair.
    const assertEightBitH264 = async (t: TestContext, options: FfmpegOptions, pipeline: VideoEncoderOptions,
      { size = "426x240", sources = SOURCES }: { size?: string; sources?: typeof SOURCES } = {}): Promise<void> => {

      for(const { codec, encoder, file, label } of sources) {

        if(!realCodecs.hasEncoder(codec, encoder)) {

          t.diagnostic("host does not advertise " + encoder + ", so the " + label + " source cannot be synthesized");

          continue;
        }

        const output = join(scratch.path, "encoded-" + file);
        const sourcePipeline: VideoEncoderOptions = { ...pipeline, inputCodec: codec };

        // eslint-disable-next-line no-await-in-loop
        await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-nostats", "-loglevel", "error", "-y", ...options.videoDecoder(sourcePipeline), "-i",
          join(scratch.path, file), ...options.streamEncoder(sourcePipeline), "-an", "-frames:v", "15", "-f", "mp4", output ], { signal: t.signal });

        // eslint-disable-next-line no-await-in-loop
        const { stderr } = await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-i", output ], { signal: t.signal })
          .catch((error: unknown) => error as { stderr: string });
        const stream = stderr.split("\n").find((line) => line.includes("Video:")) ?? "";

        assert.ok(stream.includes("Video: h264"), label + ": the output must be H.264 - got " + stream);
        assert.match(stream, /, yuv420p[(,]/, label + ": the output must be 8-bit 4:2:0 - got " + stream);
        assert.ok(stream.includes(", " + size), label + ": the output must be " + size + " - got " + stream);
      }
    };

    // Whether this host can exercise the VideoToolbox rows at all.
    const hasVideoToolbox = (): boolean => realCodecs.hasEncoder("h264", "h264_videotoolbox") && realCodecs.hasHwAccel("videotoolbox");

    test("libx264 fed by a software decoder", async (t) => {

      await assertEightBitH264(t, buildOptions({ hardwareDecoding: false, hardwareTranscoding: false }), PIPELINE);
    });

    test("libx264 fed by a VideoToolbox decoder (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      await assertEightBitH264(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { ...PIPELINE, hardwareTranscoding: false });
    });

    test("VideoToolbox decode and encode with frames on the GPU (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      await assertEightBitH264(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), PIPELINE);
    });

    test("VideoToolbox decode and encode with caller filters, the chain on the CPU (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      await assertEightBitH264(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { ...PIPELINE, videoFilters: CALLER_VIDEO_FILTERS });
    });

    test("software decode and VideoToolbox encode, with and without caller filters (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });

      await assertEightBitH264(t, options, { ...PIPELINE, hardwareDecoding: false });
      await assertEightBitH264(t, options, { ...PIPELINE, hardwareDecoding: false, videoFilters: CALLER_VIDEO_FILTERS });
    });

    // Read the fit rule's output through real FFmpeg on libx264 from a software decode, then on VideoToolbox with the frames on the GPU and with caller filters
    // running the chain on the CPU. The VideoToolbox paths are reported and passed over where this host cannot exercise them.
    const assertFitsEveryPath = async (t: TestContext, pipeline: VideoEncoderOptions, size: string): Promise<void> => {

      await assertEightBitH264(t, buildOptions({ hardwareDecoding: false, hardwareTranscoding: false }), pipeline, { size });

      if(!hasVideoToolbox()) {

        t.diagnostic("host does not advertise h264_videotoolbox / videotoolbox, so the VideoToolbox paths are not exercised");

        return;
      }

      const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });

      await assertEightBitH264(t, options, pipeline, { size });
      await assertEightBitH264(t, options, { ...pipeline, videoFilters: CALLER_VIDEO_FILTERS }, { size });
    };

    test("a request narrower than the sources' aspect fits them to its width, on libx264 and VideoToolbox", async (t) => {

      // A 320x240 request is narrower than the sources' 16:9 aspect, so the width limits the fit: 640x360 comes out 320x180, inside the request on each axis.
      await assertFitsEveryPath(t, { ...PIPELINE, height: 240, width: 320 }, "320x180");
    });

    test("a request larger than the sources leaves them at their own size, on libx264 and VideoToolbox", async (t) => {

      // A 1920x1080 request exceeds the 640x360 sources on each axis, and the box held to the source keeps every scaler from upscaling them.
      await assertFitsEveryPath(t, { ...PIPELINE, height: 1080, width: 1920 }, "640x360");
    });

    test("VideoToolbox decode and encode with a crop, which the chain cuts on frames in system memory (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      // The centered quarter of each 640x360 source is 320x180, which already fits inside the requested size, so an honored crop comes out at 320x180. A crop lost on
      // GPU frames would leave the full frame to be scaled to 426x240 instead.
      const options = buildOptions({ crop: { height: 0.5, width: 0.5, x: 0.25, y: 0.25 }, hardwareDecoding: true, hardwareTranscoding: true });

      await assertEightBitH264(t, options, PIPELINE, { size: "320x180" });
      await assertEightBitH264(t, options, { ...PIPELINE, videoFilters: CALLER_VIDEO_FILTERS }, { size: "320x180" });
    });

    test("AV1 decodes in software and uploads where VideoToolbox cannot take it, and stays on the GPU where it can (skipped when VideoToolbox is unavailable)",
      async (t) => {

        if(!hasVideoToolbox()) {

          t.skip("host does not advertise h264_videotoolbox / videotoolbox");

          return;
        }

        /* A pre-M3 Mac's capabilities, pointed at this host's FFmpeg binary: the library emits exactly the argv such a Mac receives - software AV1 decode feeding an
         * upload into scale_vt - and that argv runs here whatever this host's own silicon. The second pass takes this host's own capabilities, so on an M3 or newer
         * it exercises AV1 decoding on the GPU, and elsewhere the same software shape again.
         */
        const preM3 = new FfmpegOptions({

          codecSupport: makeCodecs({ cpuGeneration: 2, encoders: { h264: ["h264_videotoolbox"] }, ffmpegExec: realCodecs.ffmpegExec,
            hostSystem: "macOS.Apple", hwAccels: ["videotoolbox"] }),
          hardwareDecoding: true,
          hardwareTranscoding: true,
          log: silentLog(),
          name: (): string => "integration-test"
        });

        assert.deepEqual(preM3.videoDecoder({ ...PIPELINE, inputCodec: "av1" }), [], "a pre-M3 Mac decodes AV1 in software");

        await assertEightBitH264(t, preM3, PIPELINE, { sources: AV1_SOURCES });
        await assertEightBitH264(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), PIPELINE, { sources: AV1_SOURCES });
      });
  });

  describe("every frame of an unevenly timed source", () => {

    /* A camera's frame times rarely sit on an even grid, and a camera's stream reaches FFmpeg through standard input, where FFmpeg guesses the input's rate from the
     * first frames it reads. Each row encodes a source whose frames sit off their even grid by up to a quarter of a frame interval, fragmented one frame per fragment
     * and fed through standard input, and writes MP4, which keeps the times the encoder hands it: the null muxer passes every frame through and would hide a frame
     * FFmpeg drops. Each output's frames are counted from the file itself. At the input's rate the output keeps every frame, and at a lowered and a raised rate it
     * carries the fps filter's count. The arm the row means to exercise is checked first, so a row cannot pass on another arm than the one it names.
     */
    const FRAMES = 240;

    // Each rate's expected count. A raised rate doubles the source's frames and adds one, because the source's last frame ends just past the point where the doubled
    // grid closes.
    const RATES = [ { count: FRAMES, fps: 30 }, { count: FRAMES / 2, fps: 15 }, { count: (FRAMES * 2) + 1, fps: 60 } ];

    // A HomeKit-shaped request smaller than the source, so every chain scales, and a caller filter that keeps every frame.
    const PIPELINE: VideoEncoderOptions = { ...BASE_ENCODER_OPTIONS, height: 240, width: 426 };
    const callerFilters = ["hflip"];

    // The folder the outputs are written to and the source every row encodes, which outlive each row: the suite's before hook makes them and its after hook disposes
    // the folder.
    let scratch: AsyncDisposable & { readonly path: string };
    let source: Buffer | undefined;

    before(async (t) => {

      scratch = await makeScratchRoot("hbpu-uneven-");

      if(!realCodecs.hasEncoder("h264", "libx264")) {

        return;
      }

      // settb=..., setpts=...             Move each frame of the test pattern off its grid point by up to a quarter of a frame interval on a 90 kHz time base, the
      //                                   same way on every run.
      // -fps_mode, -enc_time_base:v       Keep every frame at exactly that time.
      // -movflags ...                     Fragment the stream one frame per fragment.
      const { stdout } = await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-nostats", "-loglevel", "error", "-f", "lavfi", "-i",
        "testsrc2=size=640x360:rate=30", "-frames:v", FRAMES.toString(), "-filter:v", "settb=1/90000, setpts='N*3000+random(0)*1440-720'", "-codec:v", "libx264", "-bf",
        "0", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", "-enc_time_base:v", "1:90000", "-video_track_timescale", "90000", "-movflags",
        "empty_moov+default_base_moof+frag_every_frame", "-f", "mp4", "pipe:1" ], { encoding: "buffer", maxBuffer: 1 << 26, signal: t.signal });

      source = stdout;
    });

    after(async () => {

      await scratch[Symbol.asyncDispose]();
    });

    // Count the video frames an output file holds, one framecrc line for each packet read back from the file.
    const countFrames = async (row: AbortSignal, file: string): Promise<number> => {

      const { stdout } = await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-loglevel", "error", "-i", file, "-map", "0:v:0", "-codec", "copy", "-f",
        "framecrc", "-" ], { maxBuffer: 1 << 24, signal: row });

      return stdout.split("\n").filter((line) => (line.length > 0) && !line.startsWith("#")).length;
    };

    // Encode the source at each rate through one pipeline description, fed through standard input to an MP4 file, and count each output's frames.
    //
    // encoder                           The H.264 encoder the row's pipeline must name.
    // framesOnGpu                       Whether the row's pipeline keeps the decoded frames on the GPU.
    const assertEveryFrame = async (t: TestContext, options: FfmpegOptions, pipeline: VideoEncoderOptions,
      { encoder, framesOnGpu }: { encoder: string; framesOnGpu: boolean }): Promise<void> => {

      const input = source;

      if(!input) {

        t.skip("host does not advertise libx264, so the source cannot be synthesized");

        return;
      }

      for(const { count, fps } of RATES) {

        const rated: VideoEncoderOptions = { ...pipeline, fps };
        const decoderArgs = options.videoDecoder(rated);
        const encoderArgs = options.streamEncoder(rated);
        const output = join(scratch.path, "uneven-" + fps.toString() + ".mp4");
        const label = encoder + " at " + fps.toString() + " fps";

        assert.equal(decoderArgs.includes("-hwaccel_output_format"), framesOnGpu, label + ": the decoded frames must be where the row expects them");
        assertHasArg(encoderArgs, "-codec:v", encoder);

        // eslint-disable-next-line no-await-in-loop
        await using encode: FfmpegExec = new FfmpegExec(options, { args: [ "-hide_banner", "-nostats", "-loglevel", "error", "-y", ...decoderArgs, "-f", "mp4", "-i",
          "pipe:0", ...encoderArgs, "-f", "mp4", output ], signal: t.signal, stdin: input });

        // eslint-disable-next-line no-await-in-loop
        const { exitCode, stderrLog } = await encode.result();

        assert.equal(exitCode, 0, label + ": FFmpeg must encode the source - " + stderrLog.join(" "));

        // eslint-disable-next-line no-await-in-loop
        assert.equal(await countFrames(t.signal, output), count, label + ": the output must carry " + count.toString() + " frames");
      }
    };

    // Whether this host can exercise the VideoToolbox rows at all.
    const hasVideoToolbox = (): boolean => realCodecs.hasEncoder("h264", "h264_videotoolbox") && realCodecs.hasHwAccel("videotoolbox");

    test("libx264 keeps every frame", async (t) => {

      await assertEveryFrame(t, buildOptions({ hardwareDecoding: false, hardwareTranscoding: false }), PIPELINE, { encoder: "libx264", framesOnGpu: false });
    });

    test("VideoToolbox keeps every frame with the frames on the GPU (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      await assertEveryFrame(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), PIPELINE, { encoder: "h264_videotoolbox", framesOnGpu: true });
    });

    test("VideoToolbox keeps every frame after an upload ahead of scale_vt, from a software decode (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise h264_videotoolbox / videotoolbox");

        return;
      }

      await assertEveryFrame(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { ...PIPELINE, hardwareDecoding: false },
        { encoder: "h264_videotoolbox", framesOnGpu: false });
    });

    test("VideoToolbox keeps every frame after the upload that closes a chain on the CPU, with caller filters (skipped when VideoToolbox is unavailable)",
      async (t) => {

        if(!hasVideoToolbox()) {

          t.skip("host does not advertise h264_videotoolbox / videotoolbox");

          return;
        }

        await assertEveryFrame(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { ...PIPELINE, videoFilters: callerFilters },
          { encoder: "h264_videotoolbox", framesOnGpu: false });
      });
  });

  describe("HEVC and Opus outputs from 8-bit and 10-bit sources", () => {

    /* Each row hands `hevcPipeline` one description, runs its answer against a synthesized 8-bit H.264 source and a 10-bit HEVC source with each target's sound
     * encoded to Opus beside it, and reads every output back for what HAP-NodeJS's camera form takes: HEVC Main under hvc1, 8-bit 4:2:0 at the target's size, and
     * Opus at 48 kHz. The sources carry AAC and a 90 kHz video timescale, which no FFmpeg default lands on, so the target at the input's rate keeps that timescale
     * only when its frames keep their own times, and each target below the input's rate is read back at its own rate. The sources are synthesized once into a
     * scratch directory, so the rows depend on no external asset.
     */
    const SOURCES = [

      { codec: "h264", encoder: "libx264", file: "8bit.mp4", label: "8-bit H.264", source: [ "-pix_fmt", "yuv420p" ] },
      { codec: "hevc", encoder: "libx265", file: "10bit.mp4", label: "10-bit HEVC", source: [ "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1" ] }
    ];

    // A target at the sources' rate and targets below it, at a rate that divides theirs and at one that does not, each smaller than the 640x360 sources. Beside each,
    // what it reads back as: its size, and the timescale a same-rate target keeps from its source or the rate a reduced-rate target holds.
    const TARGETS: { expected: { rate: string; size: string }; target: HevcTarget }[] = [

      { expected: { rate: "90k tbn", size: "426x240" }, target: { bitrate: 300, fps: 30, height: 240, idrInterval: 1, peakBitrate: 400, width: 426 } },
      { expected: { rate: "15 fps", size: "320x180" }, target: { bitrate: 150, fps: 15, height: 180, idrInterval: 1, peakBitrate: 200, width: 320 } },
      { expected: { rate: "20 fps", size: "320x180" }, target: { bitrate: 150, fps: 20, height: 180, idrInterval: 1, peakBitrate: 200, width: 320 } }
    ];

    // The folder the sources are synthesized into. Every row reads it, so it outlives each of them: the suite's before hook makes it and its after hook disposes it.
    let scratch: AsyncDisposable & { readonly path: string };

    before(async (t) => {

      scratch = await makeScratchRoot("hbpu-hevc-opus-");

      for(const { codec, encoder, file, source } of SOURCES) {

        if(realCodecs.hasEncoder(codec, encoder)) {

          // eslint-disable-next-line no-await-in-loop
          await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi",
            "-i", "sine=frequency=440:sample_rate=48000", "-t", "1", "-c:v", encoder, ...source, "-video_track_timescale", "90000", "-c:a", "aac",
            join(scratch.path, file) ], { signal: t.signal });
        }
      }
    });

    after(async () => {

      await scratch[Symbol.asyncDispose]();
    });

    // Read a file's video and audio stream lines back. With an input and no output, FFmpeg prints the input's stream layout and exits non-zero, which is all the
    // read-back needs, so the rejection is where the layout comes from.
    const readStreams = async (row: AbortSignal, file: string): Promise<{ audio: string; video: string }> => {

      const { stderr } = await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-i", file ], { signal: row })
        .catch((error: unknown) => error as { stderr: string });
      const lines = stderr.split("\n");

      return { audio: lines.find((line) => line.includes("Audio:")) ?? "", video: lines.find((line) => line.includes("Video:")) ?? "" };
    };

    // Run one pipeline description over each source, every target written to its own file, and read every output back. The arm the row means to exercise is checked
    // first, so a row cannot pass on another arm than the one it names.
    //
    // encoder                           The HEVC encoder every target of the row's pipeline must name.
    // flags                             The pipeline's hardware flags. Defaults to none, which takes the instance's resolved configuration.
    // framesOnGpu                       Whether the row's pipeline keeps the decoded frames on the GPU.
    const assertHevcOutputs = async (t: TestContext, options: FfmpegOptions, { encoder, flags = {}, framesOnGpu }: { encoder: string; framesOnGpu: boolean;
      flags?: Pick<HevcPipelineOptions, "hardwareDecoding" | "hardwareTranscoding">; }): Promise<void> => {

      for(const { codec, encoder: sourceEncoder, file, label } of SOURCES) {

        if(!realCodecs.hasEncoder(codec, sourceEncoder)) {

          t.diagnostic("host does not advertise " + sourceEncoder + ", so the " + label + " source cannot be synthesized");

          continue;
        }

        const input = join(scratch.path, file);
        const pipeline = options.hevcPipeline({ ...flags, inputCodec: codec, inputFps: 30, targets: TARGETS.map(({ target }) => target) });
        const outputs = TARGETS.map((_, index) => join(scratch.path, "hevc-" + index.toString() + "-" + file));

        assert.equal(pipeline.decoderArgs.includes("-hwaccel_output_format"), framesOnGpu, label + ": the decoded frames must be where the row expects them");

        for(const args of pipeline.outputArgs) {

          assertHasArg(args, "-codec:v", encoder);
        }

        // eslint-disable-next-line no-await-in-loop
        await execFileAsync(realCodecs.ffmpegExec, [ "-hide_banner", "-nostats", "-loglevel", "error", "-y", ...pipeline.decoderArgs, "-i", input, ...pipeline.graphArgs,
          ...outputs.flatMap((output, index) => [ ...(pipeline.outputArgs[index] ?? []), "-map", "0:a:0", ...options.opusEncoder({ bitrate: 32 }), "-f", "mp4",
            output ]) ], { signal: t.signal });

        // eslint-disable-next-line no-await-in-loop
        const source = await readStreams(t.signal, input);

        assert.ok(source.video.includes(", 90k tbn"), label + ": the source must carry a 90 kHz video timescale - got " + source.video);

        for(const [ index, output ] of outputs.entries()) {

          const expected = TARGETS[index]?.expected;

          // eslint-disable-next-line no-await-in-loop
          const { audio, video } = await readStreams(t.signal, output);

          assert.ok(video.includes("Video: hevc (Main) (hvc1 / "), label + ": the output must be HEVC Main under hvc1 - got " + video);
          assert.match(video, /, yuv420p[(,]/, label + ": the output must be 8-bit 4:2:0 - got " + video);
          assert.ok(video.includes(", " + (expected?.size ?? "")), label + ": the output must be " + (expected?.size ?? "") + " - got " + video);
          assert.ok(video.includes(", " + (expected?.rate ?? "")), label + ": the output must read " + (expected?.rate ?? "") + " - got " + video);
          assert.ok(audio.includes("Audio: opus") && audio.includes("48000 Hz"), label + ": the output's sound must be Opus at 48 kHz - got " + audio);
        }
      }
    };

    // Whether this host can exercise the VideoToolbox arms: the HEVC encoder, the accelerator, and the H.264 encoder that hardware transcoding resolves against.
    const hasVideoToolbox = (): boolean => realCodecs.hasEncoder("hevc", "hevc_videotoolbox") && realCodecs.hasEncoder("h264", "h264_videotoolbox") &&
      realCodecs.hasHwAccel("videotoolbox");

    test("libx265 fed by a software decoder", async (t) => {

      await assertHevcOutputs(t, buildOptions({ hardwareDecoding: false, hardwareTranscoding: false }), { encoder: "libx265", framesOnGpu: false });
    });

    test("libx265 fed by a VideoToolbox decoder (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise hevc_videotoolbox / h264_videotoolbox / videotoolbox");

        return;
      }

      await assertHevcOutputs(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { encoder: "libx265", flags: { hardwareTranscoding: false },
        framesOnGpu: false });
    });

    test("VideoToolbox decode and encode with the frames on the GPU through the split (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise hevc_videotoolbox / h264_videotoolbox / videotoolbox");

        return;
      }

      await assertHevcOutputs(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { encoder: "hevc_videotoolbox", framesOnGpu: true });
    });

    test("software decode and VideoToolbox encode through one upload ahead of the split (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise hevc_videotoolbox / h264_videotoolbox / videotoolbox");

        return;
      }

      await assertHevcOutputs(t, buildOptions({ hardwareDecoding: true, hardwareTranscoding: true }), { encoder: "hevc_videotoolbox", flags: { hardwareDecoding: false },
        framesOnGpu: false });
    });

    test("an Intel Mac's VideoToolbox vector runs on this host's VideoToolbox (skipped when VideoToolbox is unavailable)", async (t) => {

      if(!hasVideoToolbox()) {

        t.skip("host does not advertise hevc_videotoolbox / h264_videotoolbox / videotoolbox");

        return;
      }

      // An Intel Mac's capabilities, pointed at this host's FFmpeg binary: the row proves the vector an Intel Mac receives parses and encodes, and nothing about Intel
      // hardware itself.
      const intelMac = new FfmpegOptions({

        codecSupport: makeCodecs({ encoders: { h264: ["h264_videotoolbox"], hevc: [ "hevc_videotoolbox", "libx265" ], opus: ["libopus"] },
          ffmpegExec: realCodecs.ffmpegExec, hostSystem: "macOS.Intel", hwAccels: ["videotoolbox"] }),
        hardwareDecoding: true,
        hardwareTranscoding: true,
        log: silentLog(),
        name: (): string => "integration-test"
      });

      await assertHevcOutputs(t, intelMac, { encoder: "hevc_videotoolbox", framesOnGpu: true });
    });

    test("Quick Sync decode and encode, with the frames on the GPU and from a software decode (skipped when Quick Sync is unavailable)", async (t) => {

      if(!realCodecs.hasEncoder("hevc", "hevc_qsv") || !realCodecs.hasHwAccel("qsv")) {

        t.skip("host does not advertise hevc_qsv / qsv");

        return;
      }

      const options = buildOptions({ hardwareDecoding: true, hardwareTranscoding: true });

      await assertHevcOutputs(t, options, { encoder: "hevc_qsv", framesOnGpu: true });
      await assertHevcOutputs(t, options, { encoder: "hevc_qsv", flags: { hardwareDecoding: false }, framesOnGpu: false });
    });
  });
});
