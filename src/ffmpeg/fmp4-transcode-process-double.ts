/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-process-double.ts: An FFmpeg-free TranscodeProcess test double - a test drives each output's segments and the process's lifetime.
 */

/**
 * An FFmpeg-free {@link TranscodeProcess} test double.
 *
 * A plugin that transcodes has its hard cases in timing rather than in bytes: a reader that attaches late, an output nobody reads, an abort while a reader waits, a
 * write after the process has ended. This module ships the double for those - a {@link TestTranscodeProcess} a test drives one step at a time, resolving each output's
 * initialization segment, feeding it media and ending the process when the row says so, with no child process anywhere in sight - and a
 * {@link TestTranscodeProcessFactory} that builds one per `create` from the init the consumer passed.
 *
 * The double plans through the same rule the real process plans through, so its `plan` and its refusals are the real process's answers, and its outputs hand their
 * segments to readers by the rule the real outputs follow. It yields what a test feeds it and writes no capture-time box of its own.
 *
 * The drivers refuse a sequence no real process produces rather than modeling it: feeding an output media ahead of its initialization segment, resolving an output's
 * initialization segment twice, naming an output the process does not have, or driving a double whose lifetime has ended throws.
 *
 * Signatures come from the process's own exported types, imported for their types alone, so a member here cannot drift from the contract it stands in for without the
 * compiler saying so.
 *
 * @module
 */
import type { FfmpegTranscodeInit, TranscodeOutput, TranscodeProcess, TranscodeProcessFactory } from "./fmp4-transcode.ts";
import { HbpuAbortError, composeSignals, onAbort } from "../util.ts";
import type { FfmpegOptions } from "./options.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";
import type { Nullable } from "../util.ts";
import { TranscodeOutputChannel } from "./fmp4-transcode-channel.ts";
import type { TranscodePlan } from "./fmp4-transcode-plan.ts";
import { Writable } from "node:stream";
import { requireTranscodePlan } from "./fmp4-transcode-setup.ts";

// The name a refusal or a misuse of this class names it by.
const OWNER = "TestTranscodeProcess";

/**
 * A driven, FFmpeg-free {@link TranscodeProcess} double: each output yields the initialization segment and the media segments a test hands it, in the order the test
 * hands them, and its lifetime ends the ways a real process's does.
 *
 * The lifetime is the parent signal the init carries composed with the double's own, and it ends once, by whichever comes first: the parent aborting,
 * {@link TestTranscodeProcess.abort}, {@link TestTranscodeProcess.end} for FFmpeg exiting on its own, or `[Symbol.asyncDispose]`. Every output then ends, and `stdin`
 * closes, so a later write fails as a write to a closed stream does.
 *
 * Where it differs from the real process: it spawns nothing, so it has no exit and no stderr, it dates nothing, and it forwards what is written to `stdin` nowhere,
 * recording each chunk in {@link TestTranscodeProcess.stdinWrites} instead. Ending `stdin` ends nothing on its own: a test that models FFmpeg finishing calls
 * {@link TestTranscodeProcess.end}. Its end destroys `stdin` as it stands, so a writer parked on a `stdin` the test corked stays parked, where the real process
 * uncorks its input and releases that writer. It asks no ending callback.
 *
 * @example
 *
 * ```ts
 * import { TestTranscodeProcessFactory, expectAt } from "homebridge-plugin-utils/testing";
 *
 * const factory = new TestTranscodeProcessFactory();
 * const session = new CameraTranscodeSession({ processFactory: factory, signal: controller.signal });
 * const transcode = expectAt(factory.createCalls, 0, "the transcoding process the session built").process;
 *
 * // The consumer's own readers and writer, exercised with no FFmpeg at all.
 * transcode.resolveInit(0, initSegment);
 * transcode.feed(0, mediaSegment);
 * controller.abort();
 * ```
 *
 * @see TestTranscodeProcessFactory
 *
 * @category Testing
 */
export class TestTranscodeProcess implements TranscodeProcess {

  /**
   * The double's outputs, one per target, in the order of the targets.
   */
  public readonly outputs: readonly TranscodeOutput[];

  /**
   * The plan the real process would carry out for the same init and options.
   */
  public readonly plan: TranscodePlan;

  /**
   * The abort signal representing this double's lifetime, composed from the init's signal and this double's own, as the real process composes its parent with its own.
   */
  public readonly signal: AbortSignal;

  /**
   * The writable the consumer writes the source's media segments to. Each chunk is recorded in {@link TestTranscodeProcess.stdinWrites}, and the writable closes when
   * the lifetime ends.
   */
  public readonly stdin: Writable;

  readonly #channels: readonly TranscodeOutputChannel[];

  readonly #controller = new AbortController();

  #disposeCalls = 0;

  // Which outputs have had their initialization segment resolved.
  readonly #resolved: boolean[];

  readonly #stdinWrites: Buffer[] = [];

  /**
   * Construct a double.
   *
   * @param options - The {@link FfmpegOptions} the real process would be built over, whose `transcodingSupport` the plan reads.
   * @param init    - The {@link FfmpegTranscodeInit} the real process would be built from. Its `initSegment`, `inputFps` and `targets` are planned from, and its `signal`
   *                  is composed into the lifetime.
   *
   * @throws `TypeError` when the real process would refuse the plan: the source has no video track, an output's video must be encoded and the host has no HEVC
   *         encoder, or nothing needs encoding.
   */
  public constructor(options: FfmpegOptions, init: FfmpegTranscodeInit) {

    this.plan = requireTranscodePlan({ initSegment: init.initSegment, inputFps: init.inputFps, owner: OWNER, support: options.transcodingSupport,
      targets: init.targets }).plan;
    this.signal = composeSignals(init.signal, this.#controller.signal);
    this.#channels = init.targets.map(() => new TranscodeOutputChannel(OWNER));
    this.#resolved = init.targets.map(() => false);
    this.outputs = this.#channels.map((channel) => Object.freeze({

      stream: (streamInit?: { signal?: AbortSignal }): AsyncGenerator<Mp4Segment> => channel.stream(streamInit)
    }));

    const writes = this.#stdinWrites;

    this.stdin = new Writable({

      write: (chunk: Buffer, _encoding, callback): void => {

        writes.push(chunk);
        callback();
      }
    });

    // A write after the end is Node's answer to the writer that made it, as it is on the real process's input.
    this.stdin.on("error", () => { /* Absorbed - see above. */ });

    // Registered last, so a parent that had already aborted ends every output and closes the input at once, as the real process's teardown does.
    onAbort(this.signal, () => {

      for(const channel of this.#channels) {

        channel.end();
      }

      this.stdin.destroy();
    });
  }

  /**
   * How many times `[Symbol.asyncDispose]` has been called.
   */
  public get disposeCalls(): number {

    return this.#disposeCalls;
  }

  /**
   * Every chunk written to `stdin`, in order, as the consumer wrote it.
   */
  public get stdinWrites(): readonly Buffer[] {

    return this.#stdinWrites;
  }

  /**
   * Resolve an output's initialization segment, as the output's first `moof` arriving does for a real process.
   *
   * @param output - The output's position.
   * @param bytes  - The initialization segment bytes.
   *
   * @throws The lifetime's reason once the lifetime has ended, a `RangeError` for an output the process does not have, and an `Error` when the output's
   *         initialization segment has already resolved.
   */
  public resolveInit(output: number, bytes: Buffer): void {

    const channel = this.#channelAt(output);

    if(this.#resolved[output]) {

      throw new Error(OWNER + ": output " + output.toString() + "'s init segment has already resolved, so it cannot resolve again.");
    }

    this.#resolved[output] = true;
    channel.deliver({ bytes, kind: "init" });
  }

  /**
   * Produce one media segment on an output, as an `mdat` completing a fragment does for a real process.
   *
   * @param output  - The output's position.
   * @param segment - The media segment bytes.
   *
   * @throws The lifetime's reason once the lifetime has ended, a `RangeError` for an output the process does not have, and an `Error` when the output's
   *         initialization segment has not resolved, because a real process produces no media ahead of it.
   */
  public feed(output: number, segment: Buffer): void {

    const channel = this.#channelAt(output);

    if(!this.#resolved[output]) {

      throw new Error(OWNER + ": output " + output.toString() + "'s init segment has not resolved, so a media segment cannot be fed ahead of it.");
    }

    channel.deliver({ bytes: segment, kind: "media" });
  }

  /**
   * End the process as FFmpeg exiting on its own does: the lifetime ends with `HbpuAbortError("closed")`, every reader hands over what it had queued and ends, and
   * `stdin` closes. A no-op once the lifetime has ended.
   */
  public end(): void {

    if(this.signal.aborted) {

      return;
    }

    this.#controller.abort(new HbpuAbortError("closed"));
  }

  /**
   * End the lifetime, mirroring {@link ffmpeg/process!FfmpegProcess.abort | FfmpegProcess.abort}: it defaults to `HbpuAbortError("shutdown")` when no reason is
   * supplied, and explicit reasons pass through unchanged. A no-op once the lifetime has ended, so the first reason stands.
   *
   * @param reason - Optional abort reason. See {@link HbpuAbortError}.
   */
  public abort(reason?: unknown): void {

    if(this.signal.aborted) {

      return;
    }

    this.#controller.abort(reason ?? new HbpuAbortError("shutdown"));
  }

  /**
   * `AsyncDisposable` implementation: it records the call and ends the lifetime as {@link TestTranscodeProcess.abort} does with no reason. There is no child to wait
   * on, so it resolves once the abort has run. Safe to call more than once, and every call is counted in {@link TestTranscodeProcess.disposeCalls}.
   *
   * @returns A promise that resolves once the abort has run.
   */
  public async [Symbol.asyncDispose](): Promise<void> {

    this.#disposeCalls++;
    this.abort();
  }

  // The channel of an output a driver names, refusing a double whose lifetime has ended and an output it does not have.
  #channelAt(output: number): TranscodeOutputChannel {

    if(this.signal.aborted) {

      throw this.signal.reason;
    }

    const channel: Nullable<TranscodeOutputChannel> = this.#channels[output] ?? null;

    if(!channel) {

      throw new RangeError(OWNER + ": the process has no output at position " + output.toString() + ".");
    }

    return channel;
  }
}

/**
 * A {@link TranscodeProcessFactory} double that records every `create` call and answers a fresh {@link TestTranscodeProcess} built from the options and init the
 * consumer passed, so the consumer's own signal ends the process it gets back as it ends a real one, and a plan the real process would refuse is refused here too.
 *
 * @see TranscodeProcessFactory
 * @see TestTranscodeProcess
 *
 * @category Testing
 */
export class TestTranscodeProcessFactory implements TranscodeProcessFactory {

  /**
   * Every create call's options and init and the process it answered, in order, so a test can assert the boundary was reached with what it expected and can drive the
   * process that came back. A call the plan refuses throws and records nothing, as the real constructor spawns nothing.
   */
  public readonly createCalls: { init: FfmpegTranscodeInit; options: FfmpegOptions; process: TestTranscodeProcess }[] = [];

  /**
   * Record the create call and answer a fresh double.
   *
   * @param options - The {@link FfmpegOptions} the consumer passed.
   * @param init    - The {@link FfmpegTranscodeInit} the consumer passed.
   *
   * @returns The transcoding-process double.
   *
   * @throws `TypeError` when the real process would refuse the plan.
   */
  public create(options: FfmpegOptions, init: FfmpegTranscodeInit): TranscodeProcess {

    const process = new TestTranscodeProcess(options, init);

    this.createCalls.push({ init, options, process });

    return process;
  }
}
