/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode.ts: FFmpeg process control for transcoding a plugin's fMP4 stream into HEVC and Opus fMP4 outputs, with the capture times its input carries.
 */

/**
 * One FFmpeg process that decodes a plugin's fMP4 stream once and writes each output it asks for as HEVC and Opus fMP4, for HomeKit's newer camera form.
 *
 * A plugin asks {@link ffmpeg/fmp4-transcode-plan!planTranscode | planTranscode} whether its camera's stream needs converting and, when it does, builds an
 * {@link FfmpegTranscodeProcess} over the stream's own initialization segment. It writes the stream's media segments to the process's `stdin` and reads each output from
 * `outputs`, a stream of segments it writes to HomeKit itself. HBPU calls nothing on HomeKit's side and sets no cap: how many outputs, at what size and bitrate, and on
 * what hardware are the plugin's to choose.
 *
 * Each output carries the capture times its input stated. FFmpeg drops the input's capture-time boxes, so the process reads them on the way in, sets one anchor per
 * output, and writes a box in front of each segment it can date, as the plugin's input stated them. The module exports the contract a consumer depends on, the
 * production factory, and the process itself.
 *
 * @module
 */
import type { FfmpegOptions, HevcPipeline } from "./options.ts";
import type { TranscodePlan, TranscodeTarget } from "./fmp4-transcode-plan.ts";
import { fMp4InputPrefix, fMp4OutputTail } from "./fmp4-command-line.ts";
import { formatErrorMessage, onAbort } from "../util.ts";
import { FfmpegFMp4Process } from "./record.ts";
import type { FfmpegProcessInit } from "./process.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";
import type { Nullable } from "../util.ts";
import type { TranscodeAnchorRule } from "./fmp4-capture-carry.ts";
import { TranscodeCaptureCarry } from "./fmp4-capture-carry.ts";
import { TranscodeOutputChannel } from "./fmp4-transcode-channel.ts";
import type { TranscodeSetup } from "./fmp4-transcode-setup.ts";
import { Writable } from "node:stream";
import { requireTranscodePlan } from "./fmp4-transcode-setup.ts";

/* The input's probe size, in bytes. FFmpeg reads the initialization segment whole whatever this is, and everything the command line needs to know of the stream is
 * in it. The probe counts the media read after it, whole packets at a time, and FFmpeg holds its first output back until that much has arrived at the camera's own
 * pace. It must cover the packets of sound that can come ahead of the stream's first keyframe and stay under a keyframe's own size, so the probe ends on the opening
 * keyframe and never waits on the camera for more. FFmpeg's log then notes that it had too few frames to estimate a rate, which is expected: a Quick Sync encoder's
 * rate is the one thing that follows FFmpeg's reading of the input, since that encoder takes no rate of its own.
 */
const TRANSCODE_PROBE_SIZE = 1024;

// The metadata label every output of a transcoding process names its session by.
const METADATA_LABEL = "Transcode";

// The name a refusal or a misuse of this class names it by.
const OWNER = "FfmpegTranscodeProcess";

/**
 * Construction-time options for {@link FfmpegTranscodeProcess}.
 *
 * @property fragmentDuration    - Optional. The duration of each output fragment, in milliseconds, which is also how long a segment waits to be complete before it is
 *                                 handed on. Defaults to `100`.
 * @property hardwareDecoding    - Optional. If `false`, the source is decoded in software. Otherwise it resolves as
 *                                 {@link ffmpeg/options!HevcPipelineOptions.hardwareDecoding | HevcPipelineOptions.hardwareDecoding} does.
 * @property hardwareTranscoding - Optional. If `false`, every encoded output is encoded in software with libx265. Otherwise it resolves as
 *                                 {@link ffmpeg/options!HevcPipelineOptions.hardwareTranscoding | HevcPipelineOptions.hardwareTranscoding} does.
 * @property initSegment         - The source's own initialization segment, which the process writes to FFmpeg first and plans from.
 * @property inputFps            - The source's frame rate, in frames per second.
 * @property segmentTimeout      - Optional. A watchdog window, in milliseconds, armed on every output: an output that makes no media segment within it ends the process
 *                                 with `HbpuAbortError("timeout")`, so a caller sizes it to its slowest output. No watchdog is armed when it is omitted.
 * @property targets             - The outputs to write, one or more, in order: the first to standard output and each one after it to a further pipe.
 * @property verbose             - Optional. When `true`, FFmpeg is invoked with verbose logging (`-loglevel level+verbose`) regardless of the global
 *                                 `codecSupport.verbose` flag. Defaults to `false`.
 *
 * @remarks Supplying `args` (inherited from {@link FfmpegProcessInit}) replaces the auto-built command line entirely, as it does for the other fMP4 processes. The plan
 * is still read from `initSegment` and `targets`, and the process still opens one output for each target.
 *
 * @see FfmpegProcessInit
 * @see TranscodeTarget
 *
 * @category FFmpeg
 */
export interface FfmpegTranscodeInit extends FfmpegProcessInit {

  fragmentDuration?: number;
  hardwareDecoding?: boolean;
  hardwareTranscoding?: boolean;
  initSegment: Buffer;
  inputFps: number;
  segmentTimeout?: number;
  targets: readonly TranscodeTarget[];
  verbose?: boolean;
}

/**
 * One output of a transcoding process.
 *
 * @category FFmpeg
 */
export interface TranscodeOutput {

  /**
   * Attach a reader to the output, at this call, and answer its stream: the output's initialization segment, then its media segments as they are made, each a kind-tagged
   * {@link Mp4Segment}, a dated media segment carrying its capture-time box in front of its fragment.
   *
   * One reader at a time holds an output. While none does, the output keeps its initialization segment and drops its media, so an output nobody reads costs no memory
   * and FFmpeg is never stalled. A reader that attaches later is handed the initialization segment and then media from the next segment on, which need not open on a
   * keyframe, so a plugin that needs one skips to it. A reader slower than FFmpeg queues without bound and never holds back another output. The stream ends when its
   * signal aborts or the process ends, handing over what it had queued first, or when it is returned, thrown into or disposed, whether or not it has been read,
   * dropping what it had queued. However it ends, the reader lets go of the output and the output takes a new reader, and a reader that attaches after the end is
   * handed the kept initialization segment and then ends. A return or a throw that arrives while a read is pending waits for that read, as any async generator's
   * does, so the signal is how a reader waiting on a segment is ended at once.
   *
   * @param init        - Optional init options.
   * @param init.signal - Ends this reader's stream, and nothing else, when it aborts.
   *
   * @returns The reader's stream.
   *
   * @throws `TypeError` when another reader holds the output.
   */
  stream(init?: { signal?: AbortSignal }): AsyncGenerator<Mp4Segment>;
}

/**
 * The minimal surface a consumer reads off a transcoding process: the product half of the transcoding dependency-inversion boundary, so a test can substitute a
 * double without bringing FFmpeg into the consumer's dependency graph. The interface is type-only, so importing it costs a consumer nothing at runtime.
 *
 * **Input.** The consumer writes the source's media segments to `stdin`, under its own backpressure writer, after the process has written the source's
 * initialization segment itself. Each chunk reaches FFmpeg unchanged and in order, and a chunk written is not changed afterwards, as is true of any stream FFmpeg
 * reads. The input begins at a keyframe before which no frame presents, and stays one timeline: a reconnect of the source is a new process.
 *
 * **Capture times.** Each output carries the capture times its input stated, in the input's own capture-time boxes, as a box in front of each media segment it can
 * date. A copied output, and an encoded output at the input's rate, are dated within a tick of each timescale. An output at a lower rate goes through FFmpeg's `fps`
 * filter, and its capture times are within half an output frame plus half an input frame of when each shown frame was taken, on an input whose frames come evenly
 * spaced. An uneven start widens that by its unevenness, and a frame the filter repeats, because the next came late, is dated by its slot: no anchor makes such an
 * output exact. No box is written in front of a segment without video, of the segment that opens with an output's first video sample, of a segment before its
 * output can be anchored, or of any segment of a source that states no capture time. When the input's capture times stop, later segments are dated from the newest
 * one held. An input the process cannot date safely, one with a frame that presents before its first in decode order or whose samples it cannot place, dates no
 * output at all, and the process says why in one warning once the input has stated a capture time. An input whose boxes the process cannot read still reaches FFmpeg
 * unchanged, every chunk of it, and from then on the process reads none of it and dates no output, saying so at once in one warning that carries the error. An
 * output the process cannot read is handed on as FFmpeg made it, and no output is dated from then on, with the same one warning.
 *
 * **Delay.** An output runs behind its input by the sum of how finely the plugin fragments what it writes, since FFmpeg cannot read a frame until the fragment
 * holding it is whole; the input's probe, which the process holds to the stream's opening packets; the encoder's own delay, small for a hardware encoder and
 * larger for libx265, whose lookahead and frame threads trade delay for quality; and the output's fragment duration, since a segment is handed on once it is complete.
 * A plugin that wants the least delay writes its input in the smallest fragments it has.
 *
 * @see FfmpegTranscodeProcess
 * @see TranscodeProcessFactory
 *
 * @category FFmpeg
 */
export interface TranscodeProcess extends AsyncDisposable {

  /**
   * The process's outputs, one per target, in the order of the targets.
   */
  readonly outputs: readonly TranscodeOutput[];

  /**
   * The plan the process carries out, as {@link ffmpeg/fmp4-transcode-plan!planTranscode | planTranscode} answered it for the process's source and targets.
   */
  readonly plan: TranscodePlan;

  /**
   * The abort signal representing the process's lifetime. Aborts exactly once; the reason on `signal.reason` names the cause.
   */
  readonly signal: AbortSignal;

  /**
   * The writable the source's media segments are written to. Its end ends FFmpeg's input, so FFmpeg writes what it holds and exits on its own.
   */
  readonly stdin: Writable;
}

/**
 * The creational half of the transcoding dependency-inversion boundary: build a {@link TranscodeProcess} from the shared options and the transcoding init. The
 * production factory is {@link transcodeProcessFactory}, whose `create` is exactly the {@link FfmpegTranscodeProcess} constructor call.
 *
 * @see transcodeProcessFactory
 * @see TranscodeProcess
 *
 * @category FFmpeg
 */
export interface TranscodeProcessFactory {

  /**
   * Construct a transcoding process for the supplied options and init.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Transcoding init options. See {@link FfmpegTranscodeInit}.
   *
   * @returns A new {@link TranscodeProcess}.
   */
  create(options: FfmpegOptions, init: FfmpegTranscodeInit): TranscodeProcess;
}

/* The writable a plugin writes the transcoding process's input to. It forwards every chunk to FFmpeg's standard input unchanged, honoring FFmpeg's backpressure, and
 * reads the chunk's boxes on the way through. Its close, however it comes - its end, its destruction, or an error of its own such as a write after its end - ends
 * FFmpeg's input while the process lives, so FFmpeg finishes and exits on its own.
 *
 * When the process ends, a write still waiting on FFmpeg completes, whatever the writable still buffers is discarded, a corked writable's held writes among them,
 * and the writable closes without an error once a writer waiting for room has been woken, because a closed stream emits no drain and a writer waiting on one would
 * sleep until its own signal ended it. It absorbs its own errors and leaves reporting a broken pipe to the process, so one is reported once.
 */
class TranscodeInput extends Writable {

  /**
   * Resolves once the writable has closed.
   */
  public readonly unwound: Promise<void>;

  // Completes the write waiting on FFmpeg's pipe, or `undefined` while none waits.
  #inFlight: (() => void) | undefined;

  // FFmpeg's standard input.
  readonly #pipe: Writable;

  // Reads a forwarded chunk's boxes.
  readonly #read: (chunk: Buffer) => void;

  // The process's lifetime.
  readonly #signal: AbortSignal;

  public constructor({ pipe, read, signal }: { pipe: Writable; read: (chunk: Buffer) => void; signal: AbortSignal }) {

    super();

    this.#pipe = pipe;
    this.#read = read;
    this.#signal = signal;
    this.unwound = new Promise((resolve) => this.once("close", () => resolve()));

    // An error of the writable's own, a write after its end among them, is Node's answer to the writer that made it. The process's own pipe errors are reported by
    // the process, so nothing here reports a second time.
    this.on("error", () => { /* Absorbed - see above. */ });

    onAbort(signal, () => this.#close());
  }

  /**
   * Write bytes to FFmpeg ahead of the plugin's input, through the same guard every forwarded chunk passes, so a process that ended or failed to start writes nothing.
   *
   * @param bytes - The bytes to write.
   */
  public writeAhead(bytes: Buffer): void {

    if(this.#forwards) {

      this.#pipe.write(bytes);
    }
  }

  // Forward one chunk once its boxes are read. A chunk FFmpeg's pipe takes without filling completes at once, and one that fills it completes once the pipe drains,
  // closes, or the process ends.
  public override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Nullable<Error>) => void): void {

    if(!this.#forwards) {

      callback();

      return;
    }

    this.#read(chunk);

    if(this.#pipe.write(chunk)) {

      callback();

      return;
    }

    const complete = (): void => {

      this.#pipe.off("close", complete);
      this.#pipe.off("drain", complete);
      this.#inFlight = undefined;
      callback();
    };

    this.#inFlight = complete;
    this.#pipe.on("close", complete);
    this.#pipe.on("drain", complete);
  }

  public override _final(callback: (error?: Nullable<Error>) => void): void {

    this.#endInput();
    callback();
  }

  public override _destroy(error: Nullable<Error>, callback: (error?: Nullable<Error>) => void): void {

    this.#inFlight?.();
    this.#endInput();
    callback(error);
  }

  // Whether FFmpeg's input still takes bytes: the process lives and its pipe is writable.
  get #forwards(): boolean {

    return !this.#signal.aborted && this.#pipe.writable;
  }

  // End FFmpeg's input while it still takes bytes.
  #endInput(): void {

    if(this.#forwards) {

      this.#pipe.end();
    }
  }

  // The process has ended: the write in flight completes, which hands each buffered write to `_write` to be discarded, and the writable closes once a writer told to
  // wait for room has had its drain. A writable the plugin corked holds its writes back and emits no drain until it is uncorked, so it is uncorked fully first,
  // handing what it held to `_write` to be discarded too. A writable the plugin has ended reports no writer waiting, since Node emits no drain on an ended stream.
  #close(): void {

    this.#inFlight?.();

    while(this.writableCorked > 0) {

      this.uncork();
    }

    if(this.writableNeedDrain) {

      this.once("drain", () => this.destroy());

      return;
    }

    this.destroy();
  }
}

// What the transcoding process builds before it spawns: its command line, each output's anchor rule, and its setup.
interface TranscodeBuild {

  readonly args: string[];
  readonly rules: readonly TranscodeAnchorRule[];
  readonly setup: TranscodeSetup;
}

// Build the transcoding process's command line from its plan: the shared input prefix with fMP4 on standard input, the pipeline's decode and graph arguments when any
// output encodes video, then one block per output, each ending with the shared tail and its own pipe. Each output's anchor rule comes from how its video is had, and
// for an encoded output from the pipeline's own answer of whether the `fps` filter re-times it.
function buildTranscode(options: FfmpegOptions, init: FfmpegTranscodeInit): TranscodeBuild {

  const setup = requireTranscodePlan({ initSegment: init.initSegment, inputFps: init.inputFps, owner: OWNER, support: options.transcodingSupport,
    targets: init.targets });
  const encoded = setup.outputs.filter(({ video }) => video === "encode");
  const pipeline: Nullable<HevcPipeline> = (encoded.length > 0) ? options.hevcPipeline({ hardwareDecoding: init.hardwareDecoding,
    hardwareTranscoding: init.hardwareTranscoding, inputCodec: setup.video.codec, inputFps: init.inputFps, targets: encoded.map(({ target }) => target.video) }) : null;

  // Each encoded output's answer from the pipeline, which lists its answers in the order it was handed the encoded targets.
  const answers = new Map<(typeof encoded)[number], { args: readonly string[]; retimed: boolean }>();

  for(const [ index, args ] of (pipeline?.outputArgs ?? []).entries()) {

    const output = encoded[index];

    if(output) {

      answers.set(output, { args, retimed: pipeline?.retimed[index] === true });
    }
  }

  // Configure each output's block:
  //
  // -map 0:v:0 -codec:v copy        Copy the source's first video track when the output takes it as it is.
  // -tag:v hvc1                     Mark a copy's HEVC sample entry hvc1, the form Apple's players require. A copy otherwise keeps whatever the source had, and
  //                                 FFmpeg's own default for HEVC in MP4 is hev1. An encoded output's pipeline arguments carry the same tag.
  // -map 0:a:0                      Take the source's first sound track, copied when it is Opus already and encoded to Opus otherwise.
  // -frag_duration                  Fragment each output at the init's fragment duration, in microseconds.
  const blocks = setup.outputs.flatMap((output, index) => {

    const answer = answers.get(output);
    const audioArgs = (output.audio.kind === "copy") ? [ "-map", "0:a:0", "-codec:a", "copy" ] :
      (((output.audio.kind === "encode") && output.target.audio) ? [ "-map", "0:a:0", ...options.opusEncoder(output.target.audio) ] : []);

    return [

      ...(answer ? answer.args : [ "-map", "0:v:0", "-codec:v", "copy", "-tag:v", "hvc1" ]),
      ...fMp4OutputTail({ audioArgs, fragmentArgs: [ "-frag_duration", ((init.fragmentDuration ?? 100) * 1000).toString() ], metadataLabel: METADATA_LABEL, options,
        pipe: (index === 0) ? 1 : (index + 2) })
    ];
  });

  // The input reads fMP4 from standard input with low-delay decoding and the probe size this module names:
  //
  // -flags low_delay              Tell FFmpeg to optimize for low delay / realtime decoding.
  // -probesize number             How many bytes of media FFmpeg reads before it opens its outputs.
  // -f mp4                        Tell FFmpeg that it should expect an MP4-encoded input stream.
  // -i pipe:0                     Use standard input to get video data.
  const inputArgs = [ "-flags", "low_delay", "-probesize", TRANSCODE_PROBE_SIZE.toString(), "-f", "mp4", "-i", "pipe:0" ];

  return {

    args: [ ...fMp4InputPrefix({ inputArgs, options, verbose: init.verbose ?? false, videoDecoderArgs: pipeline?.decoderArgs ?? [] }), ...(pipeline?.graphArgs ?? []),
      ...blocks ],
    rules: setup.outputs.map((output): TranscodeAnchorRule => {

      const answer = answers.get(output);

      if(!answer) {

        return { kind: "copy" };
      }

      return answer.retimed ? { fps: output.target.video.fps, kind: "retimed" } : { kind: "same-rate" };
    }),
    setup
  };
}

/**
 * FFmpeg process that transcodes a plugin's fMP4 stream into HEVC and Opus fMP4 outputs, decoding it once and writing each output its plan names, with the capture
 * times the input carries. It extends {@link FfmpegFMp4Process}, with an assembler for each output, and satisfies {@link TranscodeProcess}, whose documentation states
 * the input, capture-time and delay contract.
 *
 * The process plans from its init's initialization segment through {@link ffmpeg/fmp4-transcode-plan!planTranscode | planTranscode}, exposes the plan as `plan`, and
 * throws a `TypeError` before spawning when the plan is null, not viable or not needed, so it has no do-nothing mode. It writes the initialization segment to FFmpeg
 * itself, first, and `stdin` is the writable the plugin writes media segments to; the process reads their boxes on the way through for the input's capture times. Each
 * output's segments are read as FFmpeg makes them, whether or not a reader holds the output, so an unread output never stalls FFmpeg and a late reader finds its output
 * anchored.
 *
 * An output at a lower rate goes through FFmpeg's `fps` filter, and its capture times are within half an output frame plus half an input frame of when each shown
 * frame was taken, on an input whose frames come evenly spaced; an uneven start widens that by its unevenness, and no anchor makes such an output exact. A chunk
 * written to `stdin` is not changed afterwards, since the process holds the pieces of a box split across chunks until the box completes. An output runs behind its
 * input by how finely the plugin fragments its input, the input's probe, the encoder's own delay and the output's fragment duration.
 *
 * The base's single-output views - `getInitSegment`, `segments`, `stream` and `bufferedSegments` - are not this class's surface: each throws a `TypeError` naming
 * `outputs`. The ending callbacks are asked by the base's rule, no output watchdog is armed unless the init asks for one, and disposal resolves once the child has
 * exited and every output's reading and the input writable have unwound.
 *
 * @example
 *
 * ```ts
 * const plan = planTranscode({ description: describeInitSegment(initSegment), inputFps: 30, support: ffmpegOptions.transcodingSupport, targets });
 *
 * if(plan?.needed && plan.viable) {
 *
 *   await using proc = new FfmpegTranscodeProcess(ffmpegOptions, { initSegment, inputFps: 30, signal: session.signal, targets });
 *
 *   const writer = new BackpressureWriter(() => proc.stdin, { signal: proc.signal });
 *
 *   // Write each media segment from the camera through `writer`, and read each output.
 *   for await(const segment of proc.outputs[0]?.stream() ?? []) {
 *
 *     // Write the segment to HomeKit.
 *   }
 * }
 * ```
 *
 * @see FfmpegFMp4Process
 * @see TranscodeProcess
 *
 * @category FFmpeg
 */
export class FfmpegTranscodeProcess extends FfmpegFMp4Process implements TranscodeProcess {

  /**
   * The process's outputs, one per target, in the order of the targets.
   */
  public readonly outputs: readonly TranscodeOutput[];

  /**
   * The plan the process carries out.
   */
  public readonly plan: TranscodePlan;

  /**
   * The writable the source's media segments are written to. It forwards each chunk to FFmpeg's standard input, which the class reaches through `_stdin`.
   */
  public declare readonly stdin: Writable;

  readonly #carry: TranscodeCaptureCarry;

  readonly #channels: readonly TranscodeOutputChannel[];

  readonly #input: TranscodeInput;

  // Each output's reading of its assembler, settled once the output has ended.
  readonly #readings: readonly Promise<void>[];

  /**
   * Construct and spawn a new transcoding process.
   *
   * @param options - Shared {@link FfmpegOptions} configuration (codec support, logger, debug flag, name).
   * @param init    - Init options. See {@link FfmpegTranscodeInit}.
   *
   * @throws `TypeError` before spawning when the source has no video track, when an output's video must be encoded and the host has no HEVC encoder, or when nothing
   *         needs encoding.
   */
  public constructor(options: FfmpegOptions, init: FfmpegTranscodeInit) {

    const { args, rules, setup } = buildTranscode(options, init);

    super(options, { ...init, args: init.args ?? args }, init.segmentTimeout, init.targets.length);

    this.plan = setup.plan;
    this.#carry = new TranscodeCaptureCarry({

      input: { id: setup.video.trackId, timescale: setup.video.timescale },
      inputFps: init.inputFps,
      onStandDown: (reason, cause): void => this.log.warn("%s: the transcoded outputs carry no capture times, because the input cannot be dated safely.",
        this.options.name(), (cause === undefined) ? { reason } : { cause: formatErrorMessage(cause), reason }),
      rules
    });

    this.#input = new TranscodeInput({

      pipe: this._stdin,
      read: (chunk): void => this.#carry.readInput(chunk),
      signal: this.signal
    });

    this.stdin = this.#input;
    this.#channels = init.targets.map(() => new TranscodeOutputChannel(OWNER));
    this.outputs = this.#channels.map((channel) => Object.freeze({

      stream: (streamInit?: { signal?: AbortSignal }): AsyncGenerator<Mp4Segment> => channel.stream(streamInit)
    }));
    this.#readings = this.#channels.map((channel, output) => this.#readOutput(output, channel));
    this.#input.writeAhead(init.initSegment);
  }

  /**
   * Not this class's surface: each output is read through `outputs`.
   *
   * @throws `TypeError` naming `outputs`.
   */
  public override getInitSegment(): Promise<Buffer> {

    throw singleOutputViewError();
  }

  /**
   * Not this class's surface: each output is read through `outputs`.
   *
   * @throws `TypeError` naming `outputs`.
   */
  public override segments(): AsyncGenerator<Buffer> {

    throw singleOutputViewError();
  }

  /**
   * Not this class's surface: each output is read through `outputs`.
   *
   * @throws `TypeError` naming `outputs`.
   */
  public override stream(): AsyncGenerator<Mp4Segment> {

    throw singleOutputViewError();
  }

  /**
   * Not this class's surface: each output is read through `outputs`.
   *
   * @throws `TypeError` naming `outputs`.
   */
  public override get bufferedSegments(): number {

    throw singleOutputViewError();
  }

  /**
   * `AsyncDisposable` implementation. Aborts the process (defaulting to `"shutdown"`) and resolves once the child has exited and every output's reading and the input
   * writable have unwound.
   *
   * @returns A promise that resolves once the process has fully unwound.
   */
  public override async [Symbol.asyncDispose](): Promise<void> {

    await super[Symbol.asyncDispose]();
    await Promise.all([ ...this.#readings, ...this.#channels.map(async (_, output) => this.assemblerOf(output)[Symbol.asyncDispose]()), this.#input.unwound ]);
  }

  // Read one output's segments as its assembler makes them, whether or not a reader holds the output, so its anchor is set for a late reader and FFmpeg is never
  // stalled on it. Each media segment is dated before it is handed on, and the output ends once its assembler has handed over everything it made.
  async #readOutput(output: number, channel: TranscodeOutputChannel): Promise<void> {

    try {

      for await(const segment of this.assemblerOf(output).stream()) {

        if(segment.kind === "init") {

          this.#carry.readOutputInit(output, segment.bytes);
          channel.deliver(segment);

          continue;
        }

        channel.deliver({ bytes: this.#carry.date(output, segment.bytes), kind: "media" });
      }
    } finally {

      channel.end();
    }
  }
}

// The error each of the base's single-output views throws on a transcoding process.
function singleOutputViewError(): TypeError {

  return new TypeError(OWNER + ": the single-output views are not this class's surface, so each output is read through outputs.");
}

/**
 * The production {@link TranscodeProcessFactory}: builds the concrete FFmpeg-backed transcoding process. A consumer holds this typed as the abstraction; a test
 * substitutes a double's factory. `create` is exactly the {@link FfmpegTranscodeProcess} constructor call.
 *
 * @see TranscodeProcessFactory
 *
 * @category FFmpeg
 */
export const transcodeProcessFactory: TranscodeProcessFactory = {

  create: (options: FfmpegOptions, init: FfmpegTranscodeInit): TranscodeProcess => new FfmpegTranscodeProcess(options, init)
};
