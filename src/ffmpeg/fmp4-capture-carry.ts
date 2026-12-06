/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-capture-carry.ts: The capture-time carry of a transcoding process, which reads the capture times its input states and dates each output's segments.
 */

/**
 * The capture-time carry a transcoding process dates its outputs through: what it reads of the input, the rule each output's anchor is set by, and why it stands
 * down.
 *
 * Each export is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
 *
 * @module
 */
import { BOX_TYPE_MOOF, Mp4BoxParser } from "./mp4-parser.ts";
import type { FMp4ProducerReferenceTime, FMp4SampleTime, FMp4Track } from "./fmp4.ts";
import { findVideoTrack, makeProducerReferenceTime, readProducerReferenceTime, readVideoSampleTimes } from "./fmp4.ts";
import type { Mp4Box } from "./mp4-parser.ts";
import type { Nullable } from "../util.ts";

/* The most input samples the capture-time carry holds, in the order they arrive. An anchor reads the input's first sample, its second in decode order, or its second
 * in presentation order, which arrives no later than the deepest reordering the input's codec allows past its second sample: sixteen frames under H.264's
 * max_num_reorder_frames, and fifteen under HEVC's sps_max_num_reorder_pics. The same window is where a frame that presents before the input's first would show itself.
 */
const HELD_INPUT_SAMPLES = 18;

/* The most capture times the carry holds, the newest kept. A segment's capture time is one its input stated as many frames back as FFmpeg holds before it hands
 * the matching output on - under a second through the hardware encoder, and more through libx265's lookahead - so the count covers that delay with room for several
 * seconds at the highest frame rate a camera runs, at one box a frame.
 */
const HELD_CAPTURE_TIMES = 300;

/* The largest input fragment header the carry reads, in bytes. A fragment header states a track run entry of at most sixteen bytes for each sample - its duration,
 * size, flags and composition offset - so this covers the header of a fragment many seconds long at a high frame rate with its sound beside it, while a header
 * larger than any a camera writes is passed over without being held.
 */
const FRAGMENT_HEADER_CEILING = 65536;

// A capture-time box as the writer writes it, a version 1 box. Its size is the largest a capture-time box can be, so a box declaring more is not one, and its type,
// the field that follows its size, is the one type of small box the carry reads, so a small box of any other type is passed over without being held.
const CAPTURE_TIME_BOX = makeProducerReferenceTime({ mediaTime: 0n, ntpTime: 0n, trackId: 0 });
const CAPTURE_TIME_BOX_SIZE = CAPTURE_TIME_BOX.length;
const CAPTURE_TIME_BOX_TYPE = CAPTURE_TIME_BOX.readUInt32BE(4);

// The ticks of an NTP time in one second: the fraction of a second fills its lower half.
const NTP_TICKS_PER_SECOND = 1n << 32n;

/**
 * How an output's anchor is set, by the kind of output it is: a copy, an encode at the input's rate, or an encode the `fps` filter re-times to a lower rate.
 *
 * @category FFmpeg
 *
 * @internal
 */
export type TranscodeAnchorRule = { readonly kind: "copy" } | { readonly kind: "same-rate" } | { readonly fps: number; readonly kind: "retimed" };

/**
 * Why the capture-time carry stands down: a held input sample presents before the first in decode order, a sample's duration is stated nowhere the reader reads, a
 * fragment header is past the ceiling, or reading the input or an output threw.
 *
 * @category FFmpeg
 *
 * @internal
 */
export type TranscodeStandDownReason = "early-presentation" | "fragment-header-past-ceiling" | "unreadable-input" | "unreadable-output" | "unstated-duration";

/**
 * What a {@link TranscodeCaptureCarry} is built from.
 *
 * @property input       - The input's video track.
 * @property inputFps    - The input's frame rate, in frames per second.
 * @property onStandDown - Asked once, when the carry stands down and the input has stated a capture time, with the reason, or at once when reading the input or an
 *                         output throws, with the reason and the error. A carry that had already stood down names its first reason.
 * @property rules       - Each output's anchor rule, in the order of the outputs.
 *
 * @category FFmpeg
 *
 * @internal
 */
export interface TranscodeCaptureCarryInit {

  input: FMp4Track;
  inputFps: number;
  onStandDown: (reason: TranscodeStandDownReason, cause?: unknown) => void;
  rules: readonly TranscodeAnchorRule[];
}

// One output as the carry knows it: its anchor once set, its rule, how many of its video samples it has seen (which matters only up to two), and its video track
// once its initialization segment has been read.
interface CarriedOutput {

  anchor: Nullable<{ readonly outputTime: bigint; readonly point: bigint }>;
  readonly rule: TranscodeAnchorRule;
  seen: number;
  track: Nullable<FMp4Track>;
}

// A capture time the input stated: its media time, a presentation time on the input's video track carried past any wrap, and its NTP time.
interface HeldCapture {

  readonly mediaTime: bigint;
  readonly ntpTime: bigint;
}

/**
 * The capture-time carry of one transcoding process: what it reads of its input, and the boxes it writes in front of each output's segments.
 *
 * The carry works in presentation time, a sample's decode time plus its composition offset, and in signed whole ticks as `bigint`. It holds the presentation times of
 * the input's first video samples, in the order they arrive and carried past any 32-bit wrap, and the newest capture times the input stated on its video track. Each
 * output's anchor is set at the output's second video sample in decode order, against a point on the input's timeline its rule reads: a copy's second sample is the
 * input's second in decode order, an encode at the input's rate has no reordered frames so its second sample is the input's second in presentation order, and an
 * encode the `fps` filter re-times sits on the filter's grid, so its point is the middle of the window its second sample can come from: the input's first sample plus
 * one and a half output frames less half an input frame. A segment's first video sample is carried through its output's anchor to a point on the input's timeline,
 * one conversion from the output's timescale to the input's, rounded once, and dated from the newest capture time at or before it, the NTP sum written modulo two to
 * the 64th.
 *
 * The carry reads its input through a selecting parser of its own, which holds the pieces of a box split across chunks until the box completes. It stands down,
 * dating no output for the life of its process, when it cannot date the input safely: a held sample presents before the first in decode order, a sample cannot be
 * placed, or reading the input throws. A throw is caught around the walk of the chunk, since reading the input never holds it back: the carry lets its parser go,
 * so it reads nothing more and keeps none of the input's chunks, and warns at once with the error, since it reads nothing more that could tell it whether a
 * capture time would come. Any other stand-down is warned of once the input has stated a capture time.
 *
 * It holds no timer and no listener, keeps numbers read from a box and never a view over a chunk past the box's end, and all of its state ends with its process.
 *
 * @category FFmpeg
 *
 * @internal
 */
export class TranscodeCaptureCarry {

  // The capture times the input stated, oldest first, at most `HELD_CAPTURE_TIMES` of them.
  #captures: HeldCapture[] = [];

  // Whether the carry still reads the input's fragment headers: until it holds `HELD_INPUT_SAMPLES`, or until it stands down.
  #collecting = true;

  // The presentation time of the input's first video sample, kept for the life of the process, since a reduced-rate anchor and the first capture time read it.
  #first: Nullable<bigint> = null;

  readonly #input: FMp4Track;

  readonly #inputFps: number;

  // The carried decode time of the newest input sample held, which the next is carried past a wrap against.
  #lastDecodeTime: Nullable<bigint> = null;

  readonly #onStandDown: TranscodeCaptureCarryInit["onStandDown"];

  readonly #outputs: CarriedOutput[];

  // The parser the input's chunks are read through, or `null` once reading the input has thrown, which lets go of any box it held.
  #parser: Nullable<Mp4BoxParser> = new Mp4BoxParser({ select: (type, size): boolean => this.wants(type, size) });

  // Capture times stated before the input's first video sample, held until it arrives to be carried against it.
  #pending: FMp4ProducerReferenceTime[] = [];

  // The presentation times of the input's first video samples, in the order they arrive, released once every output is anchored and none is still to be read.
  #samples: bigint[] = [];

  // Why the carry stood down, or `null` while it has not.
  #standDown: Nullable<TranscodeStandDownReason> = null;

  // Whether the input has stated a capture time on its video track, which is when a stand-down the carry read in the input is worth a warning. An unreadable input
  // is warned of whatever this holds.
  #stated = false;

  #warned = false;

  /**
   * Create a carry.
   *
   * @param init - See {@link TranscodeCaptureCarryInit}.
   */
  public constructor({ input, inputFps, onStandDown, rules }: TranscodeCaptureCarryInit) {

    this.#input = input;
    this.#inputFps = inputFps;
    this.#onStandDown = onStandDown;
    this.#outputs = rules.map((rule) => ({ anchor: null, rule, seen: 0, track: null }));
  }

  /**
   * Read one chunk of the input, walking each box it holds or completes that {@link TranscodeCaptureCarry.wants} accepts into
   * {@link TranscodeCaptureCarry.readInputBox}. A throw from that walk goes no further: the carry lets its parser go, so it reads no later chunk, stands down for an
   * unreadable input unless it had already stood down, and warns at once with the error unless it had already warned.
   *
   * @param chunk - The chunk, as it was written to the process's input.
   */
  public readInput(chunk: Buffer): void {

    if(!this.#parser) {

      return;
    }

    try {

      for(const box of this.#parser.consume(chunk)) {

        this.readInputBox(box);
      }
    } catch(error) {

      // An abandoned walk leaves the parser where the chunk found it, a chunk behind the input, so it would read the next chunk against stale state, joining any
      // pieces it held to that chunk's head as a box of their own, and the carry lets it go.
      this.#parser = null;
      this.#standDownFor("unreadable-input", error);
    }
  }

  /**
   * Whether the carry reads an input box of a type and a declared size, as a box parser's `select` asks: a capture-time box of a size one can be, while the carry
   * dates or still owes a warning, and a fragment header under the ceiling while the carry still reads them. A fragment header past the ceiling while it still reads
   * them stands the carry down, since the samples it states cannot be placed.
   *
   * @param type - The box's 32-bit type code.
   * @param size - The box's declared size, in bytes, its header included.
   *
   * @returns `true` when the carry reads the box.
   */
  public wants(type: number, size: number): boolean {

    if(type === BOX_TYPE_MOOF) {

      if(!this.#collecting) {

        return false;
      }

      if(size <= FRAGMENT_HEADER_CEILING) {

        return true;
      }

      this.#standDownFor("fragment-header-past-ceiling");

      return false;
    }

    return (type === CAPTURE_TIME_BOX_TYPE) && (size <= CAPTURE_TIME_BOX_SIZE) && (!this.#standDown || !this.#warned);
  }

  /**
   * Read one box of the input: a fragment header for its video samples, or a capture-time box for its capture time.
   *
   * @param box - A box {@link TranscodeCaptureCarry.wants} accepted.
   */
  public readInputBox(box: Mp4Box): void {

    if(box.type === BOX_TYPE_MOOF) {

      this.#readFragmentHeader(box.bytes);

      return;
    }

    const capture = readProducerReferenceTime(box.bytes);

    // A box naming another track states no capture time on the input's video track, so it is passed over.
    if(capture?.trackId !== this.#input.id) {

      return;
    }

    this.#stated = true;

    if(this.#standDown) {

      this.#warn();

      return;
    }

    this.#hold(capture);
  }

  /**
   * Read an output's initialization segment for its video track.
   *
   * @param output - The output's position.
   * @param init   - The output's initialization segment.
   */
  public readOutputInit(output: number, init: Buffer): void {

    const state = this.#outputs[output];

    if(!state) {

      return;
    }

    // Reading an output never holds it back, as reading the input never does: a throw stands the carry down, and the output goes on undated.
    try {

      state.track = findVideoTrack(init);
    } catch(error) {

      this.#standDownFor("unreadable-output", error);
    }
  }

  /**
   * Date one media segment of an output, after its own samples have had their turn to set the output's anchor, so the segment that opens on the anchor's sample is
   * dated.
   *
   * @param output  - The output's position.
   * @param segment - The output's media segment.
   *
   * @returns The segment with a capture-time box in front of it, naming the output's video track with the segment's first video sample's presentation time, or the
   *          segment as it is when it cannot be dated.
   */
  public date(output: number, segment: Buffer): Buffer {

    // Dating a segment never holds it back: a throw stands the carry down, and the segment is handed on as it is.
    try {

      return this.#date(output, segment);
    } catch(error) {

      this.#standDownFor("unreadable-output", error);

      return segment;
    }
  }

  // Date one media segment of an output, as `date` documents, or answer it as it is when it cannot be dated.
  #date(output: number, segment: Buffer): Buffer {

    const state = this.#outputs[output];
    const track = state?.track;
    const times = track ? readVideoSampleTimes(segment, track, 2) : null;
    const sample = times?.[0];

    // A segment with no video has nothing to date.
    if(!state || !track || !times || !sample) {

      return segment;
    }

    const opensWithFirst = state.seen === 0;

    this.#anchor(state, times);

    // FFmpeg moves an output's first video sample to time zero, off its timeline, so the segment that opens with it is not dated, nor is any before the anchor. A box
    // states no media time below zero.
    if(this.#standDown || opensWithFirst || !state.anchor || (sample.presentationTime < 0n)) {

      return segment;
    }

    const point = state.anchor.point + (((sample.presentationTime - state.anchor.outputTime) * BigInt(this.#input.timescale)) / BigInt(track.timescale));
    const capture = this.#captures.findLast(({ mediaTime }) => mediaTime <= point);

    if(!capture) {

      return segment;
    }

    const ntpTime = BigInt.asUintN(64, capture.ntpTime + (((point - capture.mediaTime) * NTP_TICKS_PER_SECOND) / BigInt(this.#input.timescale)));

    return Buffer.concat([ makeProducerReferenceTime({ mediaTime: sample.presentationTime, ntpTime, trackId: track.id }), segment ]);
  }

  // Count an output's video samples up to its second, which sets its anchor against the point its rule reads from the held input samples.
  #anchor(state: CarriedOutput, times: readonly FMp4SampleTime[]): void {

    if(state.seen >= 2) {

      return;
    }

    const second = times[1 - state.seen];

    state.seen = Math.min(2, state.seen + times.length);

    if(!second) {

      return;
    }

    const point = this.#pointOf(state.rule);

    state.anchor = (point === null) ? null : { outputTime: second.presentationTime, point };
    this.#releaseWhenAnchored();
  }

  // The point on the input's timeline an output's second sample stands at, by its rule, or `null` when the input samples it reads are not held.
  #pointOf(rule: TranscodeAnchorRule): Nullable<bigint> {

    switch(rule.kind) {

      case "copy":

        return this.#samples[1] ?? null;

      case "retimed":

        return (this.#first === null) ? null : (this.#first + BigInt(Math.round(this.#input.timescale * ((1.5 / rule.fps) - (0.5 / this.#inputFps)))));

      case "same-rate": {

        // The second smallest presentation time held is the input's second sample in presentation order.
        const [ , second ] = this.#samples.toSorted((a, b) => ((a < b) ? -1 : ((a > b) ? 1 : 0)));

        return second ?? null;
      }
    }
  }

  // Read an input fragment header's video samples into the held run, each carried past a 32-bit wrap against the one before it. A fragment that holds no run of the
  // video track, one of sound alone among them, holds nothing to place. One whose run is there but whose samples cannot be placed is told apart by reading it with a
  // limit of none, which reads the run's header and no sample.
  #readFragmentHeader(moof: Buffer): void {

    const times = readVideoSampleTimes(moof, this.#input, HELD_INPUT_SAMPLES - this.#samples.length);

    if(!times) {

      if(readVideoSampleTimes(moof, this.#input, 0)) {

        this.#standDownFor("unstated-duration");
      }

      return;
    }

    for(const { decodeTime, presentationTime } of times) {

      const carried = (this.#lastDecodeTime === null) ? decodeTime : carryPastWrap(this.#lastDecodeTime, decodeTime);
      const time = carried + (presentationTime - decodeTime);

      this.#lastDecodeTime = carried;

      if(this.#first === null) {

        this.#first = time;
        this.#placePending();
      } else if(time < this.#first) {

        this.#standDownFor("early-presentation");

        return;
      }

      this.#samples.push(time);
    }

    if(this.#samples.length >= HELD_INPUT_SAMPLES) {

      this.#collecting = false;
      this.#releaseWhenAnchored();
    }
  }

  // Hold a capture time, its media time carried past a 32-bit wrap against the capture time held before it, or the first against the input's first video sample. A
  // version 1 box's media time, already whole, stands as it is. A capture time stated before the first sample waits for it.
  #hold(capture: FMp4ProducerReferenceTime): void {

    const reference = this.#captures.at(-1)?.mediaTime ?? this.#first;

    if(reference === null) {

      this.#pending.push(capture);
      this.#pending = this.#pending.slice(-HELD_CAPTURE_TIMES);

      return;
    }

    this.#captures.push({ mediaTime: carryPastWrap(reference, capture.mediaTime), ntpTime: capture.ntpTime });

    if(this.#captures.length > HELD_CAPTURE_TIMES) {

      this.#captures.shift();
    }
  }

  // Place the capture times stated before the input's first video sample, in the order they came, once the first sample is known.
  #placePending(): void {

    const pending = this.#pending;

    this.#pending = [];

    for(const capture of pending) {

      this.#hold(capture);
    }
  }

  // Let the held input samples go once no output's anchor is still to read them and no sample is still to be checked.
  #releaseWhenAnchored(): void {

    if(!this.#collecting && this.#outputs.every(({ seen }) => seen >= 2)) {

      this.#samples = [];
    }
  }

  // Stand down: date no output for the life of the process, since dating some outputs of a camera and not others is worse than dating none, and let every held
  // time go. A carry that has already stood down keeps its first reason. The reason is warned of once the input has stated a capture time, and a read that threw,
  // of the input or of an output, at once and with its error: an unreadable input is read no more, so nothing could tell the carry whether a capture time would come,
  // and an error is worth its one warning whether or not a capture time was stated.
  #standDownFor(reason: TranscodeStandDownReason, cause?: unknown): void {

    if(!this.#standDown) {

      this.#standDown = reason;
      this.#collecting = false;
      this.#captures = [];
      this.#pending = [];
      this.#samples = [];
    }

    if(this.#stated || (reason === "unreadable-input") || (reason === "unreadable-output")) {

      this.#warn(cause);
    }
  }

  // Warn of the stand-down, once for the process, with the error that stood it down when reading the input threw.
  #warn(cause?: unknown): void {

    if(this.#warned || !this.#standDown) {

      return;
    }

    this.#warned = true;
    this.#onStandDown(this.#standDown, cause);
  }
}

// Carry a time read from a 32-bit field past its wrap, as the whole time nearest `reference` that agrees with it in that field's bits. A whole time within two to
// the 31st of the reference stands as it is.
function carryPastWrap(reference: bigint, value: bigint): bigint {

  return reference + BigInt.asIntN(32, value - reference);
}
