/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/mp4-parser.ts: Pure byte-to-record parser for ISO BMFF (fMP4) box streams.
 */

/**
 * Pure stateful byte-to-record parser for ISO BMFF (fMP4) box streams.
 *
 * This module ships the streaming counterpart to the one-shot readers in {@link ffmpeg/fmp4! | fmp4}, each of which answers a question about a complete Buffer.
 * {@link Mp4BoxParser} solves a different problem: incrementally consuming an unbounded byte stream (typically FFmpeg stdout producing fMP4 fragments) and emitting
 * each complete box as it becomes available.
 *
 * The parser is intentionally signal-free, event-free, and allocation-light. A whole box is handed out as a zero-copy `subarray` view over the chunk that carried it,
 * and a box split across chunks is held as a list of its pieces and joined once, when its last piece arrives, so a large box costs one copy however many chunks it
 * spans. A parser can also be told which boxes to materialize: one it refuses is passed over by counting its bytes, never held or yielded. Resource lifetime, async
 * consumption, and cancellation are not this class's job - those belong to the composing caller
 * (see {@link ffmpeg/mp4-assembler!Mp4SegmentAssembler | Mp4SegmentAssembler}).
 *
 * @module
 */
import { BOX_HEADER_SIZE } from "./fmp4.ts";

/**
 * ISO BMFF box type code for the `ftyp` (file type) box, encoded as a 32-bit big-endian integer. Useful for branching on {@link Mp4Box.type} without re-encoding
 * the 4-character ASCII tag on every comparison.
 *
 * @category FFmpeg
 */
export const BOX_TYPE_FTYP = 0x66747970;

/**
 * ISO BMFF box type code for the `mdat` (media data) box. The mdat box carries the sample payload for the preceding `moof` in an fMP4 fragment and is the end-of-segment
 * marker that {@link ffmpeg/mp4-assembler!Mp4SegmentAssembler | Mp4SegmentAssembler} watches for.
 *
 * @category FFmpeg
 */
export const BOX_TYPE_MDAT = 0x6D646174;

/**
 * ISO BMFF box type code for the `moof` (movie fragment) box. Marks the start of a new fMP4 media fragment; the first `moof` in a stream also marks the end of the
 * initialization segment.
 *
 * @category FFmpeg
 */
export const BOX_TYPE_MOOF = 0x6D6F6F66;

/**
 * ISO BMFF box type code for the `moov` (movie) box. Part of the initialization segment that precedes the first `moof` in an fMP4 stream.
 *
 * @category FFmpeg
 */
export const BOX_TYPE_MOOV = 0x6D6F6F76;

/* Where the parser stands between one chunk and the next. It is between boxes, holding the pieces of a box whose header is still incomplete, holding the pieces
 * of a box whose header it has read and admitted, or passing over a box `select` refused. A box that spans chunks is in exactly one of the holding or passing
 * states, so its pieces and a count of bytes to pass over never coexist. Each state is immutable and `consume` replaces it whole, which is what lets an iteration
 * the caller abandons leave the parser exactly where the call found it.
 */
type ParserState =
  { readonly kind: "between" } |
  { readonly held: number; readonly kind: "header"; readonly pieces: readonly Buffer[] } |
  { readonly held: number; readonly kind: "box"; readonly pieces: readonly Buffer[]; readonly size: number; readonly type: number } |
  { readonly kind: "passing"; readonly remaining: number };

// The state between boxes, shared because it carries nothing, so the common chunk that ends on a box boundary allocates no state of its own.
const BETWEEN_BOXES: ParserState = Object.freeze({ kind: "between" });

/**
 * Construction-time options for {@link Mp4BoxParser}.
 *
 * @property select  - Optional. Asked once for each box, as soon as its header has been read, with the box's 32-bit type code and its declared size in bytes, header
 *                     included. A box it refuses is passed over by counting its bytes: it is never held or yielded, however many chunks it spans and however large
 *                     it declares itself, so a caller reading bytes it does not trust refuses a box too large to be what it claims. Omitted, every box is yielded.
 *
 * @category FFmpeg
 */
export interface Mp4BoxParserInit {

  select?: (type: number, size: number) => boolean;
}

/**
 * A complete parsed ISO BMFF box emitted by {@link Mp4BoxParser}.
 *
 * @property bytes   - The complete box bytes, including the 8-byte header. A whole box is a zero-copy subarray view over the chunk that carried it, and a box split
 *                     across chunks is one buffer joined from its pieces; consumers that need to hold it past the iteration loop should copy with `Buffer.from()` if
 *                     the upstream chunk lifetime is suspect.
 * @property type    - The box type encoded as a 32-bit big-endian integer. Compare against the `BOX_TYPE_*` constants exported from this module; numeric comparison
 *                     avoids the per-box string allocation that an ASCII tag comparison would incur.
 *
 * @category FFmpeg
 */
export interface Mp4Box {

  readonly bytes: Buffer;
  readonly type: number;
}

/**
 * Pure stateful parser that converts a stream of ISO BMFF byte chunks into discrete {@link Mp4Box} records.
 *
 * Feed each chunk from the byte source through {@link Mp4BoxParser.consume} and iterate the returned values for every complete box now available. Across calls the
 * parser carries only what an incomplete trailing box needs: the pieces of a box still arriving, held as a list it joins once when the box completes, or the count of
 * bytes still to pass over of a box it was told to refuse. Chunk boundaries in the middle of a box are handled transparently, and a single chunk may produce zero,
 * one, or many boxes depending on how the stream falls on chunk boundaries.
 *
 * A parser built with a `select` predicate materializes only the boxes it accepts. The predicate is asked once per box, as soon as the box's header has been read,
 * with its type and declared size, and a box it refuses is passed over without being held or yielded. A caller that wants a few small boxes out of a stream of media
 * reads them this way without holding the media.
 *
 * The class is intentionally signal-free and event-free. It performs one job, synchronously, and leaves resource lifecycle and async consumption to the composing
 * caller - typically {@link ffmpeg/mp4-assembler!Mp4SegmentAssembler | Mp4SegmentAssembler} for fMP4 streams driven by an FFmpeg process.
 *
 * @remarks **Trust boundary.** A parser built without `select` does not bound the size field it reads from the wire: a source that claims a multi-gigabyte box would
 * have the parser hold incoming chunks as pieces until the declared box completes. That is safe for trusted sources like FFmpeg stdout, where the size field reflects
 * the actual payload. A caller feeding an untrusted byte stream (user-uploaded media, network input from arbitrary peers) builds the parser with `select` and refuses
 * any box larger than its type can be. A refused box is passed over by counting its bytes, so it costs no memory however large it declares itself.
 *
 * @example
 *
 * ```ts
 * import { BOX_TYPE_MDAT, BOX_TYPE_MOOF, Mp4BoxParser } from "homebridge-plugin-utils";
 *
 * const parser = new Mp4BoxParser();
 *
 * for(const box of parser.consume(chunk)) {
 *
 *   if(box.type === BOX_TYPE_MDAT) {
 *
 *     // We have just received a complete mdat box.
 *   }
 * }
 *
 * // A parser that materializes fragment headers of a plausible size and passes every other box over, media included.
 * const headers = new Mp4BoxParser({ select: (type, size) => (type === BOX_TYPE_MOOF) && (size <= 65536) });
 * ```
 *
 * @see Mp4SegmentAssembler
 *
 * @category FFmpeg
 */
export class Mp4BoxParser {

  // The caller's choice of which boxes to materialize, or `undefined` when every box is yielded.
  readonly #select: Mp4BoxParserInit["select"];

  // Where the parser stands between chunks. `consume` replaces it whole, and only once its walk has reached the point the new state describes, so the state advances
  // as the caller exhausts the iterable and an iteration abandoned partway leaves it untouched.
  #state: ParserState = BETWEEN_BOXES;

  /**
   * Create a box parser.
   *
   * @param init - Optional init options. See {@link Mp4BoxParserInit}.
   */
  public constructor(init: Mp4BoxParserInit = {}) {

    this.#select = init.select;
  }

  /**
   * Feed the parser a new byte chunk and yield every complete box now available.
   *
   * The iterable is single-pass: consume it with a `for...of` loop (or spread into an array) before the next call to `consume`. A whole box is a zero-copy subarray
   * view over the input chunk; copy with `Buffer.from()` if you intend to hold a box past the upstream chunk's lifetime.
   *
   * A box split across chunks is held as a list of its pieces, each a view over the chunk that carried it rather than a copy, and joined once, when its last piece
   * arrives. Every box after it in the same chunk is again a view over that chunk. A box `select` refuses is passed over by counting its bytes, however many chunks it
   * spans, and is neither held nor yielded.
   *
   * The parser's state advances as the caller exhausts the iterable. An iterable abandoned partway leaves the parser where this call found it, so feeding the same
   * chunk again yields its boxes again.
   *
   * @param chunk - A contiguous slice of box-stream bytes from the source.
   *
   * @returns An iterable of every box contained in (or completed by) this chunk, in stream order.
   */
  public *consume(chunk: Buffer): Iterable<Mp4Box> {

    let state = this.#state;
    let offset = 0;

    // A header the previous chunks left incomplete is read first, from the held pieces and the head of this chunk. Its bytes are copied out rather than joined, so the
    // box's one join still lies ahead, when its last piece arrives.
    if(state.kind === "header") {

      if((state.held + chunk.length) < BOX_HEADER_SIZE) {

        this.#state = { held: state.held + chunk.length, kind: "header", pieces: [ ...state.pieces, chunk ] };

        return;
      }

      const header = Buffer.alloc(BOX_HEADER_SIZE);
      let filled = 0;

      for(const piece of state.pieces) {

        filled += piece.copy(header, filled);
      }

      chunk.copy(header, filled, 0, BOX_HEADER_SIZE - filled);

      const size = header.readUInt32BE(0);

      // A size under the header size resets the parser, as it does for a header read whole from a chunk below.
      if(size < BOX_HEADER_SIZE) {

        this.#state = BETWEEN_BOXES;

        return;
      }

      const type = header.readUInt32BE(4);

      // The held bytes are the start of this box, so a refused box has that many fewer still to pass over.
      state = this.#refuses(type, size) ? { kind: "passing", remaining: size - state.held } : { held: state.held, kind: "box", pieces: state.pieces, size, type };
    }

    // A box the previous chunks left incomplete takes the head of this chunk, and its pieces are joined here, once, when its last piece arrives. A refused box being
    // passed over takes the head of this chunk the same way, counted and dropped.
    if(state.kind === "box") {

      const needed = state.size - state.held;

      if(needed > chunk.length) {

        this.#state = { ...state, held: state.held + chunk.length, pieces: [ ...state.pieces, chunk ] };

        return;
      }

      offset = needed;

      yield { bytes: Buffer.concat([ ...state.pieces, chunk.subarray(0, needed) ], state.size), type: state.type };
    } else if(state.kind === "passing") {

      if(state.remaining > chunk.length) {

        this.#state = { kind: "passing", remaining: state.remaining - chunk.length };

        return;
      }

      offset = state.remaining;
    }

    // Walk boxes by reading each header: 4 bytes size (big-endian) + 4 bytes type. The 32-bit type code is surfaced directly so consumers can compare against the
    // exported BOX_TYPE_* constants without re-encoding a 4-character ASCII tag on every box.
    while((offset + BOX_HEADER_SIZE) <= chunk.length) {

      const size = chunk.readUInt32BE(offset);

      // Size must be at least the header size. Smaller values indicate corruption, a misaligned feed, or an unsupported extended-size box (size === 1 signals a 64-bit
      // size field that we do not handle). In every case the parser cannot make further progress - reset every held piece and any count of bytes still to pass
      // over, so we do not busy-loop on the same bad byte on every subsequent chunk.
      if(size < BOX_HEADER_SIZE) {

        this.#state = BETWEEN_BOXES;

        return;
      }

      const end = offset + size;
      const type = chunk.readUInt32BE(offset + 4);

      // A refused box is passed over by counting its bytes, here when the chunk holds all of it and across the chunks to come when it does not.
      if(this.#refuses(type, size)) {

        if(end > chunk.length) {

          this.#state = { kind: "passing", remaining: end - chunk.length };

          return;
        }

        offset = end;

        continue;
      }

      // Not enough bytes for a complete box yet. Hold its first piece - including the header - for the next call.
      if(end > chunk.length) {

        this.#state = { held: chunk.length - offset, kind: "box", pieces: [chunk.subarray(offset)], size, type };

        return;
      }

      const bytes = chunk.subarray(offset, end);

      offset = end;

      yield { bytes, type };
    }

    // Hold the trailing bytes too few to carry a header, or nothing when the chunk ended on a box boundary.
    this.#state = (offset === chunk.length) ? BETWEEN_BOXES : { held: chunk.length - offset, kind: "header", pieces: [chunk.subarray(offset)] };
  }

  // Whether the caller's `select` refuses a box. A parser built without one refuses nothing.
  #refuses(type: number, size: number): boolean {

    return (this.#select !== undefined) && !this.#select(type, size);
  }
}
