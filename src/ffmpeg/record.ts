/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/record.ts: FFmpeg process control for fMP4 recording and livestreaming, composing Mp4SegmentAssembler for the shared pipeline.
 */

/**
 * fMP4 FFmpeg processes for HomeKit Secure Video (HKSV) events and livestreaming.
 *
 * This module defines an abstract base {@link FfmpegFMp4Process} and its concrete fMP4-mode specializations,
 * {@link FfmpegRecordingProcess} for HKSV event recording (stdin pipe input, transcoded output) and
 * {@link FfmpegLivestreamProcess} for fMP4 livestreaming (RTSP input, codec copy). The base exists **solely to centralize
 * composition wiring** - it owns an {@link Mp4SegmentAssembler} for each output pipe, delegates `getInitSegment` / `segments` to the first output's,
 * and propagates each assembler's teardown reasons up to the process. It contains no pipeline logic and no command-line assembly;
 * the byte-to-segment pipeline lives in the assembler so this base stays composition-only.
 *
 * The recording and the livestream:
 *
 * - Spawn FFmpeg on construction and expose the inherited `signal`, `ready`, `exited`, `stdin`, `stderr`, `stderrLog`,
 *   `abort()`, and `[Symbol.asyncDispose]`.
 * - Write one output, to standard output, whose public `stdout` the base narrows to `never`, because that output's assembler owns the stream and a concurrent
 *   external reader would race.
 * - Build their FFmpeg arg vector via the pure helper `buildFMp4CommandLine`, which takes fully-resolved options plus
 *   mode-specific hook values and returns the vector. Each calls `super()` only once its arg vector is finalized,
 *   so the constructor-before-super contract is respected.
 *
 * The command-line hook values that differ per mode:
 *
 * | Hook                     | Recording                                  | Livestream                              |
 * |--------------------------|--------------------------------------------|-----------------------------------------|
 * | `inputArgs`              | `-i pipe:0` + probesize + `-ss`            | `-i <url>` + `-rtsp_transport tcp`      |
 * | `separateAudioInputArgs` | `[]`                                       | Separate audio URL when configured      |
 * | `audioInputIndex`        | `0`                                        | `0` or `1` (if separate audio)          |
 * | `audioTarget`            | `recordingConfig.audioCodec` (transcoding) | `init.audio` when provided              |
 * | `videoDecoderArgs`       | `options.videoDecoder(pipeline)`           | `options.videoDecoder({ inputCodec })`  |
 * | `videoEncoderArgs`       | `options.recordEncoder(pipeline)`          | `-codec:v copy`                         |
 * | `fragmentArgs`           | `[]`                                       | `-frag_duration <segmentLength * 1000>` |
 * | `metadataLabel`          | `"HKSV Event"`                             | `"Livestream Buffer"`                   |
 *
 * The arguments that end an output - its fragment cadence, the muxer flags, its metadata and its sound, ahead of the pipe it is written to - come from one function,
 * `fMp4OutputTail`, which `buildFMp4CommandLine` calls once, for standard output, and a command line writing several outputs calls once for each, with that
 * output's pipe.
 *
 * The shared pipeline primitive ({@link Mp4SegmentAssembler}) also means this module avoids template-method coupling between
 * the base and the concrete subclasses: no abstract hook methods, no mode-specific state on the base. The base is pure lifecycle
 * composition; the subclasses are pure args builders, and the recording also hands its base the ending callbacks that state its known-error line and its quiet
 * timeout.
 *
 * @module
 */
import { AudioRecordingCodecType, AudioRecordingSamplerate } from "./hap-enums.ts";
import type { FfmpegEnding, FfmpegEndingVerdict } from "./process-ending.ts";
import type { FfmpegOptions, VideoEncoderOptions } from "./options.ts";
import { HKSV_IDR_INTERVAL, HKSV_TIMEOUT } from "./settings.ts";
import type { Readable, Writable } from "node:stream";
import { isHbpuAbortReason, onAbort } from "../util.ts";
import type { CameraRecordingConfiguration } from "homebridge";
import { FfmpegProcess } from "./process.ts";
import type { FfmpegProcessInit } from "./process.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";
import { Mp4SegmentAssembler } from "./mp4-assembler.ts";
import type { PartialWithId } from "../util.ts";
import { ffmpegEndingVerdict } from "./process-ending.ts";

// Translation tables for the hap-nodejs enum values that shape the FFmpeg audio encoder args. `as const satisfies` holds the map shape to exhaustively cover every
// enum member at compile time - a new enum value added upstream would require updating the maps or the build breaks.
const translateAudioRecordingCodecType = {

  [ AudioRecordingCodecType.AAC_ELD ]:   "38",
  [ AudioRecordingCodecType.AAC_LC ]:    "1"
} as const satisfies Record<AudioRecordingCodecType, string>;

const translateAudioSampleRate = {

  [ AudioRecordingSamplerate.KHZ_8 ]:    "8",
  [ AudioRecordingSamplerate.KHZ_16 ]:   "16",
  [ AudioRecordingSamplerate.KHZ_24 ]:   "24",
  [ AudioRecordingSamplerate.KHZ_32 ]:   "32",
  [ AudioRecordingSamplerate.KHZ_44_1 ]: "44.1",
  [ AudioRecordingSamplerate.KHZ_48 ]:   "48"
} as const satisfies Record<AudioRecordingSamplerate, string>;

// Known HKSV-related errors due to occasional inconsistencies produced by the input stream and FFmpeg's own occasional quirkiness. Compiled once at module scope rather
// than on every teardown event.
const FFMPEG_KNOWN_HKSV_ERROR = new RegExp([

  "(Cannot determine format of input stream 0:0 after EOF)",
  "(Could not write header \\(incorrect codec parameters \\?\\): Broken pipe)",
  "(Could not write header for output file #0)",
  "(Error closing file: Broken pipe)",
  "(Error splitting the input into NAL units\\.)",
  "(Invalid data found when processing input)",
  "(moov atom not found)"
].join("|"));

// URL prefixes whose presence in a separate-audio-input URL means we should explicitly request TCP transport, matching the behavior of the primary video input for RTSP
// sources. Module-scope constant - shape never changes, allocated once.
const RTSP_TRANSPORT_PATTERNS = [ "rtsp://", "rtsps://" ];

/**
 * Base options shared by both fMP4 recording and livestream sessions.
 *
 * @property audioStream         - Audio stream input to use, if the input contains multiple audio streams. Defaults to `0` (the first audio stream).
 * @property codec               - The codec for the input video stream. Valid values are `av1`, `h264`, and `hevc` (`h265` is accepted as an alias for `hevc`).
 *                                 Defaults to `h264`.
 * @property enableAudio         - Indicates whether to enable audio or not. Defaults to `true`.
 * @property videoStream         - Video stream input to use, if the input contains multiple video streams. Defaults to `0` (the first video stream).
 *
 * @category FFmpeg
 */
export interface FMp4BaseOptions {

  audioStream: number;
  codec: string;
  enableAudio: boolean;
  videoStream: number;
}

/**
 * Configuration for a separate audio input source in an fMP4 livestream session. This interface describes the audio source when video and audio come from different
 * endpoints, such as cameras like DoorBird that expose audio through a separate HTTP API.
 *
 * When the audio source is a raw stream (not a self-describing container), specify `format`, `sampleRate`, and optionally `channels` so FFmpeg knows how to interpret
 * the input. For self-describing sources like RTSP or container-based HTTP streams, only `url` is required.
 *
 * @property channels    - Optional. Number of audio channels. Defaults to `1`.
 * @property format      - Optional. Raw audio format for the input stream. When set, FFmpeg is told to expect this format rather than probing the stream. Valid values
 *                         are `alaw` (G.711 A-law), `mulaw` (G.711 mu-law), and `s16le` (16-bit signed little-endian PCM). Omit for self-describing sources.
 * @property sampleRate  - Optional. Audio sample rate in Hz (e.g., `8000`). Used when `format` is set. Defaults to `8000`.
 * @property url         - The URL of the audio input source.
 *
 * @see FMp4LivestreamOptions
 *
 * @category FFmpeg
 */
export interface FMp4AudioInputConfig {

  channels?: number;
  format?: "alaw" | "mulaw" | "s16le";
  sampleRate?: number;
  url: string;
}

/**
 * The resolved audio-encode target for fMP4 production. Its presence on an fMP4 command line is the single signal to transcode the audio stream to this target; its
 * absence means the already-encoded audio is copied through untouched. Any audio filters are carried inside the target because filtering requires transcoding - a filter
 * without a transcode is unrepresentable by construction, so the filters-require-transcoding rule holds declaratively rather than through a runtime override.
 *
 * @property channels    - Optional. Number of output audio channels. Defaults to `1` when omitted.
 * @property codec       - The AAC codec variant to encode to (low-complexity or enhanced low-delay).
 * @property filters     - Optional. Audio filters applied ahead of the encoder. Supplying filters is what makes the transcode carry them; an empty or omitted list
 *                         transcodes without filtering.
 * @property samplerate  - The output audio sample rate.
 *
 * @category FFmpeg
 */
export interface FMp4AudioTarget {

  channels?: number;
  codec: AudioRecordingCodecType;
  filters?: string[];
  samplerate: AudioRecordingSamplerate;
}

/**
 * Options for configuring an fMP4 HKSV recording session. Recording is the fMP4 mode that transcodes, so every option describing the transcode - the audio and video
 * filters, the hardware-acceleration flags, and the audio transcode decision - lives here rather than on the shared base a livestream also carries.
 *
 * @property audioFilters        - Audio filters for FFmpeg to process. These are passed as an array of filters, and they live inside the audio target, so supplying
 *                                 one forces a transcode. Defaults to none.
 * @property fps                 - The video frames per second for the session. Defaults to 30.
 * @property hardwareDecoding    - Enable hardware-accelerated video decoding if available. Defaults to what was specified in `ffmpegOptions` when FFmpeg is at least
 *                                 8.x; on an older FFmpeg the default is always `false` regardless of what `ffmpegOptions` specifies.
 * @property hardwareTranscoding - Enable hardware-accelerated video transcoding if available. Defaults to what was specified in `ffmpegOptions`.
 * @property probesize           - Number of bytes to analyze for stream information. Defaults to 5,000,000 bytes (mirrors FFmpeg's own default probesize).
 * @property timeshift           - Timeshift offset for event-based recording (in milliseconds). Defaults to 0.
 * @property transcodeAudio      - Transcode audio to AAC. This can be set to false if the audio stream is already in AAC. Defaults to `true`.
 * @property videoFilters        - Video filters for FFmpeg to process. These are passed as an array of filters and run, in caller order, after the encoder's own crop
 *                                 and scale filters, in system memory. Defaults to none.
 *
 * @category FFmpeg
 */
export interface FMp4RecordingOptions extends FMp4BaseOptions {

  audioFilters: string[];
  fps: number;
  hardwareDecoding: boolean;
  hardwareTranscoding: boolean;
  probesize: number;
  timeshift: number;
  transcodeAudio: boolean;
  videoFilters: string[];
}

/**
 * Options for configuring an fMP4 livestream session.
 *
 * @property audioInput  - Optional. A separate audio input source. When provided, audio is read from this source instead of the primary `url`. Can be a URL string
 *                         for self-describing sources (e.g., RTSP), or an `FMp4AudioInputConfig` object for raw audio streams that require format metadata.
 * @property url         - Source URL for livestream (RTSP) remuxing to fMP4.
 *
 * @see FMp4AudioInputConfig
 *
 * @category FFmpeg
 */
export interface FMp4LivestreamOptions extends FMp4BaseOptions {

  audioInput?: FMp4AudioInputConfig | string;
  url: string;
}

/**
 * Construction-time options for {@link FfmpegRecordingProcess}.
 *
 * @property recording          - Optional. fMP4 recording options. Every field defaults when omitted; the interface surface matches {@link FMp4RecordingOptions} but with
 *                                all fields optional.
 * @property recordingConfig    - The HomeKit recording configuration (resolution, codec profile, audio codec, sample rate, channels) produced by the HKSV delegate.
 * @property verbose            - Optional. When `true`, FFmpeg is invoked with verbose logging (`-loglevel level+verbose`) regardless of the global
 *                                `codecSupport.verbose` flag. Defaults to `false`.
 *
 * @remarks Supplying `args` (inherited from {@link FfmpegProcessInit}) is an advanced escape hatch that replaces the auto-built command line entirely. When `args` is
 * present, the mode-specific config fields (`recording`, `verbose`) do not participate in command-line assembly - they become no-ops. Typical callers omit `args` and
 * let the class build the command line from the recording configuration.
 *
 * @see FfmpegProcessInit
 * @see FMp4RecordingOptions
 *
 * @category FFmpeg
 */
export interface FfmpegRecordingInit extends FfmpegProcessInit {

  recording?: Partial<FMp4RecordingOptions>;
  recordingConfig: CameraRecordingConfiguration;
  verbose?: boolean;
}

/**
 * Construction-time options for {@link FfmpegLivestreamProcess}.
 *
 * @property audio              - Optional. The resolved audio-encode target. When provided, the audio stream is transcoded to it (with any filters it carries); when
 *                                omitted, the already-encoded audio is copied through untouched. This is the livestream path's sole audio-filter source.
 * @property livestream         - Livestream source configuration. `url` is required; other {@link FMp4BaseOptions} fields are optional and default when omitted.
 * @property segmentLength      - Optional. fMP4 fragment duration in milliseconds, applied to `-frag_duration` at construction time. Defaults to 1000 ms (1 second).
 * @property verbose            - Optional. When `true`, FFmpeg is invoked with verbose logging (`-loglevel level+verbose`) regardless of the global
 *                                `codecSupport.verbose` flag. Defaults to `false`.
 *
 * @remarks Supplying `args` (inherited from {@link FfmpegProcessInit}) is an advanced escape hatch that replaces the auto-built command line entirely. When `args` is
 * present, the mode-specific config fields (`audio`, `livestream`, `segmentLength`, `verbose`) do not participate in command-line assembly - they become no-ops. Typical
 * callers omit `args` and let the class build the command line from `livestream` + `audio`.
 *
 * @see FfmpegProcessInit
 * @see FMp4AudioTarget
 * @see FMp4LivestreamOptions
 *
 * @category FFmpeg
 */
export interface FfmpegLivestreamInit extends FfmpegProcessInit {

  audio?: FMp4AudioTarget;
  livestream: PartialWithId<FMp4LivestreamOptions, "url">;
  segmentLength?: number;
  verbose?: boolean;
}

// Resolved input for the shared command-line builder. Every field is final and fully defaulted before the builder is called, so the builder itself is a pure
// transformation from configuration to arg vector with no branching against "maybe this was provided" cases beyond what the caller already decided.
interface FMp4CommandLineInput {

  audioInputIndex: number;
  audioTarget?: FMp4AudioTarget;
  fMp4Options: Required<FMp4BaseOptions>;
  fragmentArgs: string[];
  inputArgs: string[];
  metadataLabel: string;
  options: FfmpegOptions;
  separateAudioInputArgs: string[];
  verbose: boolean;
  videoDecoderArgs: string[];
  videoEncoderArgs: string[];
}

// What ends one fMP4 output: the arguments for its sound, empty for an output without any, its fragment cadence, the label its metadata names the session by, the
// options that name the camera, and the descriptor of the pipe it is written to, 1 being standard output.
interface FMp4OutputTailInput {

  audioArgs: string[];
  fragmentArgs: string[];
  metadataLabel: string;
  options: FfmpegOptions;
  pipe: number;
}

// Apply defaults to a partial base options object, describing which streams to read and how to decode them. Both fMP4 modes resolve through here.
function resolveBaseOptions(partial: Partial<FMp4BaseOptions>): Required<FMp4BaseOptions> {

  return {

    audioStream: partial.audioStream ?? 0,
    codec: partial.codec ?? "h264",
    enableAudio: partial.enableAudio ?? true,
    videoStream: partial.videoStream ?? 0
  };
}

// Apply defaults to a partial recording options object: the input description the base resolver supplies, plus every field describing the transcode a recording
// performs. Hardware decoding defaults vary with FFmpeg version (only the 8.x line supports it stably); hardware transcoding follows the caller's resolved config.
// One resolver per mode, each answering a `Required<>` shape, so the compiler keeps proving a definite value for every field its assembler reads.
function resolveRecordingOptions(options: FfmpegOptions, partial: Partial<FMp4RecordingOptions>): Required<FMp4RecordingOptions> {

  return {

    ...resolveBaseOptions(partial),
    audioFilters: partial.audioFilters ?? [],
    fps: partial.fps ?? 30,
    hardwareDecoding: partial.hardwareDecoding ?? (options.config.codecSupport.ffmpegAtLeast(8) ? options.config.hardwareDecoding : false),
    hardwareTranscoding: partial.hardwareTranscoding ?? options.config.hardwareTranscoding,

    // The default mirrors FFmpeg's own default probesize and is sufficient to discover the fMP4 stream's parameters before decoding begins.
    probesize: partial.probesize ?? 5000000,
    timeshift: partial.timeshift ?? 0,
    transcodeAudio: partial.transcodeAudio ?? true,
    videoFilters: partial.videoFilters ?? []
  };
}

// Assemble the arguments that end one fMP4 output, from its fragment cadence through the pipe it is written to. Every fMP4 command line ends each output it writes
// here, once per output and with that output's pipe, so the muxer flags HomeKit reads and the metadata naming the session are stated once. The output's sound sits
// between the metadata and the output's format, the order the recording's and the livestream's command lines hold, and FFmpeg reads every option ahead of an
// output as that output's own wherever it stands, so the order changes nothing FFmpeg does.
function fMp4OutputTail({ audioArgs, fragmentArgs, metadataLabel, options, pipe }: FMp4OutputTailInput): string[] {

  // -movflags flags               In the generated fMP4 stream: set the default-base-is-moof flag in the header, write an initial empty MOOV box, start a new fragment
  //                               at each keyframe, skip creating a segment index (SIDX) box in fragments, and skip writing the final MOOV trailer since it is unneeded.
  // -flush_packets 1              Ensure we flush our write buffer after each muxed packet.
  // -reset_timestamps             Reset timestamps at the beginning of each segment.
  // -metadata                     Set the metadata to the name of the camera to distinguish between FFmpeg sessions.
  // -f mp4                        Tell ffmpeg that it should create an MP4-encoded output stream.
  // pipe:N                        Write the stream to the output's pipe: `pipe:1` is standard output, and `pipe:3` onward is each further output pipe in order.
  return [

    // The mode's fragment-cadence arguments, `-frag_duration` where it sets one.
    ...fragmentArgs,
    "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
    "-flush_packets", "1",
    "-reset_timestamps", "1",
    "-metadata", "comment=" + options.name() + " " + metadataLabel,
    ...audioArgs,
    "-f", "mp4",
    "pipe:" + pipe.toString()
  ];
}

// Assemble the audio arguments of a recording or a livestream: nothing when audio is off, and otherwise the selected audio stream, encoded to the resolved audio target
// or copied through untouched. The only mode-specific piece is which FFmpeg input index carries the audio stream.
function fMp4AudioArgs(input: Pick<FMp4CommandLineInput, "audioInputIndex" | "audioTarget" | "fMp4Options" | "options">): string[] {

  const { audioInputIndex, audioTarget, fMp4Options, options } = input;

  if(!fMp4Options.enableAudio) {

    return [];
  }

  // Configure the audio portion of the command line:
  //
  // -map N:a:X?                 Selects the audio stream from input N, if it exists. The input index is 0 when audio and video share the same input, or 1 when a
  //                             separate audio input has been configured.
  const args = [ "-map", audioInputIndex.toString() + ":a:" + fMp4Options.audioStream.toString() + "?" ];

  // A resolved audio target is the single signal to transcode: its presence means we encode to it, its absence means we copy the already-encoded audio through
  // untouched. The target carries its own filters, so filtering-without-transcoding is unrepresentable here by construction rather than enforced by a runtime override.
  if(audioTarget) {

    // Audio filters live inside the transcode request. When the target supplies them, we apply them ahead of the encoder.
    if(audioTarget.filters?.length) {

      args.push("-filter:a", audioTarget.filters.join(", "));
    }

    // Configure the audio portion of the command line:
    //
    // -codec:a                    Encode using the codecs available to us on given platforms.
    // -profile:a                  Specify the AAC profile, low-complexity or enhanced low-delay, per the resolved audio target's codec.
    // -ar samplerate              Sample rate to use for this audio, per the resolved audio target.
    // -ac number                  Set the number of audio channels.
    args.push(

      ...options.audioEncoder({ codec: audioTarget.codec }),
      "-profile:a", translateAudioRecordingCodecType[audioTarget.codec],
      "-ar", translateAudioSampleRate[audioTarget.samplerate] + "k",
      "-ac", (audioTarget.channels ?? 1).toString()
    );
  } else {

    // -codec:a copy               Copy the audio stream through untouched when no transcode target is supplied.
    args.push("-codec:a", "copy");
  }

  return args;
}

// Assemble the FFmpeg command line for a recording or a livestream. The builder consumes pre-resolved hook values supplied by the caller; each mode's constructor
// resolves its hooks inline against its own init and FfmpegOptions, then invokes this function once to produce the final arg vector, whose one output is written to
// standard output.
function buildFMp4CommandLine(input: FMp4CommandLineInput): string[] {

  const { fMp4Options, fragmentArgs, inputArgs, metadataLabel, options, separateAudioInputArgs, verbose, videoDecoderArgs, videoEncoderArgs } = input;

  // Configure our video parameters for our input:
  //
  // -hide_banner                  Suppress printing the startup banner in FFmpeg.
  // -nostats                      Suppress printing progress reports while encoding in FFmpeg.
  // -fflags flags                 Set the format flags to discard any corrupt packets rather than exit.
  // -err_detect ignore_err        Ignore decoding errors and continue rather than exit.
  // -max_delay 500000             Set an upper limit on how much time FFmpeg can take in demuxing packets, in microseconds. Half a second keeps demuxing latency
  //                               bounded in line with the low-delay, near-realtime goal both fMP4 modes share, without cutting it so close that ordinary jitter
  //                               in the source stream trips the limit.
  const args: string[] = [

    "-hide_banner",
    "-nostats",
    "-fflags", "+discardcorrupt",
    "-err_detect", "ignore_err",
    ...videoDecoderArgs,
    "-max_delay", "500000",

    // Mode-specific input arguments (RTSP input for livestream, stdin pipe for recording).
    ...inputArgs,

    // Mode-specific separate audio input arguments (livestream with a separate audio endpoint, empty for recording).
    ...separateAudioInputArgs,

    // Select the video track and apply mode-specific encoder arguments.
    "-map", "0:v:" + fMp4Options.videoStream.toString(),
    ...videoEncoderArgs,

    // End the one output, its sound among its arguments, on standard output.
    ...fMp4OutputTail({ audioArgs: fMp4AudioArgs(input), fragmentArgs, metadataLabel, options, pipe: 1 })
  ];

  // Additional logging, but only if we're debugging.
  if(verbose || options.config.codecSupport.verbose) {

    args.unshift("-loglevel", "level+verbose");
  }

  return args;
}

// Build the separate-audio-input arg segment for livestream sessions and report whether a separate input was actually configured. Returns both results together as a
// named pair because the input index in the subsequent audio mapping step depends on whether a separate input exists - the two results must stay consistent.
function buildLivestreamAudioInputArgs(livestream: PartialWithId<FMp4LivestreamOptions, "url">, enableAudio: boolean): { args: string[]; hasSeparateInput: boolean } {

  if(!enableAudio || !livestream.audioInput) {

    return { args: [], hasSeparateInput: false };
  }

  const args: string[] = [];

  // Normalize the audio input configuration. A plain string is treated as a URL shorthand.
  const audioInput: FMp4AudioInputConfig = (typeof livestream.audioInput === "string") ? { url: livestream.audioInput } : livestream.audioInput;

  // When a raw audio format is specified, we need to explicitly tell FFmpeg how to interpret the incoming stream since it cannot probe raw audio sources.
  //
  // -f format                       Specify the raw audio format (e.g., mulaw, alaw, s16le).
  // -ar sampleRate                  Specify the audio sample rate in Hz.
  // -ac channels                    Specify the number of audio channels.
  if(audioInput.format) {

    args.push(

      "-f", audioInput.format,
      "-ar", (audioInput.sampleRate ?? 8000).toString(),
      "-ac", (audioInput.channels ?? 1).toString()
    );
  }

  // For RTSP and RTSPS audio sources, we explicitly request TCP transport to match the behavior we use for the primary video input.
  if(RTSP_TRANSPORT_PATTERNS.some((protocol) => audioInput.url.toLowerCase().startsWith(protocol))) {

    args.push("-rtsp_transport", "tcp");
  }

  // -i url                          Audio input URL.
  args.push("-i", audioInput.url);

  return { args, hasSeparateInput: true };
}

// Compose the command line for a recording session. Extracted so the subclass constructor can compute its full arg vector ahead of the super() call.
function buildRecordingCommandLine(options: FfmpegOptions, init: FfmpegRecordingInit): string[] {

  const recording = resolveRecordingOptions(options, init.recording ?? {});
  const { recordingConfig } = init;

  // Recording transcodes audio to the HKSV-selected codec whenever transcoding is requested or an audio filter forces it; otherwise the already-encoded audio is copied
  // through untouched. The filters live inside the target, so the filters-require-transcoding rule is expressed by the target's presence rather than a runtime override.
  const audioTarget: FMp4AudioTarget | undefined = (recording.transcodeAudio || (recording.audioFilters.length > 0)) ? {

    channels: recordingConfig.audioCodec.audioChannels,
    codec: recordingConfig.audioCodec.type,
    filters: recording.audioFilters,
    // Upstream types this samplerate as an intersection of the enum with a union that contains it, which the enum-assignment rule misreads as a foreign value.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
    samplerate: recordingConfig.audioCodec.samplerate
  } : undefined;

  // Recording input: read fMP4 data from standard input with low-delay optimizations and an optional timeshift for HKSV event alignment.
  //
  // -flags low_delay              Tell FFmpeg to optimize for low delay / realtime decoding.
  // -probesize number             How many bytes should be analyzed for stream information.
  // -f mp4                        Tell FFmpeg that it should expect an MP4-encoded input stream.
  // -i pipe:0                     Use standard input to get video data.
  // -ss                           Fast-forward to where HKSV is expecting us to be for a recording event.
  const inputArgs: string[] = [

    "-flags", "low_delay",
    "-probesize", recording.probesize.toString(),
    "-f", "mp4",
    "-i", "pipe:0",
    "-ss", recording.timeshift.toString() + "ms"
  ];

  // Recordings transcode video using the platform-appropriate encoder for HKSV. The one description of the video pipeline - the recording's source codec and resolved
  // hardware state among it - goes to both the decoder and the encoder, so the two sides agree on whether the decoder runs on hardware and where its frames live.
  const pipeline: VideoEncoderOptions = {

    bitrate: recordingConfig.videoCodec.parameters.bitRate,
    fps: recordingConfig.videoCodec.resolution[2],
    hardwareDecoding: recording.hardwareDecoding,
    hardwareTranscoding: recording.hardwareTranscoding,
    height: recordingConfig.videoCodec.resolution[1],
    idrInterval: HKSV_IDR_INTERVAL,
    inputCodec: recording.codec,
    inputFps: recording.fps,
    level: recordingConfig.videoCodec.parameters.level,
    profile: recordingConfig.videoCodec.parameters.profile,
    videoFilters: recording.videoFilters,
    width: recordingConfig.videoCodec.resolution[0]
  };

  return buildFMp4CommandLine({

    audioInputIndex: 0,
    audioTarget,
    fMp4Options: recording,
    fragmentArgs: [],
    inputArgs,
    metadataLabel: "HKSV Event",
    options,
    separateAudioInputArgs: [],
    verbose: init.verbose ?? false,
    videoDecoderArgs: options.videoDecoder(pipeline),
    videoEncoderArgs: options.recordEncoder(pipeline)
  });
}

// Compose the command line for a livestream session. Extracted so the subclass constructor can compute its full arg vector ahead of the super() call.
function buildLivestreamCommandLine(options: FfmpegOptions, init: FfmpegLivestreamInit): string[] {

  const fMp4Options = resolveBaseOptions(init.livestream);
  const { audio, livestream } = init;

  // Livestream input: connect to an RTSP source with direct I/O and TCP transport.
  //
  // -avioflags direct           Tell FFmpeg to minimize buffering to reduce latency for more realtime processing.
  // -rtsp_transport tcp         Tell the RTSP stream handler that we're looking for a TCP connection.
  // -i url                      RTSPS URL to get our input stream from.
  const inputArgs: string[] = [

    "-avioflags", "direct",
    "-rtsp_transport", "tcp",
    "-i", livestream.url
  ];

  // If a separate audio input has been configured, build the FFmpeg input arguments for it. The returned `hasSeparateInput` flag drives the subsequent audio-mapping
  // step so the primary/secondary input index selection stays consistent with the configured inputs.
  const separateAudio = buildLivestreamAudioInputArgs(livestream, fMp4Options.enableAudio);

  // Livestreams remux the video stream directly without transcoding.
  const videoEncoderArgs = [ "-codec:v", "copy" ];

  // Livestreams emit fMP4 fragments at the configured cadence. `segmentLength` is expressed in milliseconds; FFmpeg wants microseconds. Default to one second when the
  // caller does not specify an override, since one-second fragments match HomeKit's expected fMP4 fragment cadence for livestreaming consumers.
  const segmentLengthMs = init.segmentLength ?? 1000;
  const fragmentArgs = [ "-frag_duration", (segmentLengthMs * 1000).toString() ];

  return buildFMp4CommandLine({

    audioInputIndex: separateAudio.hasSeparateInput ? 1 : 0,
    audioTarget: audio,
    fMp4Options,
    fragmentArgs,
    inputArgs,
    metadataLabel: "Livestream Buffer",
    options,
    separateAudioInputArgs: separateAudio.args,
    verbose: init.verbose ?? false,
    videoDecoderArgs: options.videoDecoder({ inputCodec: fMp4Options.codec }),
    videoEncoderArgs
  });
}

// Propagate assembler aborts up to the process when the assembler ends its life for a reason the process's own exit handler cannot recover. The assembler dispatches
// on a two-way branch: the named reason `"closed"` (source ended naturally) defers to the process's own exit path, while every other reason - `"timeout"`
// (inter-segment watchdog), `"failed"` (source stream error), or any reason supplied to an external `abort()` call - propagates so the FFmpeg child is actively torn
// down via the process's kill path. `"closed"` must NOT propagate because the child's own `"exit"` event follows shortly and the base class computes the correct
// reason from the actual exit code - propagating `"closed"` here would race with and pre-empt that, converting a nonzero-exit `"failed"` into a `"closed"` and losing
// the error signal. `onAbort` provides one-shot semantics AND covers the pre-aborted-signal edge case where a parent-aborted assembler would otherwise miss the bridge
// entirely.
function bridgeAssemblerToProcess(process: FfmpegProcess, assembler: Mp4SegmentAssembler): void {

  onAbort(assembler.signal, () => {

    if(process.aborted) {

      return;
    }

    const reason: unknown = assembler.signal.reason;

    // Natural source-end defers to the process's own exit path.
    if(isHbpuAbortReason(reason, "closed")) {

      return;
    }

    process.abort(reason);
  });
}

/**
 * Abstract base for FFmpeg processes that produce fragmented MP4 segments on their output pipes, standard output first. Owns the composition wiring between each
 * output pipe and an {@link Mp4SegmentAssembler} of its own, plus the bridge that propagates an assembler's teardown to the process when it aborts for reasons the
 * process's own exit handler cannot discover on its own (watchdog timeout, source stream error), so a timeout or a failure on any output ends the process and a
 * clean end of one output waits for the process's own exit.
 *
 * This base deliberately contains **no pipeline logic** and **no command-line assembly**. The byte-to-segment pipeline lives in {@link Mp4SegmentAssembler}, and each
 * concrete subclass builds its own FFmpeg arg vector. The base exists solely to consolidate the composition shape - the assembler per output, the delegating public
 * methods over the first output's assembler, and the bridge registration - that would otherwise duplicate across every fMP4 subclass. The constructor takes only
 * `segmentTimeout` and the output count as mode-specific knobs and holds no mode-specific state, so the base avoids template-method coupling with its subclasses. A
 * process of one output, the default, asks its base for no further pipe and reads its one output through the public members here.
 *
 * Subclasses must call `super(options, init, segmentTimeout?, outputCount?)` from their constructor, having already folded their subclass-specific init into a
 * base-compatible {@link FfmpegProcessInit} (typically by spreading their own init and setting `args` to their built command line).
 *
 * @see Mp4SegmentAssembler
 * @see FfmpegProcess
 *
 * @category FFmpeg
 */
export abstract class FfmpegFMp4Process extends FfmpegProcess {

  /**
   * stdout is consumed internally by the first output's assembler. The public type is narrowed to `never` so TypeScript callers cannot accidentally attach a
   * concurrent reader.
   */
  public declare readonly stdout: never;

  // An assembler per output pipe, in the order of the pipes, so the first is standard output's, which the public members read.
  readonly #assemblers: readonly [Mp4SegmentAssembler, ...Mp4SegmentAssembler[]];

  /**
   * Construct and spawn a new fMP4 segment-producing process.
   *
   * @param options         - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init            - Base-class init (FfmpegProcessInit) plus the finalized `args` built by the subclass.
   * @param segmentTimeout  - Optional inter-segment watchdog in milliseconds, given to every output's assembler. When set, an assembler aborts with
   *                          `HbpuAbortError("timeout")` if no media segment arrives on its output within the window, and the bridge propagates the timeout up to
   *                          the process. Omit for subclasses that tolerate quiet periods (e.g., livestreams).
   * @param outputCount     - Optional. The number of fMP4 outputs the command line writes: the first to standard output and each one after it to the further
   *                          pipe the process opens for it, `pipe:3` onward. Defaults to one.
   */
  protected constructor(options: FfmpegOptions, init: FfmpegProcessInit, segmentTimeout?: number, outputCount = 1) {

    super(options, init, outputCount - 1);

    const assemble = (pipe: Readable): Mp4SegmentAssembler => {

      const assembler = new Mp4SegmentAssembler(pipe, { clock: this.options.clock, segmentTimeout, signal: this.signal });

      bridgeAssemblerToProcess(this, assembler);

      return assembler;
    };

    const [ standardOutput, ...furtherPipes ] = this._outputPipes;

    this.#assemblers = [ assemble(standardOutput), ...furtherPipes.map(assemble) ];
  }

  /**
   * Resolve with the first output's fMP4 initialization segment (typically `ftyp` + `moov`) once it appears on stdout. Rejects with `this.signal.reason` if the
   * process aborts before the initialization segment completes.
   *
   * @returns A promise resolving to the initialization segment bytes.
   */
  public async getInitSegment(): Promise<Buffer> {

    return this.#assemblers[0].initSegment;
  }

  /**
   * Async generator yielding each completed media segment (concatenated `moof` + `mdat` pair) as a single Buffer. Terminates cleanly when the process or the caller's
   * signal aborts, or when the underlying stdout ends.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding media segment buffers in stream order.
   */
  public segments(init: { signal?: AbortSignal } = {}): AsyncGenerator<Buffer> {

    return this.#assemblers[0].segments(init);
  }

  /**
   * The number of assembled media segments buffered in the first output's assembler but not yet pulled through {@link FfmpegFMp4Process.segments} - the consumer's
   * catch-up reserve when the FFmpeg source stalls. Delegates to {@link Mp4SegmentAssembler.bufferedSegments}.
   *
   * @returns The buffered-segment depth.
   */
  public get bufferedSegments(): number {

    return this.#assemblers[0].bufferedSegments;
  }

  /**
   * Async generator yielding the whole segment stream as a kind-tagged sequence: one {@link Mp4Segment} of kind `"init"` carrying the initialization bytes, then one of
   * kind `"media"` per completed media fragment. Delegates to {@link Mp4SegmentAssembler.stream}; it is a third view over the same pipeline as
   * {@link FfmpegFMp4Process.getInitSegment} / {@link FfmpegFMp4Process.segments} and shares their single-consumer contract - use one view or the other, never both.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding one `"init"` segment followed by `"media"` segments in stream order.
   */
  public stream(init: { signal?: AbortSignal } = {}): AsyncGenerator<Mp4Segment> {

    return this.#assemblers[0].stream(init);
  }

  /**
   * The assembler of one output, by its position among the output pipes: `0` for standard output, then each further output in the order the command line writes
   * them. A subclass of several outputs reads each one through here, and the public members above read the first.
   *
   * @param output - The output's position, from `0` to one less than the output count the constructor was given.
   *
   * @returns The output's assembler.
   *
   * @throws `RangeError` when the process has no output at that position.
   */
  protected assemblerOf(output: number): Mp4SegmentAssembler {

    const assembler = this.#assemblers[output];

    if(!assembler) {

      throw new RangeError("FfmpegFMp4Process.assemblerOf: the process has no output at position " + output.toString() + ".");
    }

    return assembler;
  }
}

/**
 * The minimal surface a recording consumer reads off a recording process. This is the product half of the recording dependency-inversion boundary: an HKSV recording
 * delegate depends on this narrow interface rather than the concrete {@link FfmpegRecordingProcess}, so a test (or any alternative segment source) can substitute a
 * fake without dragging FFmpeg into the consumer's dependency graph. The interface is type-only, so importing it costs a consumer nothing at runtime.
 *
 * Every member here is defined on {@link FfmpegFMp4Process} (`getInitSegment`, `segments`, `stream`, `bufferedSegments`) or inherited from {@link FfmpegProcess}
 * (`abort`, `isTimedOut`, `signal`, `stderrLog`, `stdin`), so the real {@link FfmpegRecordingProcess} satisfies it by inheritance and carries only an `implements`
 * annotation - zero runtime behavior change. This is deliberately the consumer's minimal surface, not the class's full surface: `ready`, `exited`, `stdout`,
 * `aborted`, `hasError`, and `[Symbol.asyncDispose]` are NOT here because the recording consumer does not read them.
 *
 * @see FfmpegRecordingProcess
 * @see RecordingProcessFactory
 *
 * @category FFmpeg
 */
export interface RecordingProcess {

  /**
   * Abort the recording process and tear it down. Defaults to `HbpuAbortError("shutdown")` when no reason is supplied; explicit reasons pass through unchanged.
   *
   * @param reason - Optional abort reason. Typically an {@link util!HbpuAbortError | HbpuAbortError}.
   */
  abort(reason?: unknown): void;

  /**
   * The number of assembled media segments buffered but not yet pulled through {@link RecordingProcess.segments} - the consumer's catch-up reserve when the source
   * stalls.
   */
  readonly bufferedSegments: number;

  /**
   * Resolve with the fMP4 initialization segment (typically `ftyp` + `moov`). Rejects with `signal.reason` if the process aborts before the initialization segment
   * completes.
   *
   * @returns A promise resolving to the initialization segment bytes.
   */
  getInitSegment(): Promise<Buffer>;

  /**
   * `true` when the abort reason indicates a timeout (the inter-segment watchdog fired or the platform `TimeoutError` was raised).
   */
  readonly isTimedOut: boolean;

  /**
   * Async generator yielding each completed media segment (a concatenated `moof` + `mdat` pair) as a single Buffer, in stream order. Terminates cleanly when the process
   * or the caller's signal aborts, or when the underlying source ends.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding media segment buffers in stream order.
   */
  segments(init?: { signal?: AbortSignal }): AsyncGenerator<Buffer>;

  /**
   * The composed abort signal representing the recording process's lifetime. Aborts exactly once; the reason on `signal.reason` names the cause.
   */
  readonly signal: AbortSignal;

  /**
   * The accumulated stderr lines the process produced, preserved across teardown for post-mortem inspection. A readonly view: callers read, they do not mutate.
   */
  readonly stderrLog: readonly string[];

  /**
   * Writable standard input stream the recording bytes are fed into.
   */
  readonly stdin: Writable;

  /**
   * Async generator yielding the whole segment stream as a kind-tagged sequence: one {@link Mp4Segment} of kind `"init"` carrying the initialization bytes, then one of
   * kind `"media"` per completed media fragment. A third view over the same pipeline as {@link RecordingProcess.getInitSegment} / {@link RecordingProcess.segments} that
   * shares their single-consumer contract - a consumer uses this view or that pair, never both.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding one `"init"` segment followed by `"media"` segments in stream order.
   */
  stream(init?: { signal?: AbortSignal }): AsyncGenerator<Mp4Segment>;
}

/**
 * The creational half of the recording dependency-inversion boundary: build a {@link RecordingProcess} from the shared options and the recording init. A consumer
 * holds this factory typed as the abstraction and constructs through it, so a test can substitute a factory that returns a fake recording process. The production
 * factory is {@link recordingProcessFactory}, whose `create` is exactly the {@link FfmpegRecordingProcess} constructor call - so routing construction through this
 * boundary is behavior-neutral, mirroring HBUP's `streamingDelegateFactory` precedent.
 *
 * @see recordingProcessFactory
 * @see RecordingProcess
 *
 * @category FFmpeg
 */
export interface RecordingProcessFactory {

  /**
   * Construct a recording process for the supplied options and recording init.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Recording init options. See {@link FfmpegRecordingInit}.
   *
   * @returns A new {@link RecordingProcess}.
   */
  create(options: FfmpegOptions, init: FfmpegRecordingInit): RecordingProcess;
}

/**
 * FFmpeg process specialization for HomeKit Secure Video (HKSV) event recording. Builds its command line from the provided HKSV recording configuration and delegates
 * segment production to {@link FfmpegFMp4Process}. It answers its own failed and timed-out endings through the ending callbacks it hands its base: a failure whose
 * stderr log matches one of the tolerated HKSV error patterns logs one friendly user-facing line in place of the canonical ERROR dump, and the inter-segment
 * watchdog's reap logs at debug - a recording ends exactly this way when its segment source quiets, so the base's WARN would be alarming. A plugin's own `onFailed`
 * and `onTimeout` are asked first, and a plugin's `"default"` passes to the recording's answer and from there to the base's report, while a plugin callback that
 * throws skips the recording's answer, so its throw is logged and the base's report runs.
 *
 * @example
 *
 * ```ts
 * await using proc = new FfmpegRecordingProcess(ffmpegOptions, {
 *
 *   recording: { fps: 30, probesize: 5000000, timeshift: 0 },
 *   recordingConfig,
 *   signal: delegate.abortController.signal
 * });
 *
 * const init = await proc.getInitSegment();
 *
 * for await(const segment of proc.segments()) {
 *
 *   // Forward each media segment to HomeKit.
 * }
 * ```
 *
 * @see FfmpegFMp4Process
 * @see FfmpegProcess
 *
 * @category FFmpeg
 */
export class FfmpegRecordingProcess extends FfmpegFMp4Process implements RecordingProcess {

  /**
   * Construct and spawn a new HKSV recording process.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Init options. See {@link FfmpegRecordingInit}.
   */
  public constructor(options: FfmpegOptions, init: FfmpegRecordingInit) {

    // The recording's own answers, built from `options` alone: the base may ask them inside `super()`, when a parent signal has already aborted, and this instance
    // does not exist yet then. Each holds no state, reading only the ending and the options it was built over.
    const own: Pick<FfmpegProcessInit, "onFailed" | "onTimeout"> = {

      // Known-HKSV-error friendly message. A failure whose stderr carries any of the tolerated HKSV error patterns logs a single user-facing line in place of the
      // canonical ERROR dump, and any other failure answers `"default"`, so the base's dump runs.
      onFailed: (ending: FfmpegEnding): FfmpegEndingVerdict => {

        if(!ending.stderrLog.some((line) => FFMPEG_KNOWN_HKSV_ERROR.test(line))) {

          return "default";
        }

        options.log.error("%s: FFmpeg ended unexpectedly due to issues processing the media stream. This error can be safely ignored - it will occur occasionally.",
          options.name());

        return "handled";
      },

      // FfmpegRecordingProcess is the only fMP4 process that arms an inter-segment watchdog - it alone passes HKSV_TIMEOUT to super, while the sibling
      // FfmpegLivestreamProcess passes no segmentTimeout, so that watchdog never fires there. The watchdog firing is benign by default - it is simply how an HKSV
      // recording ends when its segment source quiets. The watchdog is output-only (it re-arms on completed output segments and never sees stdin), so the library cannot
      // tell a starved source (a benign wire stall) from a fed-but-stuck FFmpeg (a real local hang); it reports the reap quietly at debug and leaves the severity
      // verdict to the consumer, which alone holds the input-feed and reachability context. The base warns by default because a stall on a general (streaming) process
      // genuinely is a problem.
      onTimeout: (): FfmpegEndingVerdict => {

        options.log.debug("%s: the recording's inter-segment watchdog window elapsed with no new segment.", options.name());

        return "handled";
      }
    };

    // The callbacks the plugin's init held at construction, copied as the base holds its own, so a plugin that changes its init afterward leaves the recording's
    // answers unchanged.
    const plugin: Pick<FfmpegProcessInit, "onFailed" | "onTimeout"> = { onFailed: init.onFailed, onTimeout: init.onTimeout };

    // The plugin's callbacks are asked first and the recording's own after them, so a plugin that answers `"default"` reaches the recording's answer and, past a
    // `"default"` there, the base's report.
    const answer = (ending: FfmpegEnding): FfmpegEndingVerdict => ffmpegEndingVerdict(ending, plugin, own);

    super(options, { ...init, args: init.args ?? buildRecordingCommandLine(options, init), onFailed: answer, onTimeout: answer }, HKSV_TIMEOUT);
  }
}

/**
 * The production {@link RecordingProcessFactory}: builds the concrete FFmpeg-backed recording process. A consumer holds this typed as the abstraction; a test substitutes
 * a fake factory. `create` is exactly the {@link FfmpegRecordingProcess} constructor call, so wiring construction through this boundary is behavior-neutral.
 *
 * @see RecordingProcessFactory
 *
 * @category FFmpeg
 */
export const recordingProcessFactory: RecordingProcessFactory = {

  create: (options: FfmpegOptions, init: FfmpegRecordingInit): RecordingProcess => new FfmpegRecordingProcess(options, init)
};

/**
 * The minimal surface a livestream consumer reads off a livestream process. This is the product half of the livestream dependency-inversion boundary: a class that owns
 * a livestream depends on this narrow interface rather than the concrete {@link FfmpegLivestreamProcess}, so a test (or any alternative segment source) can substitute
 * a fake without dragging FFmpeg into the consumer's dependency graph. The interface is type-only, so importing it costs a consumer nothing at runtime.
 *
 * Every member here is defined on {@link FfmpegFMp4Process} (`getInitSegment`, `segments`, `stream`) or inherited from {@link FfmpegProcess}
 * (`[Symbol.asyncDispose]`), so the real {@link FfmpegLivestreamProcess} satisfies it by inheritance and carries only an `implements` annotation. This is the
 * consumer's minimal surface, not the class's full surface. The recording-only reads (`stdin`, `bufferedSegments`, `isTimedOut`, `stderrLog`) are not here because a
 * livestream consumer does not read them, and neither are the direct `abort` and `signal`, because a livestream owner ends the process through the signal it passed in
 * its init or through `[Symbol.asyncDispose]`.
 *
 * @see FfmpegLivestreamProcess
 * @see LivestreamProcessFactory
 *
 * @category FFmpeg
 */
export interface LivestreamProcess extends AsyncDisposable {

  /**
   * Resolve with the fMP4 initialization segment (typically `ftyp` + `moov`). Rejects with the reason the process ended for if it ends before the initialization
   * segment completes. Each call returns a promise of its own, so a caller that drops one meets an unhandled rejection when the process ends first.
   *
   * @returns A promise resolving to the initialization segment bytes.
   */
  getInitSegment(): Promise<Buffer>;

  /**
   * Async generator yielding each completed media segment (a concatenated `moof` + `mdat` pair) as a single Buffer, in stream order. Terminates cleanly when the process
   * or the caller's signal aborts, or when the underlying source ends.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding media segment buffers in stream order.
   */
  segments(init?: { signal?: AbortSignal }): AsyncGenerator<Buffer>;

  /**
   * Async generator yielding the whole segment stream as a kind-tagged sequence: one {@link Mp4Segment} of kind `"init"` carrying the initialization bytes, then one of
   * kind `"media"` per completed media fragment. A third view over the same pipeline as {@link LivestreamProcess.getInitSegment} / {@link LivestreamProcess.segments}
   * that shares their single-consumer contract - a consumer uses this view or that pair, never both.
   *
   * @param init - Optional init options. `signal` composes with the process's own signal; aborting it terminates only this generator call, not the process.
   *
   * @returns An async generator yielding one `"init"` segment followed by `"media"` segments in stream order.
   */
  stream(init?: { signal?: AbortSignal }): AsyncGenerator<Mp4Segment>;
}

/**
 * The creational half of the livestream dependency-inversion boundary: build a {@link LivestreamProcess} from the shared options and the livestream init. A consumer
 * holds this factory typed as the abstraction and constructs through it, so a test can substitute a factory that returns a fake livestream process. The production
 * factory is {@link livestreamProcessFactory}, whose `create` is exactly the {@link FfmpegLivestreamProcess} constructor call - so routing construction through this
 * boundary is behavior-neutral, and a consumer wires it as it wires {@link RecordingProcessFactory}.
 *
 * @see livestreamProcessFactory
 * @see LivestreamProcess
 *
 * @category FFmpeg
 */
export interface LivestreamProcessFactory {

  /**
   * Construct a livestream process for the supplied options and livestream init.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Livestream init options. See {@link FfmpegLivestreamInit}.
   *
   * @returns A new {@link LivestreamProcess}.
   */
  create(options: FfmpegOptions, init: FfmpegLivestreamInit): LivestreamProcess;
}

/**
 * FFmpeg process specialization for fMP4 livestreaming from an RTSP source. Builds its command line from the provided livestream source and delegates segment production
 * to {@link FfmpegFMp4Process}.
 *
 * Used by HBUP as an alternative HKSV segment source when pulling directly from an RTSP URL (bypasses the Protect livestream API for debug and diagnostic scenarios).
 * The class satisfies {@link LivestreamProcess}, and a consumer that substitutes it under test constructs it through a {@link LivestreamProcessFactory}. Unlike
 * recording, livestream does not enforce an inter-segment watchdog timeout: a live camera feed legitimately quiets down during low-motion periods and does not carry
 * HKSV's 5-second hard timing contract. Callers that need a liveness cap can compose their own timeout via the process's `signal`.
 *
 * @example
 *
 * ```ts
 * await using proc = new FfmpegLivestreamProcess(ffmpegOptions, {
 *
 *   audio: { codec: AudioRecordingCodecType.AAC_LC, samplerate: AudioRecordingSamplerate.KHZ_16 },
 *   livestream: { url: "rtsp://camera/stream" },
 *   segmentLength: 1000,
 *   signal: session.controller.signal
 * });
 *
 * const init = await proc.getInitSegment();
 *
 * for await(const segment of proc.segments()) {
 *
 *   // Forward each media segment to the downstream consumer.
 * }
 * ```
 *
 * @see FfmpegFMp4Process
 * @see FfmpegProcess
 *
 * @category FFmpeg
 */
export class FfmpegLivestreamProcess extends FfmpegFMp4Process implements LivestreamProcess {

  /**
   * Construct and spawn a new fMP4 livestream process.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Init options. See {@link FfmpegLivestreamInit}.
   */
  public constructor(options: FfmpegOptions, init: FfmpegLivestreamInit) {

    super(options, { ...init, args: init.args ?? buildLivestreamCommandLine(options, init) });
  }
}

/**
 * The production {@link LivestreamProcessFactory}: builds the concrete FFmpeg-backed livestream process. A consumer holds this typed as the abstraction; a test
 * substitutes a fake factory. `create` is exactly the {@link FfmpegLivestreamProcess} constructor call, so wiring construction through this boundary is
 * behavior-neutral.
 *
 * @see LivestreamProcessFactory
 *
 * @category FFmpeg
 */
export const livestreamProcessFactory: LivestreamProcessFactory = {

  create: (options: FfmpegOptions, init: FfmpegLivestreamInit): LivestreamProcess => new FfmpegLivestreamProcess(options, init)
};
