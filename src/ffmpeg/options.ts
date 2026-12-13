/* Copyright(C) 2023-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/options.ts: FFmpeg decoder and encoder options with hardware-accelerated codec support where available.
 */

/**
 * Homebridge FFmpeg transcoding, decoding, and encoding options, selecting codecs, pixel formats, and hardware acceleration for the host system.
 *
 * This module defines interfaces and classes for specifying, adapting, and generating FFmpeg command-line arguments tailored to the host system's capabilities. It
 * automates the selection of codecs, pixel formats, hardware encoders/decoders, and streaming profiles for maximum compatibility and performance.
 *
 * Key features:
 *
 * - Encapsulates all FFmpeg transcoding and streaming options (including bitrate, resolution, framerate, H.264 profiles/levels, and quality optimizations).
 * - Builds the HEVC pipeline and the Opus encoding that turn a camera's stream into HEVC and Opus outputs, and reports which of their encoders the host offers.
 * - Detects and configures hardware-accelerated encoding and decoding (macOS VideoToolbox, Intel Quick Sync Video, and Raspberry Pi 4), falling back to software
 *   processing when required.
 * - Dynamically generates the appropriate FFmpeg command-line arguments for livestreaming, HomeKit Secure Video (HKSV) event recording, and crop and fit filters.
 * - Provides strong TypeScript types and interfaces for reliable integration and extensibility in Homebridge.
 *
 * This module is intended for plugin authors and advanced users who need precise, robust control over FFmpeg processing pipelines, with platform-aware optimizations and
 * safe fallbacks.
 *
 * @module
 */
import { AudioRecordingCodecType, H264Level, H264Profile } from "./hap-enums.ts";
import { GPU_FRAMES_ARG, HOMEKIT_STREAMING_HEADROOM, RPI4_GPU_MINIMUM, RPI4_HW_TRANSCODE_MAX_PIXELS } from "./settings.ts";
import type { Logger, Nullable } from "../util.ts";
import type { Clock } from "../clock.ts";
import type { FfmpegCodecs } from "./codecs.ts";

// Translation tables for the H264 enum values that shape FFmpeg's `-level:v` and `-profile:v` arguments. `as const satisfies Record<...>` holds each map fixed to
// exhaustively cover every enum member at compile time - a new enum value added upstream forces the build to fail until the table is updated, so encoder-argument
// emission cannot silently default to a wrong value when consumers extend the upstream enum. The two-key payload (`numeric`/`string`) matches FFmpeg's two emission
// shapes per argument.
const H264_LEVEL_NAMES = {

  [ H264Level.LEVEL3_1 ]: { numeric: "31", string: "3.1" },
  [ H264Level.LEVEL3_2 ]: { numeric: "32", string: "3.2" },
  [ H264Level.LEVEL4_0 ]: { numeric: "40", string: "4.0" }
} as const satisfies Record<H264Level, { numeric: string; string: string }>;

const H264_PROFILE_NAMES = {

  [ H264Profile.BASELINE ]: { numeric: "66", string: "baseline" },
  [ H264Profile.HIGH ]:     { numeric: "100", string: "high" },
  [ H264Profile.MAIN ]:     { numeric: "77", string: "main" }
} as const satisfies Record<H264Profile, { numeric: string; string: string }>;

/**
 * Configuration options for `FfmpegOptions`, defining transcoding, decoding, logging, and hardware acceleration settings.
 *
 * @property clock                - Optional time source for the callback timers every process built from these options, and every resource those processes compose,
 *                                  arm: the startup watchdog, the streaming health watchdog, and the segment assembler's inter-segment watchdog. Left undefined, each
 *                                  of those falls back to `systemClock` on its own, so the options object carries the choice unresolved exactly as any other composer
 *                                  does. The clock lives here, beside `log` and `debug`, because these options ARE the per-session substrate a consumer configures
 *                                  once and every process, recording, and livestream is then built from, where an init carries per-construction lifetimes instead.
 *                                  A consumer's virtual clock therefore drives every window the process family arms.
 * @property codecSupport         - FFmpeg codec capabilities and hardware support.
 * @property crop                 - Optional. Cropping rectangle for output video. Each of `width`, `height`, `x`, and `y` is a fraction of the source frame's
 *                                  corresponding dimension (0 to 1), not a pixel count or a percentage - `{ width: 1, height: 1, x: 0, y: 0 }` selects the full
 *                                  frame, `{ width: 0.5, height: 0.5, x: 0.25, y: 0.25 }` selects its centered quarter-area crop. Crop runs on the CPU, so with a crop
 *                                  configured a hardware decoder hands its frames over in system memory, and a hardware encode uploads the cropped frames. The HEVC
 *                                  pipeline applies no crop, so its frames stay wherever its decode and encode put them.
 * @property debug                - Optional. Enable debug logging.
 * @property hardwareDecoding     - Enable hardware-accelerated video decoding if available.
 * @property hardwareTranscoding  - Enable hardware-accelerated video encoding if available.
 * @property log                  - Logging interface for output and errors.
 * @property name                 - Function returning the name or label for this options set.
 *
 * @remarks The `hardwareDecoding` and `hardwareTranscoding` flags are bidirectional. On input, they express the caller's desired hardware acceleration state. During
 * `FfmpegOptions` construction, the flags are resolved against the host's actual capabilities and the config object is mutated in place to reflect what is available.
 * After construction, these flags represent the resolved state...`hardwareDecoding` or `hardwareTranscoding` may be set to `false` if the required codecs or
 * accelerators are absent, or `hardwareDecoding` may be set to `true` if Intel Quick Sync Video is detected even when not explicitly requested. A later refusal by the
 * hardware decoder leaves them as construction resolved them, and the pipelines read it from `FfmpegOptions.hardwareDecoderRefused` instead.
 *
 * @example
 *
 * ```ts
 * const optionsConfig: FfmpegOptionsConfig = {
 *
 *   codecSupport: ffmpegCodecs,
 *   crop: { width: 1, height: 1, x: 0, y: 0 },
 *   debug: false,
 *   hardwareDecoding: true,
 *   hardwareTranscoding: true,
 *   log,
 *   name: () => "Camera"
 * };
 * ```
 *
 * @see FfmpegOptions
 *
 * @category FFmpeg
 */
export interface FfmpegOptionsConfig {

  clock?: Clock;
  codecSupport: FfmpegCodecs;
  crop?: { height: number; width: number; x: number; y: number };
  debug?: boolean;
  hardwareDecoding: boolean;
  hardwareTranscoding: boolean;
  log: Logger;
  name: () => string;
}

/**
 * Options used for configuring audio encoding in FFmpeg operations.
 *
 * The single field selects the AAC profile that drives encoder-specific arg emission in {@link FfmpegOptions.audioEncoder} - AAC-ELD (the HomeKit Secure Video event-
 * recording default, lower bitrate, low-latency) versus AAC-LC (higher-quality livestream variant). The chosen profile maps to `aac_at` mode switches on macOS and to
 * `libfdk_aac` flags elsewhere.
 *
 * @property codec               - Optional. AAC profile to encode (`AudioRecordingCodecType.AAC_ELD` or `AudioRecordingCodecType.AAC_LC`). Defaults to
 *                                 `AudioRecordingCodecType.AAC_ELD`.
 *
 * @example
 *
 * ```ts
 * const encoderOptions: AudioEncoderOptions = {
 *
 *   codec: AudioRecordingCodecType.AAC_ELD
 * };
 *
 * // Use with FfmpegOptions for transcoding.
 * const ffmpegOpts = new FfmpegOptions(optionsConfig);
 * const args = ffmpegOpts.audioEncoder(encoderOptions);
 * ```
 *
 * @see FfmpegOptions
 *
 * @category FFmpeg
 */
export interface AudioEncoderOptions {

  codec?: AudioRecordingCodecType;
}

/**
 * Options used for configuring video encoding in FFmpeg operations.
 *
 * These options control output bitrate, framerate, resolution, H.264 profile and level, input framerate, and smart quality optimizations.
 *
 * @property bitrate             - Target video bitrate, in kilobits per second.
 * @property fps                 - Target output frames per second.
 * @property hardwareDecoding    - Optional. If `true`, the pipeline decodes on hardware wherever the host's hardware decoder can take `inputCodec` and has not
 *                                 refused the owning instance's source (see `FfmpegOptions.hardwareDecoderRefused`), and in software elsewhere. Together with
 *                                 `hardwareTranscoding` it decides where the decoded frames live: a hardware decode feeding a hardware encode keeps them on the GPU,
 *                                 and a hardware decode feeding a software encode hands them over in system memory. Defaults to the resolved
 *                                 `FfmpegOptionsConfig.hardwareDecoding` value on the owning `FfmpegOptions` instance.
 * @property hardwareTranscoding - Optional. If `true`, the emitted args select a hardware-accelerated encoder (`h264_videotoolbox` / `h264_qsv` / `h264_v4l2m2m`) and
 *                                 the matching filter pipeline. If `false`, the args fall back to the libx264 software encoder. Defaults to the resolved
 *                                 `FfmpegOptionsConfig.hardwareTranscoding` value on the owning `FfmpegOptions` instance.
 * @property height              - Output video height, in pixels. The output fits inside this height and `width` together, keeping the source's aspect ratio, never
 *                                 larger than the source, at even dimensions.
 * @property idrInterval         - Interval (in seconds) between keyframes (IDR frames).
 * @property inputCodec          - Optional. Codec of the source stream the pipeline decodes: `"av1"`, `"h264"`, or `"hevc"` (`"h265"` is accepted as an alias for
 *                                 `"hevc"`, and matching is case-insensitive). The host's hardware decoder takes only some codecs - AV1 needs Apple Silicon M3 or newer
 *                                 or 11th-generation Intel silicon - and a source it cannot take, or a codec outside that list, decodes in software, so the encoder
 *                                 side needs the codec to know where the frames arrive. Defaults to `"h264"`.
 * @property inputFps            - Input (source) frames per second.
 * @property level               - H.264 profile level for output.
 * @property profile             - H.264 profile for output.
 * @property smartQuality        - Optional. Enables variable-bitrate quality-constrained encoding on encoders that support it - libx264 (`-crf 20`), Apple Silicon
 *                                 VideoToolbox (`-q:v 90`), and Intel QSV (`-global_quality 20`). Intel VideoToolbox and v4l2m2m have no quality-constraint mode and
 *                                 always emit a fixed `-b:v` regardless. Intel QSV caps its quality at twice the target bitrate. Everywhere else, `smartQuality` adds
 *                                 `HOMEKIT_STREAMING_HEADROOM` to `-maxrate`, giving the encoder a narrow band of variation above the target bitrate. Defaults to
 *                                 `true`.
 * @property videoFilters        - Optional. Caller-supplied CPU-side video filters, run in caller order after the encoder's own crop and scale filters. They always
 *                                 run in system memory - the encoder's chain brings frames there ahead of them and hands their output on to a hardware encoder - so
 *                                 callers never reason about GPU residency. On VideoToolbox they move the whole chain onto the CPU, down to where the decoder hands
 *                                 its frames over, so pass `videoDecoder` this same options object. Omitted or empty means the chain is exactly the encoder's own.
 * @property width               - Output video width, in pixels. The output fits inside this width and `height` together, keeping the source's aspect ratio, never
 *                                 larger than the source, at even dimensions.
 *
 * @example
 *
 * ```ts
 * const encoderOptions: VideoEncoderOptions = {
 *
 *   bitrate: 3000,
 *   fps: 30,
 *   hardwareDecoding: true,
 *   hardwareTranscoding: true,
 *   height: 1080,
 *   idrInterval: 2,
 *   inputCodec: "hevc",
 *   inputFps: 30,
 *   level: H264Level.LEVEL4_0,
 *   profile: H264Profile.HIGH,
 *   smartQuality: true,
 *   width: 1920
 * };
 *
 * // Use with FfmpegOptions for transcoding or streaming. The decoder and the encoder read the same pipeline description.
 * const ffmpegOpts = new FfmpegOptions(optionsConfig);
 * const args = [ ...ffmpegOpts.videoDecoder(encoderOptions), ...ffmpegOpts.streamEncoder(encoderOptions) ];
 * ```
 *
 * @see FfmpegOptions
 * @see {@link https://ffmpeg.org/ffmpeg-codecs.html | FFmpeg Codecs Documentation}
 *
 * @category FFmpeg
 */
export interface VideoEncoderOptions {

  bitrate: number;
  fps: number;
  hardwareDecoding?: boolean;
  hardwareTranscoding?: boolean;
  height: number;
  idrInterval: number;
  inputCodec?: string;
  inputFps: number;
  level: H264Level;
  profile: H264Profile;
  smartQuality?: boolean;
  videoFilters?: readonly string[];
  width: number;
}

/**
 * Options used for configuring Opus audio encoding in FFmpeg operations.
 *
 * Opus has its own option type rather than a codec on {@link AudioEncoderOptions}, because {@link FfmpegOptions.audioEncoder} sends any codec it does not know down
 * its AAC arm. {@link FfmpegOptions.opusEncoder} encodes with libopus in its low-delay mode at 48 kHz.
 *
 * @property bitrate             - Target audio bitrate, in kilobits per second.
 * @property channels            - Optional. Number of audio channels. Defaults to `1`.
 * @property packetTime          - Optional. Duration of each Opus packet, in milliseconds. Defaults to `20`.
 *
 * @example
 *
 * ```ts
 * const args = ffmpegOpts.opusEncoder({ bitrate: 32 });
 * ```
 *
 * @see FfmpegOptions
 *
 * @category FFmpeg
 */
export interface OpusEncoderOptions {

  bitrate: number;
  channels?: number;
  packetTime?: number;
}

/**
 * One HEVC output of an {@link FfmpegOptions.hevcPipeline}, in the units {@link VideoEncoderOptions} uses.
 *
 * @property bitrate             - Bitrate the encoder aims at, in kilobits per second.
 * @property fps                 - Target frames per second. A target above the input's rate is encoded at the input's, since the pipeline never raises a frame rate.
 * @property height              - Output video height, in pixels. The output fits inside this height and `width` together, keeping the source's aspect ratio, never
 *                                 larger than the source, at even dimensions.
 * @property idrInterval         - Interval, in seconds, between keyframes, which fall on that fixed interval and never on a scene cut.
 * @property peakBitrate         - Bitrate the encoder holds as its ceiling, in kilobits per second.
 * @property width               - Output video width, in pixels. The output fits inside this width and `height` together, keeping the source's aspect ratio, never
 *                                 larger than the source, at even dimensions.
 *
 * @see FfmpegOptions
 * @see HevcPipelineOptions
 *
 * @category FFmpeg
 */
export interface HevcTarget {

  bitrate: number;
  fps: number;
  height: number;
  idrInterval: number;
  peakBitrate: number;
  width: number;
}

/**
 * Options describing one HEVC pipeline: a source decoded once and encoded to one or more {@link HevcTarget}s.
 *
 * @property hardwareDecoding    - Optional. If `false`, the pipeline decodes in software. Otherwise it decodes on hardware wherever the owning instance's resolved
 *                                 configuration and the host's hardware decoder can take `inputCodec`, exactly as {@link VideoEncoderOptions.hardwareDecoding} resolves.
 * @property hardwareTranscoding - Optional. If `false`, every target encodes in software with libx265. Otherwise every target encodes on the host's hardware HEVC encoder
 *                                 wherever the owning instance's resolved hardware transcoding is on and the host advertises one (see
 *                                 {@link FfmpegOptions.transcodingSupport}).
 * @property inputCodec          - Codec of the source stream: `"av1"`, `"h264"`, or `"hevc"`, as {@link VideoEncoderOptions.inputCodec} takes it.
 * @property inputFps            - Input (source) frames per second.
 * @property targets             - The outputs to encode, one or more, in the order the pipeline's answer lists them.
 *
 * @see FfmpegOptions
 * @see HevcPipeline
 *
 * @category FFmpeg
 */
export interface HevcPipelineOptions {

  hardwareDecoding?: boolean;
  hardwareTranscoding?: boolean;
  inputCodec: string;
  inputFps: number;
  targets: readonly HevcTarget[];
}

/**
 * The whole video side of one FFmpeg command line that decodes a source once and encodes it to one or more HEVC outputs, as {@link FfmpegOptions.hevcPipeline} answers
 * it. The decode arguments go ahead of the input, the graph arguments after it, and each target's output arguments in its own output's block.
 *
 * @property decoderArgs         - The input-side decode arguments, empty when the pipeline decodes in software.
 * @property graphArgs           - The hardware device setup the graph needs, if any, and one `-filter_complex` graph reading the first video stream of the first input.
 * @property outputArgs          - One argument list per target, in the order of the targets: it maps the target's graph output and names its encoder with its rate,
 *                                 keyframe, profile and timing arguments.
 * @property retimed             - One answer per target, in the order of the targets: `true` when FFmpeg's `fps` filter re-times the target's frames onto an even grid
 *                                 at its lower rate, and `false` when each frame keeps the time its source gave it.
 *
 * @see FfmpegOptions
 * @see HevcPipelineOptions
 *
 * @category FFmpeg
 */
export interface HevcPipeline {

  decoderArgs: string[];
  graphArgs: string[];
  outputArgs: string[][];
  retimed: boolean[];
}

/**
 * What the host's FFmpeg offers for transcoding to HEVC and Opus, as {@link FfmpegOptions.transcodingSupport} reports it.
 *
 * @property hevcHardwareEncoder - The hardware HEVC encoder an {@link FfmpegOptions.hevcPipeline} uses by default, or `null` when it encodes in software.
 * @property hevcSoftwareEncoder - The software HEVC encoder, or `null` when the host's FFmpeg has none.
 * @property opusEncoder         - Whether the host's FFmpeg has the libopus encoder.
 *
 * @see FfmpegOptions
 *
 * @category FFmpeg
 */
export interface TranscodingSupport {

  hevcHardwareEncoder: Nullable<"hevc_qsv" | "hevc_videotoolbox">;
  hevcSoftwareEncoder: Nullable<"libx265">;
  opusEncoder: boolean;
}

/**
 * Every hardware-transcode context this module distinguishes, each with a source-pixel ceiling that can differ on a given host. Live streaming and HKSV recording
 * both transcode, but a host may admit one context to its hardware encoder and not the other (today: Raspberry Pi runs live transcoding on h264_v4l2m2m but falls
 * HKSV recording back to libx264). Consumed by `maxSourcePixels` and the `recordEncoder` software-fallback so both derive the same per-context hardware-capability
 * answer from one predicate.
 *
 * @category FFmpeg
 */
export type EncoderContext = "record" | "stream";

// `VideoEncoderOptions` after `resolveEncoderOptions` has filled in defaults and clamped the hardware flags against the resolved class config. The resolver-guaranteed
// fields are narrowed to `Required` so downstream handlers read `resolved.hardwareDecoding` / `resolved.hardwareTranscoding` / `resolved.smartQuality` as definite
// booleans, `resolved.inputCodec` as a definite string, and `resolved.videoFilters` as a definite `readonly string[]`, never their optional forms, beside the
// pipeline state's `crops`. The type exists purely to carry that guarantee through the dispatch chain - internal only, not part of the module's public export surface.
type ResolvedVideoEncoderOptions = VideoEncoderOptions & PipelineStateView & Required<Pick<VideoEncoderOptions, "smartQuality">>;

// Shared pre-computed state threaded from `streamEncoder`'s dispatcher into each per-platform handler. Private to the module because every field is an implementation
// detail of the hardware-stream emission pipeline; exposing it publicly would leak internal wiring without adding caller-facing value. All rate-control strings are
// pre-formatted so handlers can interpolate them directly into argv without re-deriving identical values per platform.
interface HardwareStreamContext {

  bufsize: string;
  filterChain: string;
  gop: string;
  init: readonly string[];
  maxrate: string;
}

// Pure derivations that every encoder path - software livestream, software record, each per-platform hardware handler, and each HEVC target - uses identically.
// Centralizing them in module-scope functions prevents bitrate / buffer / keyframe / output-size math from drifting across platforms and keeps each caller a one-line
// interpolation rather than an inline arithmetic expression.

// `-g:v` value. HomeKit's idrInterval is expressed in seconds, so the GOP length in frames is (fps * idrInterval).
function gopArg(options: Pick<VideoEncoderOptions, "fps" | "idrInterval">): string {

  return (options.fps * options.idrInterval).toString();
}

// `-bufsize` value, in kbps. A rate-control buffer sized at twice the target bitrate is the convention we apply uniformly across encoders.
function bufsizeArg(options: Pick<VideoEncoderOptions, "bitrate">): string {

  return (2 * options.bitrate).toString() + "k";
}

// `-maxrate` value, in kbps. Adds the streaming headroom only when smart-quality is enabled; otherwise caps strictly at the requested bitrate.
function maxrateArg(options: VideoEncoderOptions): string {

  return (options.bitrate + (options.smartQuality ? HOMEKIT_STREAMING_HEADROOM : 0)).toString() + "k";
}

// `-b:v` value, in kbps. Emitted on the libx264 / macOS.Intel / QSV / raspbian paths, on the smartQuality-off branches of every encoder that has a quality-constrained
// mode, and on every HEVC target. QSV's quality ceiling and an HEVC target's peak bitrate are formatted through it too. Extracted here so every `-b:v` emission across
// the class flows through a single formatter, matching the gop/bufsize/maxrate pattern.
function bitrateArg(options: Pick<VideoEncoderOptions, "bitrate">): string {

  return options.bitrate.toString() + "k";
}

/* The scaler filter of every transcode chain, rendered for the scaler that chain runs. The output fits inside the requested width and height, keeps the source's
 * aspect ratio, is never larger than the source, and has even dimensions, so one request receives one size whichever chain serves it. The options carry the
 * requested `height` and `width`, in pixels, and the `scaler` to render the rule for.
 *
 * The box is the request held to the source on each axis, which is what keeps every scaler from upscaling: a source already inside the request keeps its own size.
 * The software scaler fits the source's aspect inside the box with its own options, keeps each dimension even as the chroma subsampling of every HomeKit stream
 * needs, and lets FFmpeg infer the input and output color ranges rather than forcing a conversion. scale_vt has no aspect option, so each GPU scaler takes one shared
 * rendering of FFmpeg's own decrease arithmetic written over iw and ih: the limiting axis takes the box, the other takes the source's aspect rounded to the nearest
 * even pixel, and each is then held to the box and floored to even. That reproduces the software scaler's output to the pixel, so the CPU and GPU chains agree on
 * every size. The expression uses no -2, so nothing rests on how a given FFmpeg build's vpp_qsv treats one. Quick Sync's rendering leads with the transfer format its
 * chain fixes on the scaler.
 */
function fitScaler(options: Pick<VideoEncoderOptions, "height" | "width"> & { scaler: "scale" | "scale_vt" | "vpp_qsv" }): string {

  const boxHeight = "min(ih\\," + options.height.toString() + ")";
  const boxWidth = "min(iw\\," + options.width.toString() + ")";

  // w=...:h=...                       The size each GPU scaler fits inside the box, by the decrease arithmetic above.
  const gpuFit = [

    "w=2*trunc(min(2*round(" + boxHeight + "*iw/ih/2)\\," + boxWidth + ")/2)",
    "h=2*trunc(min(2*round(" + boxWidth + "*ih/iw/2)\\," + boxHeight + ")/2)"
  ].join(":");

  switch(options.scaler) {

    case "scale":

      return "scale=" + [

        "w=" + boxWidth,
        "h=" + boxHeight,
        "force_original_aspect_ratio=decrease",
        "force_divisible_by=2",
        "in_range=auto",
        "out_range=auto"
      ].join(":");

    case "scale_vt":

      return "scale_vt=" + gpuFit;

    case "vpp_qsv":

      return "vpp_qsv=" + [ "format=" + GPU_TRANSFER_PIXEL_FORMAT, gpuFit ].join(":");
  }
}

// The timing arguments every encoded output ends with, each H.264 encode's and each HEVC target's alike:
//
// -fps_mode passthrough             Hand the encoder every frame the filter graph makes, stating the sync mode outright rather than leaving it to the default
//                                   FFmpeg picks by muxer.
// -enc_time_base:v filter           Encode in the filter graph's time base, so each frame keeps the time the graph gave it and an output at the input's rate keeps
//                                   the input's timescale. Without it FFmpeg encodes on the grid of the rate it guesses for the input, rounding each frame's time
//                                   onto it, which moves the frames of a camera whose frame times are uneven, and under the sync mode FFmpeg picks by default it
//                                   also drops a frame whose rounded time meets its neighbor's.
//
// The two hold only together. FFmpeg refuses an output rate set with -r beside this sync mode, so every change of frame rate goes through the fps filter, which
// `frameRateChain` places for an H.264 encode and `hevcPipeline` places for each of its targets. The filter time base without passthrough is worse than neither:
// any other sync mode repeats frames toward that fine-grained time base, and an RTP output then runs away.
const FRAME_TIMING_ARGS = Object.freeze([ "-fps_mode", "passthrough", "-enc_time_base:v", "filter" ]);

/* The filter chain of an H.264 encode with its frame-rate change in place, by the one rule the software chain and every hardware chain follow. The options carry the
 * output and input rates as `rates`, the chain up to and including its scaler as `scaling`, and whatever follows the scaler as `tail`.
 *
 * The encode hands its encoder every frame the filter graph makes (see `FRAME_TIMING_ARGS`), so FFmpeg's fps filter is where a rate changes. A lowered rate leads the
 * chain, ahead of crop, any transfer and the scaler, so each of them handles only the frames the output keeps. A raised rate follows the scaler, so the chain's pixel
 * work runs once per source frame before the filter repeats frames, and it sits ahead of everything after the scaler: the caller's filters, a Quick Sync download, and
 * the upload that closes a chain running on the CPU. An unchanged rate adds no filter, so every frame keeps the time its source gave it.
 */
function frameRateChain(options: { rates: Pick<VideoEncoderOptions, "fps" | "inputFps">; scaling: readonly string[]; tail: readonly string[] }): string[] {

  const { fps, inputFps } = options.rates;
  const filter = ["fps=" + fps.toString()];

  return [ ...((fps < inputFps) ? filter : []), ...options.scaling, ...((fps > inputFps) ? filter : []), ...options.tail ];
}

// The closed set of codecs this module's hardware decoder paths know how to emit args for. Carried as a discriminated string union so every handler downstream of
// `videoDecoder`'s normalization step is typed, not stringly-typed. `QSV_DECODER_BY_CODEC` is typed against this union and therefore exhaustive - adding a codec here
// forces a matching entry there at compile time. The `DECODE_CODEC_ALIASES` alias table is necessarily open-keyed (to admit `"h265"` as an alias for `"hevc"`) and the
// codec gate in `hardwareDecodes` uses guard conditionals rather than an exhaustive switch, so those consumers must be updated by inspection when the union grows.
type SupportedDecodeCodec = "av1" | "h264" | "hevc";

// Canonicalize a caller-supplied codec string into our `SupportedDecodeCodec` surface, or `undefined` when the codec is unsupported. A single frozen table encodes
// both the case-insensitive normalization (all keys are lowercase; `canonicalDecodeCodec` lowercases its input before lookup) and the `h265 -> hevc` alias, so callers
// never have to branch on either separately and the mapping documents the full accepted input surface in one place. Symmetric with `QSV_DECODER_BY_CODEC`: both are
// frozen Records, TypeScript-readonly at the type level and runtime-immutable via `Object.freeze`.
const DECODE_CODEC_ALIASES: Readonly<Record<string, SupportedDecodeCodec>> = Object.freeze({

  "av1": "av1",
  "h264": "h264",
  "h265": "hevc",
  "hevc": "hevc"
});

function canonicalDecodeCodec(codec: string): SupportedDecodeCodec | undefined {

  return DECODE_CODEC_ALIASES[codec.toLowerCase()];
}

// Intel QSV decoder naming: each canonical codec maps to its `<codec>_qsv` variant. Typed against `SupportedDecodeCodec` (not `string`) so the lookup is total at the
// type level and handlers don't need runtime fallbacks. Frozen so the mapping is effectively immutable at the module boundary.
const QSV_DECODER_BY_CODEC = Object.freeze({

  "av1": "av1_qsv",
  "h264": "h264_qsv",
  "hevc": "hevc_qsv"
} satisfies Record<SupportedDecodeCodec, string>);

// A pipeline's resolved state as far as where its frames live: whether it actually decodes on hardware (the source's codec included), whether it encodes on hardware,
// the source's codec, the caller filters its chain carries, which on VideoToolbox decide whether that chain runs on the CPU, and whether its chain crops, which every
// H.264 chain does whenever a crop is configured and the HEVC pipeline never does. The decode-args builders, the residency predicate, and the hardware-transfer and
// device-init helpers all read it. `Required<Pick<...>>` so every field this view exposes is definite at the type level: every caller passes one the resolver
// produced, a `ResolvedVideoEncoderOptions`, the view `resolvePipelineState` returns, or the HEVC pipeline's narrowing of that view, so the weaker optional view has
// no caller behavior to represent. Defined as a dedicated type so those helpers can be called with any of these shapes without casts - the typed counterpart to
// "pass only what you read."
type PipelineStateView = Required<Pick<VideoEncoderOptions, "hardwareDecoding" | "hardwareTranscoding" | "inputCodec" | "videoFilters">> & { crops: boolean };

// Every HEVC encoder a pipeline can name: the host's hardware encoder where `transcodingSupport` reports one in use, and libx265 everywhere else.
type HevcEncoder = NonNullable<TranscodingSupport["hevcHardwareEncoder"]> | "libx265";

// The GPU scaler that feeds each hardware HEVC encoder when its chain scales on the GPU. Typed against the hardware encoders, so a new one cannot be added to
// `transcodingSupport` without naming its scaler here.
const HEVC_GPU_SCALER = Object.freeze({

  "hevc_qsv": "vpp_qsv",
  "hevc_videotoolbox": "scale_vt"
} satisfies Record<NonNullable<TranscodingSupport["hevcHardwareEncoder"]>, "scale_vt" | "vpp_qsv">);

// The 8-bit pixel format this module fixes frames to wherever they cross between system memory and the GPU: the upload that creates a VideoToolbox frames context,
// the Quick Sync scaler's output, and the download that brings Quick Sync frames back to system memory for caller-supplied filters. hwdownload can only emit its
// frames context's own format, so the scaler and the download name this one constant and cannot drift apart. Every HomeKit stream is 8-bit H.264, so these are also
// the points where a 10-bit source becomes 8-bit - the upload converts on the CPU and the Quick Sync scaler on the GPU. nv12 is the native layout of both
// VideoToolbox and Quick Sync, so fixing it costs no extra conversion on 8-bit sources.
const GPU_TRANSFER_PIXEL_FORMAT = "nv12";

/**
 * Provides Homebridge FFmpeg transcoding, decoding, and encoding options, selecting codecs, pixel formats, and hardware acceleration for the host system.
 *
 * This class generates and adapts FFmpeg command-line arguments for livestreaming and event recording, optimizing for system hardware and codec availability.
 *
 * @example
 *
 * ```ts
 * const ffmpegOpts = new FfmpegOptions(optionsConfig);
 *
 * // Generate video encoder arguments for streaming.
 * const encoderOptions: VideoEncoderOptions = {
 *
 *   bitrate: 3000,
 *   fps: 30,
 *   hardwareDecoding: true,
 *   hardwareTranscoding: true,
 *   height: 1080,
 *   idrInterval: 2,
 *   inputFps: 30,
 *   level: H264Level.LEVEL4_0,
 *   profile: H264Profile.HIGH,
 *   smartQuality: true,
 *   width: 1920
 * };
 * const args = ffmpegOpts.streamEncoder(encoderOptions);
 *
 * // Generate crop filter string, if cropping is enabled.
 * const crop = ffmpegOpts.cropFilter;
 *
 * // Generate the scale filter that fits a frame inside a requested size, as every transcode chain here scales.
 * const fit = ffmpegOpts.fitFilter({ height: 1080, width: 1920 });
 * ```
 *
 * @see AudioEncoderOptions
 * @see VideoEncoderOptions
 * @see FfmpegCodecs
 * @see {@link https://ffmpeg.org/ffmpeg.html | FFmpeg Documentation}
 *
 * @category FFmpeg
 */
export class FfmpegOptions {

  /**
   * The configuration options used to initialize this instance. This is the one stored configuration on `FfmpegOptions`: every config-backed public field on this
   * class is a getter that forwards to `this.config`, so external callers have exactly one canonical path to each config-backed value and internal code never has to
   * keep a parallel field in sync with `config` at construction time. Beside it the instance holds a fixed constant (`audioDecoder`) and what it learns at runtime
   * rather than from its configuration: whether the host's hardware video decoder has refused its source (see `hardwareDecoderRefused`).
   */
  public readonly config: FfmpegOptionsConfig;

  // Whether the host's hardware video decoder has refused this instance's source. Held apart from `config.hardwareDecoding`, which keeps what construction resolved, so
  // a reset restores exactly that.
  #hardwareDecoderRefused = false;

  /**
   * Creates an instance of Homebridge FFmpeg encoding and decoding options.
   *
   * @param options          - FFmpeg options configuration.
   *
   * @example
   *
   * ```ts
   * const ffmpegOpts = new FfmpegOptions(optionsConfig);
   * ```
   */
  constructor(options: FfmpegOptionsConfig) {

    this.config = options;

    // Configure our hardware acceleration support.
    this.#configureHwAccel();
  }

  /**
   * The time source the callback timers of this session's processes are armed on, or `undefined` when the consumer configured none. Handed on unresolved, so each
   * primitive that arms a timer applies the `systemClock` default in the one place that default belongs.
   */
  public get clock(): Clock | undefined {

    return this.config.clock;
  }

  /**
   * Indicates if debug logging is enabled. Normalizes `undefined` to `false` so callers always see a definite boolean regardless of whether the config object set
   * the field explicitly.
   */
  public get debug(): boolean {

    return this.config.debug ?? false;
  }

  /**
   * Logging interface for output and errors.
   */
  public get log(): Logger {

    return this.config.log;
  }

  /**
   * Function returning the name for this options instance to be used for logging.
   */
  public get name(): () => string {

    return this.config.name;
  }

  // Internal alias for the config's codec capabilities, so class-internal code reads `this.#codecSupport.X` rather than the longer `this.config.codecSupport.X`. No
  // public exposure - external callers use `ffmpegOpts.config.codecSupport` as the single canonical path. The getter avoids duplicating state at construction: the
  // config object is the source of truth, and this accessor is a one-line forward.
  get #codecSupport(): FfmpegCodecs {

    return this.config.codecSupport;
  }

  /**
   * Determines and configures hardware-accelerated video decoding and transcoding for the host system.
   *
   * This internal method checks for the availability of hardware codecs and accelerators based on the host platform and updates
   * FFmpeg options to use the best available hardware or falls back to software processing when necessary.
   * It logs warnings or errors if required codecs or hardware acceleration are unavailable.
   *
   * This method is called automatically by the `FfmpegOptions` constructor and is not intended to be called directly.
   *
   * @example
   *
   * ```ts
   * // This method is invoked by the FfmpegOptions constructor:
   * const ffmpegOpts = new FfmpegOptions(optionsConfig);
   *
   * // Hardware acceleration configuration occurs automatically.
   * // Developers typically do not need to call configureHwAccel() directly.
   * ```
   *
   * @see FfmpegCodecs
   * @see FfmpegOptions
   */
  #configureHwAccel(): void {

    // Dispatch to the per-platform handler. Each handler captures its platform's complete hardware-setup story - capability validation, force-disable overrides,
    // platform-specific autopromotion - in one contiguous block, so interdependencies (raspbian's GPU-mem gate affecting both capabilities, QSV's transcoding ->
    // decoding autopromote) read locally rather than scattered across shared decoding / transcoding switches. The returned platform label decorates the final
    // "enabled" log line so readers can distinguish the variant at a glance without re-deriving it from the host system.
    let platformLabel: string;

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        platformLabel = this.#configureMacOSHwAccel();

        break;

      case "raspbian":

        platformLabel = this.#configureRaspbianHwAccel();

        break;

      default:

        platformLabel = this.#configureQsvHwAccel();

        break;
    }

    // Inform the user. Only emits when some hardware capability ended up enabled - if every capability validation disabled both flags, we stay silent rather than
    // logging "enabled: (nothing)."
    if(this.config.hardwareDecoding || this.config.hardwareTranscoding) {

      this.log.info("\u26A1\uFE0F Hardware-accelerated " + this.#accelCategoriesLabel() + " enabled" + (platformLabel.length ? ": " + platformLabel : "") + ".");
    }

  }

  /**
   * Configure hardware acceleration for macOS (Apple Silicon and Intel Mac).
   *
   * Validates the VideoToolbox hardware accelerator when decoding is requested and the `h264_videotoolbox` encoder when transcoding is requested; disables the
   * corresponding flag if the validation fails. Additionally, when transcoding is requested, checks for the native macOS `aac_at` AAC encoder and warns (non-fatal) if
   * it is missing, since `audioEncoder` will fall back to `libfdk_aac` in that case.
   *
   * @returns An empty string - macOS has no platform-specific label for the "enabled" log line.
   */
  #configureMacOSHwAccel(): string {

    if(this.config.hardwareDecoding) {

      this.#validateHwAccel("videotoolbox");
    }

    if(this.config.hardwareTranscoding) {

      this.#validateEncoder("h264_videotoolbox");

      if(!this.#codecSupport.hasEncoder("aac", "aac_at")) {

        this.log.error("Your video processor does not have support for the native macOS AAC encoder, aac_at. Will attempt to use libfdk_aac instead.");
      }
    }

    return "";
  }

  /**
   * Configure hardware acceleration for Raspberry Pi.
   *
   * GPU memory is the umbrella gate, but only when hardware decoding is requested: if the advertised GPU-memory allocation is below `RPI4_GPU_MINIMUM`, both decoding
   * and transcoding are disabled with an info-level diagnostic (the Pi's hardware codec driver won't perform reliably below that threshold). A transcoding-only
   * request bypasses this check by design and does not consult GPU memory at all. When memory is sufficient, hardware decoding is still force-disabled because of an
   * unresolved FFmpeg 7 regression in the `h264_v4l2m2m` decoder, which fails to initialize on Raspberry Pi with current FFmpeg builds. Hardware transcoding is
   * validated against the `h264_v4l2m2m` encoder.
   *
   * @returns A descriptive label for the "enabled" log line when hardware transcoding was requested, noting that HKSV recordings still use software transcoding even
   *          when livestream transcoding runs on the hardware encoder. Empty string otherwise.
   */
  #configureRaspbianHwAccel(): string {

    if(this.config.hardwareDecoding) {

      // GPU-mem gate: insufficient memory disables every hardware capability. We run this only inside the decoding branch to preserve the legacy behavior where a
      // transcoding-only request on raspbian skipped the GPU-mem check; moving the gate to always-fire would change observable behavior for that configuration.
      if(this.#codecSupport.gpuMem < RPI4_GPU_MINIMUM) {

        this.log.info("Disabling hardware-accelerated %s. Adjust the GPU memory configuration on your Raspberry Pi to at least %s MB to enable it.",
          this.#accelCategoriesLabel(), RPI4_GPU_MINIMUM);

        this.config.hardwareDecoding = false;
        this.config.hardwareTranscoding = false;

        return "";
      }

      // FFmpeg 7+ introduced a regression in h264_v4l2m2m decoding on Raspberry Pi, so we force software decoding here until upstream resolves it. When the
      // FFmpeg regression is fixed, re-enable by validating the decoder availability and clearing this override.
      this.config.hardwareDecoding = false;
    }

    if(this.config.hardwareTranscoding) {

      this.#validateEncoder("h264_v4l2m2m");

      return "Raspberry Pi hardware acceleration will be used for livestreaming. " +
        "HomeKit Secure Video recordings are not supported by the hardware encoder and will use software transcoding instead";
    }

    return "";
  }

  /**
   * Configure hardware acceleration for Intel QSV (Quick Sync Video) and other generic hosts.
   *
   * Hardware decoding is never enabled by default on generic hosts - only when the transcoding path below autopromotes it on detection of the full QSV capability set
   * (`qsv` hwaccel + `h264_qsv` encoder + `h264_qsv` decoder + `hevc_qsv` decoder). If transcoding is requested but QSV isn't available, both flags fall back to
   * software.
   *
   * @returns `"Intel Quick Sync Video"` when QSV was autopromoted, an empty string otherwise.
   */
  #configureQsvHwAccel(): string {

    // Generic hosts never decode-on-demand - decoding is only enabled as a side effect of transcoding autopromoting it below.
    this.config.hardwareDecoding = false;

    if(this.config.hardwareTranscoding) {

      const qsvReady = this.#codecSupport.hasHwAccel("qsv") &&
        this.#codecSupport.hasDecoder("h264", "h264_qsv") && this.#codecSupport.hasEncoder("h264", "h264_qsv") &&
        this.#codecSupport.hasDecoder("hevc", "hevc_qsv");

      if(qsvReady) {

        this.config.hardwareDecoding = true;

        return "Intel Quick Sync Video";
      }

      // QSV not advertised - fall back to software for both capabilities so the final log stays silent about this instance.
      this.config.hardwareTranscoding = false;
    }

    return "";
  }

  // Shared validator: the requested hardware accelerator is advertised by the probe. Used only when hardware decoding is requested. On failure, logs the miss at error
  // level and flips `hardwareDecoding` to false so downstream encoders transparently fall back to software.
  #validateHwAccel(accel: string): boolean {

    if(this.#codecSupport.hasHwAccel(accel)) {

      return true;
    }

    this.log.error("Unable to enable hardware-accelerated decoding. Your video processor does not have support for the " + accel + " hardware accelerator. " +
      "Using software decoding instead.");

    this.config.hardwareDecoding = false;

    return false;
  }

  // Shared validator: the requested H.264 encoder is advertised by the probe. Used when hardware transcoding is requested. On failure, logs the miss at error level
  // and flips `hardwareTranscoding` to false so streamEncoder and friends transparently fall back to libx264.
  #validateEncoder(codec: string): boolean {

    if(this.#codecSupport.hasEncoder("h264", codec)) {

      return true;
    }

    this.log.error("Unable to enable hardware-accelerated transcoding. Your video processor does not have support for the " + codec + " encoder. " +
      "Using software transcoding instead.");

    this.config.hardwareTranscoding = false;

    return false;
  }

  // Human-readable "X and Y" label for the capabilities currently enabled - used in the final "enabled" log line and the raspbian GPU-mem warning. Consults the live
  // `this.config.hardwareDecoding` / `hardwareTranscoding` values so callers can invoke it before, during, or after the per-platform configuration reshuffles them.
  #accelCategoriesLabel(): string {

    const categories: string[] = [];

    if(this.config.hardwareDecoding) {

      categories.push("decoding");
    }

    if(this.config.hardwareTranscoding) {

      categories.push("\u26ED\uFE0E transcoding");
    }

    return categories.join(" and ");
  }

  /**
   * Whether the host's hardware decoder can take a source of the given codec. The pipeline resolver folds this answer into the resolved `hardwareDecoding`, so a source
   * the hardware cannot take decodes in software on both sides of the pipeline at once: the decoder emits no hardware args, and the encoder's chain uploads the frames
   * it then receives in system memory.
   *
   * H.264 and HEVC decode on every supported hardware platform. AV1 needs one of:
   *
   *   1. **Apple Silicon M3 or newer** (`cpuGeneration >= 3`). M3 is the first Apple silicon generation to ship AV1 hardware decode, and Intel Macs never had it.
   *      macOS Sonoma 14.4 or newer is also required at the OS level; it is not represented in our capability model and is assumed whenever the silicon requirement
   *      holds.
   *   2. **Intel 11th-generation silicon or newer** (`cpuGeneration >= 11`) on Quick Sync.
   *
   * A codec outside the supported set never decodes on hardware.
   *
   * @param codec - The source's codec, as the caller spelled it.
   * @returns `true` when the host's hardware decoder can take the codec, `false` when the source decodes in software.
   */
  #hardwareDecodes(codec: string): boolean {

    const canonical = canonicalDecodeCodec(codec);

    if(!canonical) {

      return false;
    }

    if(canonical !== "av1") {

      return true;
    }

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":

        return this.#codecSupport.cpuGeneration >= 3;

      case "macOS.Intel":
      case "raspbian":

        return false;

      default:

        return this.#codecSupport.cpuGeneration >= 11;
    }
  }

  /**
   * Whether the host's hardware video decoder has refused this instance's source. A refusal is FFmpeg reporting that its hardware decoder could not be set up for the
   * stream it was handed, which a decoder can do for a stream whose codec it otherwise takes, such as one whose frame size is beyond what it opens. While the mark
   * stands, every pipeline this instance describes decodes in software, exactly as one whose caller passed `hardwareDecoding: false`. The mark lasts until
   * `resetHardwareDecoderRefusal` or a new instance, and a consumer resets it when its source's dimensions or codec change.
   */
  public get hardwareDecoderRefused(): boolean {

    return this.#hardwareDecoderRefused;
  }

  /**
   * Record that the host's hardware video decoder refused this instance's source. A refusal is FFmpeg reporting that its hardware decoder could not be set up for the
   * stream it was handed, and every `FfmpegProcess` built over this instance calls this when its stderr carries that report, whether or not the process then fails.
   * From then on every pipeline this instance describes decodes in software and, where it encodes on hardware, uploads its frames to the encoder, exactly as one whose
   * caller passed `hardwareDecoding: false`. The first call since construction or a reset logs the change at info, and a repeat does nothing. The mark lasts until
   * `resetHardwareDecoderRefusal` or a new instance, and a consumer resets it when its source's dimensions or codec change.
   */
  public markHardwareDecoderRefusal(): void {

    if(this.#hardwareDecoderRefused) {

      return;
    }

    this.#hardwareDecoderRefused = true;

    this.log.info("The hardware video decoder could not open this stream. " +
      (this.config.hardwareTranscoding ? "It will be decoded in software, and hardware encoding stays on." : "It will be decoded in software."));
  }

  /**
   * Clear a recorded refusal by the host's hardware video decoder, so the pipelines this instance describes decode on hardware again wherever its configuration and
   * the source's codec allow. A refusal is FFmpeg reporting that its hardware decoder could not be set up for the stream it was handed, and its mark lasts until this
   * call or a new instance. A consumer resets when its source's dimensions or codec change, since the refusal answered the source as it was, and a later refusal of
   * the changed source marks the instance again. A refusal never touches the class config, so a reset restores exactly what construction resolved.
   */
  public resetHardwareDecoderRefusal(): void {

    this.#hardwareDecoderRefused = false;
  }

  /**
   * Whether a pipeline's decoded frames live on the GPU. They stay there exactly when a hardware decoder feeds a hardware encode whose chain runs on the GPU from its
   * first filter: the chain crops nothing and scales on the GPU. The GPU is then the next consumer, so keeping the frames there spares a download and an upload per
   * frame. Everywhere else the decoder hands frames over in system memory in the stream's own format - 8-bit and 10-bit alike - because a CPU-side filter or a
   * software encoder is the next consumer and no download filter can name a format that fits every stream.
   *
   * Crop is that CPU-side filter whenever a chain crops, which every H.264 chain does when a crop is configured and the HEVC pipeline never does. On a GPU frame
   * FFmpeg's crop only records the region in the frame's metadata, which neither scale_vt nor vpp_qsv reads, so VideoToolbox would ignore the crop and Quick Sync
   * would cut the cropped size from the frame's top-left corner rather than the configured offset. With the frames in system memory crop cuts the region itself, and
   * the chain uploads the cropped frames to the GPU scaler exactly as it does for a software decode.
   *
   * This one answer decides whether the decode args ask the decoder for GPU output (`-hwaccel_output_format`), whether the chain uploads, and whether the encode side
   * initializes a device for that upload, so the decode and encode sides of a pipeline cannot disagree about where its frames are.
   *
   * @param state - The pipeline's resolved state.
   * @returns `true` when the decoded frames stay on the GPU, `false` when they are handed over in system memory.
   */
  #decodedFramesOnGpu(state: PipelineStateView): boolean {

    return state.hardwareDecoding && state.hardwareTranscoding && !state.crops && this.#scalesOnGpu(state);
  }

  /**
   * Whether a hardware encode's chain scales on the GPU.
   *
   * Quick Sync's scaler always does: it takes an output format, so it hands its frames on in the transfer format, which both the encoder and a download ahead of caller
   * filters can take whatever the source's bit depth. VideoToolbox's scaler does unless caller filters follow it. scale_vt takes no output-format option, so its
   * output keeps the format of the frames context it was handed, which is p010 for a 10-bit source decoded on the GPU. The VideoToolbox encoder takes those frames
   * and encodes them to 8-bit H.264 itself, but no download fixed to one format can bring them back to system memory. A chain with caller filters therefore runs on
   * the CPU instead, from the decoder's handover through the software scaler and the caller's filters to the upload that closes it, which serves every bit depth.
   * Raspberry Pi has no GPU scaler.
   *
   * @param state - The pipeline's resolved state.
   * @returns `true` when the chain's scaler runs on the GPU, `false` when it runs on the CPU.
   */
  #scalesOnGpu(state: PipelineStateView): boolean {

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        return !state.videoFilters.length;

      case "raspbian":

        return false;

      default:

        return true;
    }
  }

  /**
   * Determines the hardware transfer filters a pipeline needs on the way to its encoder.
   *
   * Frames need to move only when the encoder runs on the GPU and the decoded frames do not live there - a software decode, or a hardware decode whose chain crops or
   * scales on the CPU - so the one transfer this ever emits is an upload. A hardware decode feeding a software encode needs none, because its decoder hands frames
   * over in system memory. Where the upload sits is the chain's call: ahead of a GPU scaler, or at the tail of a chain that runs on the CPU.
   *
   * @param options - The pipeline's resolved state. Callers pass either a full `ResolvedVideoEncoderOptions` (structurally assignable) or the view the resolver
   *                  returns - whichever is natural at the call site.
   * @returns Array of filter strings for the upload, or an empty array when frames are already where the encoder needs them.
   */
  #getHardwareTransferFilters(options: PipelineStateView): string[] {

    if(!options.hardwareTranscoding || this.#decodedFramesOnGpu(options)) {

      return [];
    }

    // We need to upload frames from system memory to the GPU for hardware encoding.
    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        // FFmpeg on macOS requires an explicit upload when moving frames from system memory to VideoToolbox encoding. We convert to the transfer format before
        // uploading, so the frames context carries it rather than whatever format the frames arrived in - yuv420p from a software decoder, or a 10-bit format from a
        // 10-bit source, which becomes 8-bit here. nv12 is VideoToolbox's native layout, so the upload itself costs no extra conversion.
        return [ "format=" + GPU_TRANSFER_PIXEL_FORMAT, "hwupload" ];

      case "raspbian":

        // The Raspberry Pi hardware encoder prefers being fed the ubiquitous yuv420p.
        return ["format=yuv420p"];

      default:

        return ["hwupload"];
    }
  }

  /**
   * Gets hardware device initialization options for encoders that need them.
   *
   * A chain that uploads needs a hardware device for its upload, so whenever frames reach a hardware encode from system memory we initialize the device context
   * explicitly and name it for the filter graph. This method provides the platform-specific initialization arguments required by FFmpeg.
   *
   * @param options - The pipeline's resolved state. The helper accepts either a full `ResolvedVideoEncoderOptions` or the view the resolver returns.
   * @returns Array of FFmpeg arguments for hardware device initialization.
   */
  #getHardwareDeviceInit(options: PipelineStateView): string[] {

    // Only initialize a hardware device when we encode on hardware from frames in system memory, which is exactly when the chain uploads. That includes a hardware
    // decode that hands its frames over in system memory: the upload cannot borrow the decoder's device, and without one of its own the filter graph fails to start.
    // When the decoded frames stay on the GPU, the decoder's own device context carries them through the chain to the encoder.
    if(options.hardwareTranscoding && !this.#decodedFramesOnGpu(options)) {

      switch(this.#codecSupport.hostSystem) {

        case "macOS.Apple":
        case "macOS.Intel":

          // Initialize VideoToolbox hardware context and assign it a name for use in filter chains.
          //
          // -init_hw_device               Initialize our hardware accelerator and assign it a name to be used in the FFmpeg command line.
          // -filter_hw_device             Specify the hardware accelerator to be used with our video filter pipeline.
          return [ "-init_hw_device", "videotoolbox=hw", "-filter_hw_device", "hw" ];

        case "raspbian":

          // We don't need to initialize anything on Raspbian.
          break;

        default:

          // Initialize Intel Quick Sync Video hardware context.
          //
          // -init_hw_device               Initialize our hardware accelerator and assign it a name to be used in the FFmpeg command line.
          // -filter_hw_device             Specify the hardware accelerator to be used with our video filter pipeline.
          return [ "-init_hw_device", "qsv=hw", "-filter_hw_device", "hw" ];
      }
    }

    return [];
  }

  /**
   * Returns the audio encoder arguments to use when transcoding.
   *
   * @param options  - Optional. The encoder options to use for generating FFmpeg arguments.
   * @returns Array of FFmpeg command-line arguments for audio encoding.
   *
   * @example
   *
   * ```ts
   * const args = ffmpegOpts.audioEncoder();
   * ```
   */
  public audioEncoder(options: AudioEncoderOptions = {}): string[] {

    // Resolve the codec default here so every handler sees the same canonicalized shape. Matching the pattern used by `streamEncoder` and `videoDecoder`: the public
    // method is pure normalization plus dispatch; each per-platform handler owns its own arg-emission story.
    const resolved: AudioEncoderOptions = { codec: AudioRecordingCodecType.AAC_ELD, ...options };

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        return this.#macOSAudioEncoderArgs(resolved);

      default:

        return this.#defaultAudioEncoderArgs(resolved);
    }
  }

  /**
   * Emit audio-encode args for macOS, preferring the AudioToolbox native encoder (`aac_at`) when advertised. Falls back to `defaultAudioEncoderArgs` when `aac_at` is
   * unavailable, which typically means using libfdk_aac. Matches the per-platform handler pattern used throughout the class.
   *
   * @param options - Resolved audio encoder options with the codec field defaulted.
   * @returns The macOS-appropriate audio-encoder args, or the default fallback when `aac_at` is missing.
   */
  #macOSAudioEncoderArgs(options: AudioEncoderOptions): string[] {

    if(!this.#codecSupport.hasEncoder("aac", "aac_at")) {

      return this.#defaultAudioEncoderArgs(options);
    }

    // aac_at is the macOS audio encoder API.
    //
    // -codec:a aac_at                  Use the aac_at encoder on macOS.
    // -aac_at_mode cbr                 Constant-bitrate mode for AAC_ELD - HomeKit event recording is strict about rate, so a steady bitrate is what it wants.
    // -aac_at_mode vbr + -q:a 2        Variable-bitrate mode for AAC_LC, letting the encoder optimize audio within the requested bitrate envelope.
    const args = [ "-codec:a", "aac_at" ];

    switch(options.codec) {

      case AudioRecordingCodecType.AAC_ELD:

        args.push("-aac_at_mode", "cbr");

        break;

      case AudioRecordingCodecType.AAC_LC:
      default:

        args.push("-aac_at_mode", "vbr", "-q:a", "2");

        break;
    }

    return args;
  }

  /**
   * Emit audio-encode args for the default (non-macOS) path using `libfdk_aac`. Returns `[]` when libfdk_aac is not advertised, which is effectively fatal for audio -
   * the caller will have no audio encoder to feed FFmpeg. This is the "essentially dead in the water" outcome we document at the call sites.
   *
   * @param options - Resolved audio encoder options with the codec field defaulted.
   * @returns The libfdk_aac-based audio-encoder args, or `[]` when libfdk_aac is unavailable.
   */
  #defaultAudioEncoderArgs(options: AudioEncoderOptions): string[] {

    if(!this.#codecSupport.hasEncoder("aac", "libfdk_aac")) {

      return [];
    }

    // FFmpeg doesn't natively support AAC-ELD, so libfdk_aac is our cross-platform choice.
    //
    // -codec:a libfdk_aac              Use the libfdk_aac encoder.
    // -afterburner 1                   Increases audio quality at the expense of a small CPU overhead in libfdk_aac.
    // -vbr 4                           Variable-bitrate mode 4, added only for AAC_LC. AAC_ELD stays at the library default (CBR).
    const args = [ "-codec:a", "libfdk_aac", "-afterburner", "1" ];

    if(options.codec !== AudioRecordingCodecType.AAC_ELD) {

      args.push("-vbr", "4");
    }

    return args;
  }

  /**
   * Returns the audio encoder arguments for Opus: libopus in its low-delay mode at 48 kHz, at the requested bitrate, channel count and packet time. Returns `[]` when
   * the host's FFmpeg has no libopus, as `audioEncoder` does when the host has no AAC encoder, so a caller checks `transcodingSupport` first.
   *
   * @param options - The Opus encoder options to use.
   * @returns Array of FFmpeg command-line arguments for Opus audio encoding, or `[]` when libopus is unavailable.
   *
   * @example
   *
   * ```ts
   * const args = ffmpegOpts.opusEncoder({ bitrate: 32 });
   * ```
   */
  public opusEncoder({ bitrate, channels = 1, packetTime = 20 }: OpusEncoderOptions): string[] {

    if(!this.#codecSupport.hasEncoder("opus", "libopus")) {

      return [];
    }

    // -codec:a libopus                 Use the libopus encoder.
    // -application lowdelay            Low-delay mode, which gives up a little coding efficiency for the shortest algorithmic delay libopus offers.
    // -frame_duration                  The duration of each Opus packet, in milliseconds.
    // -b:a                             The audio bitrate, in kilobits per second.
    // -ac                              The number of audio channels.
    // -ar 48000                        Encode at 48 kHz, the rate Opus codes natively.
    return [

      "-codec:a", "libopus",
      "-application", "lowdelay",
      "-frame_duration", packetTime.toString(),
      "-b:a", bitrate.toString() + "k",
      "-ac", channels.toString(),
      "-ar", "48000"
    ];
  }

  /**
   * The fixed FFmpeg audio decoder used when decoding.
   */
  public readonly audioDecoder: string = "libfdk_aac";

  /**
   * Returns the video decoder arguments to use for decoding video.
   *
   * Whether the decoder runs on hardware and where it leaves its frames depend on the whole pipeline - the source's codec, the hardware flags, and what consumes the
   * frames next - so the decode args are built from the same pipeline description as the rest of the pipeline. The design rule is one object per pipeline, handed to
   * every builder: a caller passes `videoDecoder` the very options object it gives `streamEncoder` or `recordEncoder`, and the decode and encode sides then cannot
   * disagree about where the frames are. A pipeline that decodes on hardware and encodes on hardware keeps its frames on the GPU wherever its chain scales there. One
   * that decodes on hardware and encodes in software - a snapshot, say, which passes `{ hardwareTranscoding: false, inputCodec }` - receives them in system memory, in
   * the stream's own format, and so does a VideoToolbox pipeline whose caller-supplied filters run its chain on the CPU. A source the host's hardware decoder cannot
   * take, or has refused on this instance (see `hardwareDecoderRefused`), decodes in software, and the encoder side of the same pipeline uploads the frames it
   * receives.
   *
   * @param options - Optional. The pipeline's description - typically the `VideoEncoderOptions` the caller hands its encoder. Its source codec, its hardware flags, and
   *                  its caller-supplied filters decide whether the decoder runs on hardware and where it leaves its frames. Each flag resolves exactly as the encoders
   *                  resolve it: an omitted flag takes the class config's value, and a flag the class config has turned off stays off. Omitting the object entirely
   *                  describes an H.264 source in the pipeline the class config describes, with no caller filters.
   * @returns Array of FFmpeg command-line arguments for video decoding, or an empty array when the pipeline decodes in software.
   *
   * @example
   *
   * ```ts
   * // A livestream: the decoder and the encoder read one pipeline description, source codec included.
   * const args = [ ...ffmpegOpts.videoDecoder(encoderOptions), ...ffmpegOpts.streamEncoder(encoderOptions) ];
   *
   * // A snapshot, encoded in software: the decoder hands its frames over in system memory.
   * const snapshotArgs = ffmpegOpts.videoDecoder({ hardwareTranscoding: false, inputCodec: "hevc" });
   * ```
   */
  public videoDecoder(options: Pick<VideoEncoderOptions, "hardwareDecoding" | "hardwareTranscoding" | "inputCodec" | "videoFilters"> = {}): string[] {

    return this.#decoderArgs(this.#resolvePipelineState(options));
  }

  /**
   * Build the decode args of a resolved pipeline. `videoDecoder` and `hevcPipeline` decode through here, each handing it the state its own pipeline resolved, so
   * the decode side of every pipeline reads its residency from the same predicate its encode side does.
   *
   * @param state - The pipeline's resolved state.
   * @returns Array of FFmpeg command-line arguments for video decoding, or an empty array when the pipeline decodes in software.
   */
  #decoderArgs(state: PipelineStateView): string[] {

    const codec = canonicalDecodeCodec(state.inputCodec);

    // Hardware decoding is an all-or-nothing gate for the pipeline. The resolver has already turned it off when the caller opted out, when configureHwAccel disabled it
    // on this host, when the host's hardware decoder cannot take the source's codec, or when it has refused this instance's source, and FFmpeg then falls through to
    // software decoding transparently. A codec outside the supported set resolves it off too; testing the canonical codec here is what hands the handlers the
    // narrowed codec.
    if(!state.hardwareDecoding || !codec) {

      return [];
    }

    // Dispatch to the platform handler. Each handler owns its platform's arg shape and codec-specific mappings. The single switch here is the only place that knows
    // "which handler for which platform."
    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        return this.#macOSHardwareDecodeArgs(state);

      case "raspbian":

        return this.#raspbianHardwareDecodeArgs();

      default:

        return this.#qsvHardwareDecodeArgs(codec, state);
    }
  }

  /**
   * Emit hardware-decode args for the macOS VideoToolbox path. The codec gate has already run in the pipeline resolver (see `hardwareDecodes`), so a source that reaches
   * this handler is one VideoToolbox can decode.
   *
   * @param state - The pipeline's resolved state, which decides whether the decoder keeps its frames on the GPU.
   * @returns The VideoToolbox decoder args.
   */
  #macOSHardwareDecodeArgs(state: PipelineStateView): string[] {

    // -hwaccel videotoolbox           Select VideoToolbox for hardware-accelerated decoding on macOS.
    // -hwaccel_output_format ...      Keep the decoded frames on the GPU, emitted only when the pipeline's encoder runs there too, its chain crops nothing, and the chain
    //                                 scales on the GPU. Without it, the decoder hands frames over in system memory in the stream's own format.
    return [

      "-hwaccel", "videotoolbox",
      ...(this.#decodedFramesOnGpu(state) ? [ GPU_FRAMES_ARG, "videotoolbox_vld" ] : [])
    ];
  }

  /**
   * Emit hardware-decode args for the Intel QSV path. The codec gate has already run in the pipeline resolver (see `hardwareDecodes`), so a source that reaches this
   * handler is one the silicon can decode.
   *
   * @param codec - The canonicalized codec, already narrowed by `decoderArgs` to one of the supported decode codecs.
   * @param state - The pipeline's resolved state, which decides whether the decoder keeps its frames on the GPU.
   * @returns The QSV decoder args.
   */
  #qsvHardwareDecodeArgs(codec: SupportedDecodeCodec, state: PipelineStateView): string[] {

    // -hwaccel qsv                    Select Quick Sync Video for hardware-accelerated decoding.
    // -hwaccel_output_format qsv      Keep frames on the GPU across the filter chain to avoid a needless download+upload round trip, emitted only when the pipeline's
    //                                 encoder runs on the GPU too and its chain crops nothing. Without it, the decoder hands frames over in system memory in the stream's
    //                                 own format.
    // -codec:v <codec>_qsv            Select the specific QSV decoder for the requested codec. The `SupportedDecodeCodec` narrowing makes this lookup total at the
    //                                 type level, so no runtime fallback is required.
    return [

      "-hwaccel", "qsv",
      ...(this.#decodedFramesOnGpu(state) ? [ GPU_FRAMES_ARG, "qsv" ] : []),
      "-codec:v", QSV_DECODER_BY_CODEC[codec]
    ];
  }

  /**
   * Emit hardware-decode args for the Raspberry Pi V4L2 path.
   *
   * Currently returns `[]` unconditionally. The h264_v4l2m2m decoder is broken on FFmpeg 7+ and remains disabled pending an upstream fix; FFmpeg then falls back to
   * software decode. When upstream resolves the decoder regression, this method is the single place to lift the block.
   *
   * @returns An empty array.
   */
  #raspbianHardwareDecodeArgs(): string[] {

    return [];
  }

  /**
   * Returns the FFmpeg crop filter string, or a default no-op filter if cropping is disabled.
   *
   * @returns The crop filter string for FFmpeg.
   */
  public get cropFilter(): string {

    // If we haven't enabled cropping, tell the crop filter to do nothing. FFmpeg's crop filter clamps a width or height expression that exceeds the input
    // frame's own dimension down to that dimension, so a width and height of a hundred times the frame - far beyond anything the input can be - clamps back
    // down to the frame's actual size and the filter passes every frame through untouched.
    if(!this.config.crop) {

      return "crop=w=iw*100:h=ih*100:x=iw*0:y=ih*0";
    }

    // Generate our crop filter based on what the user has configured.
    return "crop=" + [

      "w=iw*" + this.config.crop.width.toString(),
      "h=ih*" + this.config.crop.height.toString(),
      "x=iw*" + this.config.crop.x.toString(),
      "y=ih*" + this.config.crop.y.toString()
    ].join(":");
  }

  /**
   * Returns the FFmpeg scale filter string that fits a frame inside a requested width and height. The output keeps the source's aspect ratio, is never larger than the
   * source, and has even dimensions. Every transcode chain this class builds scales by this same rule, so a consumer composing its own chain, such as a snapshot
   * that follows `cropFilter` with it, receives the size a livestream or recording at that request would carry.
   *
   * @param size - The width and height, in pixels, the output fits inside. A caller may pass the `VideoEncoderOptions` it already holds.
   * @returns The scale filter string for FFmpeg.
   *
   * @example
   *
   * ```ts
   * // A filter chain that crops as configured and then fits the result inside 1920x1080.
   * const filters = [ ffmpegOpts.cropFilter, ffmpegOpts.fitFilter({ height: 1080, width: 1920 }) ].join(", ");
   * ```
   */
  public fitFilter(size: Pick<VideoEncoderOptions, "height" | "width">): string {

    return fitScaler({ height: size.height, scaler: "scale", width: size.width });
  }

  // Conditional splice of the crop filter into a larger filter chain: an array with the filter when cropping is enabled, an empty array otherwise. Both the software
  // (`defaultVideoEncoderOptions`) and hardware (`hardwareFilterChain`) paths inline this splice - centralizing it here keeps "do we emit a crop filter" a one-line
  // decision. Returning a readonly array so callers can only splice, not mutate.
  get #cropFilterSegment(): readonly string[] {

    return this.config.crop ? [this.cropFilter] : [];
  }

  /**
   * Compose the filter chain of a hardware encode: its pixel work from the configured crop through the caller-supplied filters, with a frame-rate change's fps filter
   * where `frameRateChain` places it, ahead of everything for a lowered rate. Crop leads the pixel work because it is a CPU-side filter and the scaler must see the
   * cropped region, and the caller's filters follow the scaler. Where the frames start is the residency predicate's answer (see
   * `decodedFramesOnGpu`), which keeps them in system memory whenever crop is configured, and where they cross between system memory and the GPU after that follows
   * from where the chain scales (see `scalesOnGpu`). A chain that scales on the GPU uploads ahead of its scaler when its frames reach it in system memory, and on Quick
   * Sync downloads after it when caller filters follow. A chain that scales on the CPU runs every filter in system memory, and the upload, where the platform has one,
   * closes it. The caller's filters therefore need no bridge of their own. Each chain hands `frameRateChain` its part up to the scaler and its part after it, so a
   * frame-rate change takes the same place here as on the software chain.
   *
   * Every HomeKit stream is 8-bit H.264, so each chain also decides where a 10-bit source becomes 8-bit. The Quick Sync scaler and the VideoToolbox upload fix the
   * transfer format, and Raspberry Pi's conversion fixes yuv420p. A VideoToolbox chain whose frames stay on the GPU from the decoder fixes no format, and relies on
   * the encoder, which converts GPU frames of any depth itself.
   */
  #hardwareFilterChain(options: ResolvedVideoEncoderOptions): string[] {

    const upload = this.#getHardwareTransferFilters(options);

    // Every scaler below fits the output inside the requested width and height by the one rule `fitScaler` states, so a request receives the same size whichever
    // scaler the platform runs. This is our default software scaler.
    //
    // scale=w=...:h=...                 Fit the video inside the requested width and height, keeping its aspect ratio, never larger than the source, at even dimensions.
    // in_range/out_range=auto           Let FFmpeg infer the input and output color ranges rather than forcing a conversion.
    const swScale = this.fitFilter(options);

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        if(this.#scalesOnGpu(options)) {

          // On macOS we use the VideoToolbox scaler (scale_vt), which provides hardware-accelerated scaling. This is significantly more efficient than software
          // scaling and can handle higher throughput with lower CPU usage. scale_vt runs on the GPU, fits the frame by the same rule as the software scaler, and hands
          // its output straight to the encoder.
          return frameRateChain({

            rates: options,
            scaling: [ ...this.#cropFilterSegment, ...upload, fitScaler({ height: options.height, scaler: "scale_vt", width: options.width }) ],
            tail: []
          });
        }

        // The chain runs on the CPU. The decoder hands its frames over in system memory, we scale in software, the caller's filters follow, and the upload closes the
        // chain.
        return frameRateChain({ rates: options, scaling: [ ...this.#cropFilterSegment, swScale ], tail: [ ...options.videoFilters, ...upload ] });

      case "raspbian":

        // Raspberry Pi uses the standard software scaler. Hardware scaling capabilities vary by model, so we use the reliable software path.
        return frameRateChain({ rates: options, scaling: [ ...this.#cropFilterSegment, ...upload, swScale ], tail: options.videoFilters });

      default:

        // When using Intel Quick Sync Video, we execute GPU-accelerated operations using the vpp_qsv post-processing filter. When caller filters follow, a download after
        // it brings its output back to system memory.
        //
        // format=nv12                   Hand the frames on in the transfer format, whatever the source's bit depth. The Quick Sync H.264 encoder takes only 8-bit
        //                               frames, and the download ahead of caller filters can only emit the format the scaler produced.
        // w=...:h=...                   Fit the video inside the requested width and height, keeping its aspect ratio, never larger than the source, at even dimensions.
        return frameRateChain({

          rates: options,
          scaling: [ ...this.#cropFilterSegment, ...upload, fitScaler({ height: options.height, scaler: "vpp_qsv", width: options.width }) ],
          tail: [ ...(options.videoFilters.length ? [ "hwdownload", "format=" + GPU_TRANSFER_PIXEL_FORMAT ] : []), ...options.videoFilters ]
        });
    }
  }

  // Generates the default set of FFmpeg video encoder arguments for software transcoding using libx264. Builds command-line options based on the provided encoder
  // options - bitrate, H.264 profile and level, pixel format, frame rate, buffer size, and optional smart quality settings. Used internally when hardware-accelerated
  // transcoding is not enabled or supported; reachable from outside only through the public `streamEncoder` / `recordEncoder` dispatchers.
  #defaultVideoEncoderOptions(options: ResolvedVideoEncoderOptions): string[] {

    // Build our filter chain. The universal rule across every encoder path in this class is that `crop` is a CPU-side filter and must operate on frames in system
    // memory. A software encode never transfers: a hardware decoder feeding it hands its frames over in system memory, so the whole chain runs on the CPU from its
    // first filter, and the caller's filters follow the scaler with no download bridged in ahead of them. A frame-rate change takes the place `frameRateChain` gives
    // it, the same place it takes on every hardware chain.
    //
    // crop=...                          Applied when `config.crop` is set. Uses relative iw/ih multipliers so the crop rectangle scales with source resolution;
    //                                   sized against the source frame and feeds the cropped region into the scaler so aspect-ratio math reflects the crop.
    // scale=w=...:h=...                 Fit the video inside HomeKit's requested width and height, keeping its aspect ratio, never larger than the source, at even
    //                                   dimensions.
    // fps=                              Provide the frame rate HomeKit requests, wherever it differs from the input's.
    const videoFilters = frameRateChain({ rates: options, scaling: [ ...this.#cropFilterSegment, this.fitFilter(options) ], tail: options.videoFilters });

    // Default to the tried-and-true libx264. We use the following options by default:
    //
    // -codec:v libx264                  Use the excellent libx264 H.264 encoder.
    // -preset veryfast                  Use the veryfast encoding preset in libx264, which provides a good balance of encoding speed and quality.
    // -profile:v                        Use the H.264 profile that HomeKit is requesting when encoding.
    // -level:v                          Use the H.264 profile level that HomeKit is requesting when encoding.
    // -pix_fmt yuv420p                  Encode 8-bit 4:2:0. libx264 also takes 10-bit input, and a 10-bit source it was handed as-is would need a bit depth no profile
    //                                   HomeKit requests can carry. FFmpeg folds the conversion into the chain's scaler, so an 8-bit yuv420p source pays nothing for it.
    // -noautoscale                      Don't attempt to scale the video stream automatically.
    // -bf 0                             Disable B-frames when encoding to increase compatibility against occasionally finicky HomeKit clients.
    // -filter:v                         Crop the video and fit it inside the requested size, keeping its aspect ratio, never larger than the source, at even
    //                                   dimensions.
    // -g:v                              Set the group of pictures to the number of frames per second * the interval in between keyframes to ensure a solid
    //                                   livestreaming experience.
    // -bufsize size                     This is the decoder buffer size, which drives the variability / quality of the output bitrate.
    // -maxrate bitrate                  The maximum bitrate tolerance, used with -bufsize. This provides an upper bound on bitrate, with a little bit extra to
    //                                   allow encoders some variation in order to maximize quality while honoring bandwidth constraints.
    const encoderOptions = [

      "-codec:v", "libx264",
      "-preset", "veryfast",
      "-profile:v", this.#getH264Profile(options.profile),
      "-level:v", this.#getH264Level(options.level),
      "-pix_fmt", "yuv420p",
      "-noautoscale",
      "-bf", "0",
      "-filter:v", videoFilters.join(", "),
      "-g:v", gopArg(options),
      "-bufsize", bufsizeArg(options),
      "-maxrate", maxrateArg(options)
    ];

    // Using libx264's constant rate factor mode produces generally better results across the board. We use a capped CRF approach, allowing libx264 to
    // make intelligent choices about how to adjust bitrate to achieve a certain quality level depending on the complexity of the scene being encoded, but
    // constraining it to a maximum bitrate to stay within the bandwidth constraints HomeKit is requesting.
    if(options.smartQuality) {

      // -crf 20                         Use a constant rate factor of 20, to allow libx264 the ability to vary bitrates to achieve the visual quality we
      //                                 want, constrained by our maximum bitrate.
      encoderOptions.push("-crf", "20");
    } else {

      // For recording HKSV, we really want to maintain a tight rein on bitrate and don't want to freelance with perceived quality for two reasons - HKSV
      // is very latency sensitive and it's also very particular about bitrates and the specific format of the stream it receives. The second reason is that
      // HKSV typically requests bitrates of around 2000kbps, which results in a reasonably high quality recording, as opposed to the typical 2-300kbps
      // that livestreaming from the Home app itself generates. Those lower bitrates in livestreaming really benefit from the magic that using a good CRF value
      // can produce in libx264.
      encoderOptions.push("-b:v", bitrateArg(options));
    }

    // The timing arguments close the list, so each frame keeps the time the filter graph gave it.
    return [ ...encoderOptions, ...FRAME_TIMING_ARGS ];
  }

  /**
   * Returns the video encoder options to use for HomeKit Secure Video (HKSV) event recording.
   *
   * The list ends with the encode's timing arguments, so each frame keeps the time its source gave it. A caller changes the output rate through `fps` and appends no
   * `-r` or sync mode of its own: FFmpeg refuses the first beside the timing arguments, and the second repeats frames without bound.
   *
   * @param options          - Encoder options to use.
   * @returns Array of FFmpeg command-line arguments for video encoding.
   */
  public recordEncoder(options: VideoEncoderOptions): string[] {

    // HKSV is strict about bitrates and format, so smart quality is always disabled for recordings. Every other concern - default merging, clamping hardware flags
    // against the resolved class config, dispatch to the per-platform handler - is identical to the livestream path. The shape below reflects that: `recordEncoder`
    // overrides smartQuality, then flows through the same machinery as `streamEncoder`. Raspberry Pi is a platform-specific divergence - its hardware v4l2m2m
    // encoder is unreliable for HKSV event recording, so we fall back to libx264 regardless of the resolved `hardwareTranscoding` flag. On every other platform the
    // streaming dispatcher handles the rest.
    const recordingInput: VideoEncoderOptions = { ...options, smartQuality: false };

    // Recording falls back to software wherever it can't use the hardware encoder (Raspberry Pi today). This is the same predicate maxSourcePixels("record") consults, so
    // the encoder choice and the source ceiling are guaranteed consistent and evolve together when the upstream v4l2m2m regression is fixed.
    if(!this.hardwareEncodes("record")) {

      return this.#defaultVideoEncoderOptions(this.#resolveEncoderOptions(recordingInput));
    }

    return this.streamEncoder(recordingInput);
  }

  /**
   * Returns the video encoder options to use when transcoding for livestreaming.
   *
   * The list ends with the encode's timing arguments, so each frame keeps the time its source gave it. A caller changes the output rate through `fps` and appends no
   * `-r` or sync mode of its own: FFmpeg refuses the first beside the timing arguments, and the second repeats frames without bound.
   *
   * @param options          - Encoder options to use.
   * @returns Array of FFmpeg command-line arguments for video encoding.
   *
   * @example
   *
   * ```ts
   * const args = ffmpegOpts.streamEncoder(encoderOptions);
   * ```
   */
  public streamEncoder(options: VideoEncoderOptions): string[] {

    const resolved = this.#resolveEncoderOptions(options);

    // Software-only path. libx264 has its own filter-chain story (crop, scale, and its 8-bit input format) and is self-contained in defaultVideoEncoderOptions.
    if(!resolved.hardwareTranscoding) {

      return this.#defaultVideoEncoderOptions(resolved);
    }

    // Hardware path. Pre-compute shared state once and dispatch to the per-platform handler. Each handler owns its platform's full encoder story: codec selection,
    // profile encoding (string vs. numeric), level override, bitrate / quality-mode fork (-q:v / -b:v / -global_quality), and any platform-specific flags like
    // -allow_sw / -realtime / -reset_timestamps. The dispatcher prepends the init-device args and appends the timing arguments that close the list, so each of those
    // concerns lives in one place.
    const context = this.#hardwareStreamContext(resolved);

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":

        return [ ...context.init, ...this.#macOSAppleStreamEncoderArgs(resolved, context), ...FRAME_TIMING_ARGS ];

      case "macOS.Intel":

        return [ ...context.init, ...this.#macOSIntelStreamEncoderArgs(resolved, context), ...FRAME_TIMING_ARGS ];

      case "raspbian":

        return [ ...context.init, ...this.#raspbianStreamEncoderArgs(resolved, context), ...FRAME_TIMING_ARGS ];

      default:

        return [ ...context.init, ...this.#qsvStreamEncoderArgs(resolved, context), ...FRAME_TIMING_ARGS ];
    }
  }

  /**
   * Merge the caller's encoder options with our defaults and clamp the hardware flags against the resolved class config. This is the single source of truth for "what
   * hardware state does this call run in" - every public encoder method flows its input through here before dispatching, so no downstream handler ever sees unresolved
   * or unclamped values. The helper is stable under repeat application: a resolved options object passed back through this helper produces an identical result,
   * which makes safe the `recordEncoder` -> `streamEncoder` delegation chain.
   *
   * Each resolver-guaranteed field is computed with one formula:
   *
   *   `resolved = (caller ?? classDefault) && clamp`
   *
   * `??` coalesces undefined (whether from omission or explicit-undefined spread) to the class default; `&&` then clamps against the resolved class capability so a
   * caller can only ever downgrade a flag, never upgrade one, and hardware decoding is clamped by the codec gate and a recorded refusal as well. `smartQuality` has no
   * class-level counterpart and no clamp - it defaults to `true` when the caller omits it and passes through otherwise. `inputCodec` and `videoFilters` likewise have
   * no clamp - the shared pipeline resolver defaults the codec to H.264 and normalizes the filters to an empty array on omission, so downstream code always reads
   * definite values and never re-derives an undefined guard. The result satisfies `Required<Pick<...>>` at the type level *and* at runtime because the formula
   * produces a concrete value on every branch; there is no code path that can leave a resolver-guaranteed field undefined.
   *
   * @param options - The caller-supplied encoder options.
   * @returns A resolved options object with defaults filled in and hardware flags clamped against the resolved class config. The resolver-guaranteed fields
   *          (`hardwareDecoding`, `hardwareTranscoding`, `inputCodec`, `smartQuality`, `videoFilters`) are narrowed to `Required` in the return type so downstream
   *          handlers see definite booleans, a definite codec, and a definite `readonly string[]`.
   */
  #resolveEncoderOptions(options: VideoEncoderOptions): ResolvedVideoEncoderOptions {

    return {

      ...options,
      ...this.#resolvePipelineState(options),
      smartQuality: options.smartQuality ?? true
    };
  }

  /**
   * Resolve a pipeline's state against the class config. The one resolution every builder applies - the encoders through `resolveEncoderOptions`, the decoder
   * through `videoDecoder`, and the HEVC pipeline through `hevcPipeline` - so the decode and encode sides of a pipeline handed the same object always read the same
   * state. Each hardware flag takes one formula:
   *
   *   `resolved = (caller ?? classDefault) && clamp`
   *
   * and hardware decoding is further clamped by the codec gate (see `hardwareDecodes`) and by a refusal the instance has recorded (see `hardwareDecoderRefused`), so
   * the resolved flag says whether the decoder actually runs on hardware for this source. The source's codec defaults to H.264, the caller filters, which on
   * VideoToolbox decide where the decoder hands its frames over, normalize to an empty array on omission, and the chain crops whenever a crop is configured.
   *
   * @param options - The caller's hardware flags, source codec, and caller filters, any of which may be omitted.
   * @returns The resolved view: each flag a definite boolean a caller can only ever have downgraded from the class config, never upgraded, a definite source codec, a
   *          definite filter list, and whether the chain crops.
   */
  #resolvePipelineState(options: Pick<VideoEncoderOptions, "hardwareDecoding" | "hardwareTranscoding" | "inputCodec" | "videoFilters">): PipelineStateView {

    const inputCodec = options.inputCodec ?? "h264";

    return {

      crops: Boolean(this.config.crop),
      hardwareDecoding: (options.hardwareDecoding ?? this.config.hardwareDecoding) && this.config.hardwareDecoding && !this.#hardwareDecoderRefused &&
        this.#hardwareDecodes(inputCodec),
      hardwareTranscoding: (options.hardwareTranscoding ?? this.config.hardwareTranscoding) && this.config.hardwareTranscoding,
      inputCodec,
      videoFilters: options.videoFilters ?? []
    };
  }

  /**
   * Pre-compute the shared state every hardware-stream encoder path consumes. Having this in a dedicated helper keeps each per-platform handler a pure function of
   * `(options, context)`, with the shared computation centralized in exactly one place rather than duplicated inline at the start of every branch.
   *
   * - `bufsize`, `gop`, `maxrate` are the pre-formatted rate-control strings every hardware handler splices directly into its `-bufsize` / `-g:v` / `-maxrate` args.
   *   Sourced from the module-scope `bufsizeArg` / `gopArg` / `maxrateArg` helpers so the software and hardware paths share one derivation of each.
   * - `filterChain` is the comma-joined `-filter:v` value: a lowered rate's fps filter first, then crop when configured (CPU-side filter), then the platform's
   *   scaler with whatever transfers put the frames where each step needs them, a raised rate's fps filter after the scaler, and the caller's `videoFilters` after
   *   that, the fps filter placed by `frameRateChain`; see `hardwareFilterChain`.
   * - `init` is the platform-specific hardware-device init args (`-init_hw_device` / `-filter_hw_device`, emitted whenever the chain uploads on macOS or on generic
   *   QSV hosts). Prepended by the dispatcher before the handler's output.
   */
  #hardwareStreamContext(options: ResolvedVideoEncoderOptions): HardwareStreamContext {

    return {

      bufsize: bufsizeArg(options),
      filterChain: this.#hardwareFilterChain(options).join(", "),
      gop: gopArg(options),
      init: this.#getHardwareDeviceInit(options),
      maxrate: maxrateArg(options)
    };
  }

  /**
   * Emit hardware-encode args for macOS Apple Silicon using `h264_videotoolbox`.
   *
   * Apple Silicon supports a quality-constraint mode via `-q:v`, which lets VideoToolbox vary bitrate to achieve a target visual quality bounded by `-maxrate`. When
   * smart quality is off, falls back to a fixed average bitrate via `-b:v`. `-level:v 0` lets the hardware encoder decide the level itself (the API is particular
   * about explicit level values).
   */
  #macOSAppleStreamEncoderArgs(options: ResolvedVideoEncoderOptions, context: HardwareStreamContext): string[] {

    const args = [

      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", this.#getH264Profile(options.profile),
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", context.filterChain,
      "-g:v", context.gop,
      "-bufsize", context.bufsize,
      "-maxrate", context.maxrate
    ];

    if(options.smartQuality) {

      // -q:v 90 lets VideoToolbox vary bitrate to achieve target visual quality, capped by -maxrate. Apple Silicon-specific.
      args.push("-q:v", "90");
    } else {

      args.push("-b:v", bitrateArg(options));
    }

    return args;
  }

  /**
   * Emit hardware-encode args for Intel-based Macs using `h264_videotoolbox`.
   *
   * The Intel VideoToolbox encoder lacks a quality-constraint mode - hardware and API limitations only support a fixed average bitrate via `-b:v`, regardless of the
   * caller's smart-quality preference. smartQuality still influences `-maxrate` via `context.maxrate` (headroom added on top), but no `-q:v` emission exists on this
   * path. The arg shape otherwise matches the Apple Silicon handler.
   */
  #macOSIntelStreamEncoderArgs(options: ResolvedVideoEncoderOptions, context: HardwareStreamContext): string[] {

    return [

      "-codec:v", "h264_videotoolbox",
      "-allow_sw", "1",
      "-realtime", "1",
      "-profile:v", this.#getH264Profile(options.profile),
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", context.filterChain,
      "-b:v", bitrateArg(options),
      "-g:v", context.gop,
      "-bufsize", context.bufsize,
      "-maxrate", context.maxrate
    ];
  }

  /**
   * Emit hardware-encode args for Raspberry Pi using `h264_v4l2m2m`.
   *
   * v4l2m2m wants the numeric H.264 profile encoding (66 / 77 / 100), not the canonical string form - see `getH264Profile`'s `numeric` argument. Like Intel Mac, the
   * v4l2m2m encoder has no quality-constraint mode; `-b:v` is always emitted. `-reset_timestamps 1` is required for the Pi encoder to produce usable output. No
   * `-level:v` is emitted - v4l2m2m manages levels internally.
   */
  #raspbianStreamEncoderArgs(options: ResolvedVideoEncoderOptions, context: HardwareStreamContext): string[] {

    return [

      "-codec:v", "h264_v4l2m2m",
      "-profile:v", this.#getH264Profile(options.profile, true),
      "-bf", "0",
      "-noautoscale",
      "-reset_timestamps", "1",
      "-filter:v", context.filterChain,
      "-b:v", bitrateArg(options),
      "-g:v", context.gop,
      "-bufsize", context.bufsize,
      "-maxrate", context.maxrate
    ];
  }

  /**
   * Emit hardware-encode args for Intel QSV using `h264_qsv`.
   *
   * FFmpeg picks QSV's rate control from the combination of flags it is given. `-global_quality` beside a `-b:v` and a higher `-maxrate` selects quality-defined variable
   * bitrate (QVBR), which holds a visual quality under a bitrate ceiling, analogous to VideoToolbox's `-q:v` on Apple Silicon. `-b:v` beside an equal `-maxrate` selects
   * constant bitrate, which is what we use when smart quality is off. Both need `-b:v`...without it, a `-maxrate` makes FFmpeg discard the quality and the ceiling alike
   * and encode at a fixed quantizer of its own. `-level:v 0` lets the QSV encoder pick its own level - the hardware encoder handles this better than honoring an explicit
   * HomeKit-requested level.
   */
  #qsvStreamEncoderArgs(options: ResolvedVideoEncoderOptions, context: HardwareStreamContext): string[] {

    const args = [

      "-codec:v", "h264_qsv",
      "-profile:v", this.#getH264Profile(options.profile),
      "-level:v", "0",
      "-bf", "0",
      "-noautoscale",
      "-filter:v", context.filterChain,
      "-g:v", context.gop,
      "-bufsize", context.bufsize
    ];

    if(options.smartQuality) {

      // We let a complex scene spend up to twice the target bitrate to hold its quality. The ceiling scales with the target, so a stream meant for a slow connection
      // stays proportionately small.
      const ceiling = 2 * options.bitrate;

      // -maxrate                        The ceiling on the bitrate.
      // -b:v                            QSV holds this as an average even while it targets a quality, so we set it just below the ceiling...at the target bitrate, a
      //                                 scene that stays busy would settle back to it and lose the quality we're after. It can't equal the ceiling, which would select
      //                                 constant bitrate.
      // -global_quality 20              The visual quality to hold, from 1, the best, to 51.
      args.push("-maxrate", bitrateArg({ bitrate: ceiling }), "-b:v", bitrateArg({ bitrate: ceiling - HOMEKIT_STREAMING_HEADROOM }), "-global_quality", "20");
    } else {

      args.push("-maxrate", context.maxrate, "-b:v", bitrateArg(options));
    }

    return args;
  }

  /**
   * Returns the whole video side of one FFmpeg command line that decodes a source once and encodes it to one or more HEVC targets.
   *
   * Where the decoded frames live, the hardware device setup and the split are each one decision per input, so one call makes them for every target together. Every
   * target encodes the same way: on the host's hardware HEVC encoder wherever `transcodingSupport` reports one and the caller has not turned hardware transcoding off,
   * and with libx265 everywhere else. The hardware flags resolve exactly as `videoDecoder` and the H.264 encoders resolve them, so a caller can only turn hardware off,
   * and a refusal the instance has recorded (see `hardwareDecoderRefused`) decodes in software. HEVC availability never writes to the instance's configuration, which
   * keeps describing H.264.
   *
   * The frames stay on the GPU only when the decode and every encode run there and the chain scales there. Otherwise the decoder hands them over in system memory, and
   * hardware encodes share one upload ahead of the split. The pipeline applies no crop: a copied output beside it cannot be cropped, and every output of one camera
   * shows the same picture, so the instance's crop plays no part in where the frames live. Each target scales by the fit rule `fitFilter` states, and the pipeline
   * never raises a frame rate: a target above the input's rate is encoded at the input's, and a target below it goes through FFmpeg's `fps` filter, which re-times the
   * frames it keeps onto an even grid, holds the target's rate when a camera lowers its own, and repeats a frame when the next comes late. Every encoded frame keeps the
   * time the filter graph gave it, and every target is 8-bit Main with no reordered frames, whatever the source's bit depth.
   *
   * @param options - The pipeline's description: its hardware flags, the source's codec and frame rate, and its targets.
   * @returns The decode args, the graph args, one output argument list per target, and whether the `fps` filter re-times each target's frames.
   *
   * @example
   *
   * ```ts
   * // A camera's stream decoded once into a full-rate output and a smaller half-rate one, each written to its own pipe.
   * const pipeline = ffmpegOpts.hevcPipeline({
   *
   *   inputCodec: "h264",
   *   inputFps: 30,
   *   targets: [
   *
   *     { bitrate: 2000, fps: 30, height: 1080, idrInterval: 4, peakBitrate: 3000, width: 1920 },
   *     { bitrate: 500, fps: 15, height: 360, idrInterval: 4, peakBitrate: 750, width: 640 }
   *   ]
   * });
   *
   * const args = [ ...pipeline.decoderArgs, "-f", "mp4", "-i", "pipe:0", ...pipeline.graphArgs, ...(pipeline.outputArgs[0] ?? []), "-f", "mp4", "pipe:1",
   *   ...(pipeline.outputArgs[1] ?? []), "-f", "mp4", "pipe:3" ];
   * ```
   */
  public hevcPipeline(options: HevcPipelineOptions): HevcPipeline {

    const resolved = this.#resolvePipelineState(options);
    const hardwareEncoder = resolved.hardwareTranscoding ? this.#hevcHardwareEncoder : null;

    // The pipeline's own state. It encodes on hardware only where the host has a hardware HEVC encoder, and it crops nothing, so the residency predicate and every helper
    // that reads it answer for this pipeline rather than for an H.264 chain over the same instance.
    const state: PipelineStateView = { ...resolved, crops: false, hardwareTranscoding: hardwareEncoder !== null };
    const encoder = hardwareEncoder ?? "libx265";

    // A hardware encode whose chain scales on the GPU takes that encoder's GPU scaler, and every other chain scales in software. A target below the input's rate is
    // re-timed by the fps filter, and every other target keeps its frames' own times at the input's rate.
    const scaler = ((hardwareEncoder !== null) && this.#scalesOnGpu(state)) ? HEVC_GPU_SCALER[hardwareEncoder] : "scale";
    const plans = options.targets.map((target) => ({ retimed: target.fps < options.inputFps, target }));
    const label = (index: number): string => "[hevc" + index.toString() + "]";

    // Each target's own chain:
    //
    // fps=                              Lower a target below the input's rate to its own, ahead of its scaler so the scaler handles only the frames the target keeps.
    // scale=, scale_vt=, vpp_qsv=       Fit the video inside the target's width and height, keeping its aspect ratio, never larger than the source, at even dimensions.
    const chains = plans.map(({ retimed, target }) => [

      ...(retimed ? ["fps=" + target.fps.toString()] : []),
      fitScaler({ height: target.height, scaler, width: target.width })
    ]);

    // The graph reads the first video stream of the first input. Ahead of the targets' chains sit the one upload, when frames reach a hardware encode from system
    // memory, and the split, which hands every target the same decoded frames so the source is decoded once. One target is the same graph without the split.
    const lead = this.#getHardwareTransferFilters(state);
    const graph = (plans.length > 1) ?
      [

        "[0:v:0]" + [ ...lead, "split=" + plans.length.toString() ].join(", ") + plans.map((_, index) => "[split" + index.toString() + "]").join(""),
        ...chains.map((chain, index) => "[split" + index.toString() + "]" + chain.join(", ") + label(index))
      ].join("; ") :
      "[0:v:0]" + [ ...lead, ...chains.flat() ].join(", ") + label(0);

    // Every target's output arguments end alike, with its sample-entry tag and the timing arguments every encoded output ends with (see `FRAME_TIMING_ARGS`):
    //
    // -tag:v hvc1                       Mark the output's HEVC sample entry hvc1, the form Apple's players require. FFmpeg's own default for HEVC in MP4 is hev1.
    return {

      decoderArgs: this.#decoderArgs(state),
      graphArgs: [ ...this.#getHardwareDeviceInit(state), "-filter_complex", graph ],
      outputArgs: plans.map(({ retimed, target }, index) => [

        "-map", label(index),
        ...this.#hevcEncoderArgs(encoder, target, retimed ? target.fps : options.inputFps),
        "-tag:v", "hvc1",
        ...FRAME_TIMING_ARGS
      ]),
      retimed: plans.map(({ retimed }) => retimed)
    };
  }

  /**
   * Emit the encode args of one HEVC target on its pipeline's encoder. Every arm encodes 8-bit Main with no reordered frames, aims at the target's bitrate and holds
   * its peak bitrate as the ceiling, and places a keyframe every `idrInterval` seconds on a fixed interval and never at a scene cut.
   *
   * @param encoder - The pipeline's HEVC encoder.
   * @param target  - The target to encode.
   * @param fps     - The rate the target encodes at, which the pipeline never sets above the input's.
   * @returns The target's encoder args.
   */
  #hevcEncoderArgs(encoder: HevcEncoder, target: HevcTarget, fps: number): string[] {

    const gop = gopArg({ fps, idrInterval: target.idrInterval });

    // Every arm controls its rate alike:
    //
    // -b:v                              The bitrate the encoder aims at.
    // -maxrate                          The peak bitrate, which the encoder holds as its ceiling.
    // -bufsize                          The rate-control buffer, sized at twice the target bitrate as it is for every other encoder here.
    const rateControl = [ "-b:v", bitrateArg(target), "-maxrate", bitrateArg({ bitrate: target.peakBitrate }), "-bufsize", bufsizeArg(target) ];

    switch(encoder) {

      case "hevc_qsv":

        // -codec:v hevc_qsv               Use the Intel Quick Sync Video HEVC encoder.
        // -profile:v main                 Encode 8-bit Main. The Quick Sync scaler ahead of it hands its frames on in the 8-bit transfer format.
        // -bf 0                           Disable B-frames, so no frame is reordered.
        // -noautoscale                    Don't attempt to scale the video stream automatically.
        // -g:v                            A keyframe every idrInterval seconds, as the frames per second * the interval in between keyframes.
        // -adaptive_i 0                   Keep Quick Sync from inserting keyframes of its own, so they fall on the interval alone and never at a scene cut.
        return [ "-codec:v", "hevc_qsv", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", gop, "-adaptive_i", "0", ...rateControl ];

      case "hevc_videotoolbox":

        // -codec:v hevc_videotoolbox      Use the VideoToolbox HEVC encoder on macOS.
        // -allow_sw 1                     Let VideoToolbox fall back to its own software encoder where the hardware has no HEVC encoder.
        // -realtime 1                     Ask VideoToolbox to encode at least as fast as the frames arrive.
        // -profile:v main                 Encode 8-bit Main. VideoToolbox converts the frames of a 10-bit source itself.
        // -bf 0                           Disable B-frames, so no frame is reordered.
        // -noautoscale                    Don't attempt to scale the video stream automatically.
        // -g:v                            A keyframe every idrInterval seconds, as the frames per second * the interval in between keyframes. VideoToolbox places none
        //                                 at a scene cut.
        return [ "-codec:v", "hevc_videotoolbox", "-allow_sw", "1", "-realtime", "1", "-profile:v", "main", "-bf", "0", "-noautoscale", "-g:v", gop, ...rateControl ];

      case "libx265":

        // -codec:v libx265                Use the libx265 software HEVC encoder.
        // -preset superfast               A preset fast enough for a software encode of several targets to keep pace with a live camera, keeping more of x265's coding
        //                                 tools than ultrafast does.
        // -profile:v main                 Encode 8-bit Main.
        // -pix_fmt yuv420p                Encode 8-bit 4:2:0. libx265 refuses Main on a 10-bit source, so a 10-bit source becomes 8-bit here, the conversion folded into
        //                                 the target's scaler.
        // -bf 0                           Disable B-frames, so no frame is reordered.
        // -noautoscale                    Don't attempt to scale the video stream automatically.
        // -g:v                            A keyframe every idrInterval seconds, as the frames per second * the interval in between keyframes.
        // -keyint_min                     Hold the shortest distance between keyframes to the same interval, so they fall on it alone.
        // -x265-params ...                Keep libx265 quiet below errors, make every keyframe an IDR frame rather than an open-GOP one, place no keyframe at a scene
        //                                 cut, and state the rate the target encodes at. FFmpeg hands an encoder the rate it guesses for the input, and libx265 spends
        //                                 its bitrate by the rate it is told, so the stated rate holds the bitrate whatever FFmpeg guesses.
        return [ "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", gop, "-keyint_min", gop,
          "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=" + fps.toString(), ...rateControl ];
    }
  }

  /**
   * What the host's FFmpeg offers for transcoding a camera's stream to HEVC and Opus: the hardware HEVC encoder `hevcPipeline` uses by default, the software HEVC
   * encoder, and whether libopus is there. The hardware encoder is named only where the pipeline would use it by default: this instance's resolved hardware
   * transcoding is on and the host's FFmpeg advertises the encoder, `hevc_videotoolbox` on a Mac and `hevc_qsv` on a Quick Sync host. A Raspberry Pi names none. On a
   * Quick Sync host that resolved state already rests on the Quick Sync runtime passing the codec probe's test run.
   *
   * The report reads what the host's FFmpeg advertises and runs no test encode of its own, as nothing does for the H.264 hardware encoders, so an advertised encoder is
   * not proof that this chip can encode with it. A process whose encoder cannot start fails at once through the ending rule, and the plugin chooses what to do next. The
   * Quick Sync and Intel Mac arms are untested on real hardware: their argument vectors are tested, and an Intel Mac's vector has run on Apple silicon. A Quick Sync
   * encoder takes its rate from FFmpeg's reading of the input and has no setting of its own, so its bitrate follows that reading.
   */
  public get transcodingSupport(): TranscodingSupport {

    return {

      hevcHardwareEncoder: this.#hevcHardwareEncoder,
      hevcSoftwareEncoder: this.#codecSupport.hasEncoder("hevc", "libx265") ? "libx265" : null,
      opusEncoder: this.#codecSupport.hasEncoder("opus", "libopus")
    };
  }

  // The hardware HEVC encoder this instance encodes on by default, or null where it encodes in software. `transcodingSupport` reports it and `hevcPipeline` encodes
  // with it, so the report and the pipeline cannot disagree about which encoder a pipeline uses.
  get #hevcHardwareEncoder(): TranscodingSupport["hevcHardwareEncoder"] {

    if(!this.config.hardwareTranscoding) {

      return null;
    }

    switch(this.#codecSupport.hostSystem) {

      case "macOS.Apple":
      case "macOS.Intel":

        return this.#codecSupport.hasEncoder("hevc", "hevc_videotoolbox") ? "hevc_videotoolbox" : null;

      case "raspbian":

        return null;

      default:

        return this.#codecSupport.hasEncoder("hevc", "hevc_qsv") ? "hevc_qsv" : null;
    }
  }

  /**
   * Reports whether the given transcode context runs on the host's hardware encoder in this instance's resolved configuration. Live streaming uses the hardware
   * encoder whenever transcoding is resolved on; HKSV recording additionally excludes Raspberry Pi, whose h264_v4l2m2m encoder is unreliable for event recording - a
   * matter separate from the FFmpeg-7+ h264_v4l2m2m decoder regression noted in #configureRaspbianHwAccel, which affects decoding only. The answer reads the resolved
   * class config set in the constructor by #configureHwAccel, before any encoder method is callable.
   *
   * The encoder choice, the source ceiling, and any consumer narration or policy all read this one predicate, so they can never disagree about a given context, and
   * relaxing the raspbian exclusion here flips every one of them together with no consumer change.
   *
   * @param context - The transcode context whose hardware-encoder use is queried.
   * @returns `true` when `context` runs on the host's hardware encoder in the resolved configuration, `false` when it software-encodes.
   */
  public hardwareEncodes(context: EncoderContext): boolean {

    if(!this.config.hardwareTranscoding) {

      return false;
    }

    return (context === "stream") || (this.#codecSupport.hostSystem !== "raspbian");
  }

  /**
   * Returns the maximum source pixel count the host's hardware transcode pipeline can ingest for the given encoding context, or `Infinity` when unconstrained.
   *
   * Only Raspberry Pi's GPU imposes a real limit; every other host is unconstrained. A context is capped only when it actually runs on that hardware path - so today live
   * streaming on a Pi returns the RPi ceiling while recording on a Pi returns `Infinity` (it software-encodes). Consumers apply this value blindly; the "why" lives here.
   *
   * @param context - The encoding context whose ceiling is requested.
   * @returns Maximum supported source pixel count for `context`.
   */
  public maxSourcePixels(context: EncoderContext): number {

    return (this.hardwareEncodes(context) && (this.#codecSupport.hostSystem === "raspbian")) ? RPI4_HW_TRANSCODE_MAX_PIXELS : Infinity;
  }

  // Translates HomeKit's `H264Level` enum into the string or numeric form FFmpeg's `-level:v` accepts. `numeric=true` returns the v4l2m2m form (e.g. "31"); the default
  // returns the canonical string form (e.g. "3.1"). Indexed lookup against `H264_LEVEL_NAMES`, declared `as const satisfies Record<H264Level, ...>` so a new enum member
  // upstream is a compile-time failure here.
  #getH264Level(level: H264Level, numeric = false): string {

    return H264_LEVEL_NAMES[level][numeric ? "numeric" : "string"];
  }

  // Translates HomeKit's `H264Profile` enum into the string or numeric form FFmpeg's `-profile:v` accepts. `numeric=true` returns the v4l2m2m form (e.g. "100"); the
  // default returns the canonical string form (e.g. "high"). Indexed lookup against `H264_PROFILE_NAMES`, declared `as const satisfies Record<H264Profile, ...>` so a
  // new enum member upstream is a compile-time failure here.
  #getH264Profile(profile: H264Profile, numeric = false): string {

    return H264_PROFILE_NAMES[profile][numeric ? "numeric" : "string"];
  }
}
