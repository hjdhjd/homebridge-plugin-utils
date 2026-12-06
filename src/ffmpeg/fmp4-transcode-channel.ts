/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-channel.ts: One transcoding output's hand-off to its reader, the rule the transcoding process and its double share.
 */

/**
 * The hand-off of one transcoding output to its reader, as `TranscodeOutputChannel` makes it.
 *
 * The transcoding process and its test double each import this module by value, so the double's outputs hand their segments to readers by the rule the real
 * outputs follow rather than a copy of it, and loading the double loads no child process.
 *
 * Each export is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
 *
 * @module
 */
import { composeSignals, onAbort } from "../util.ts";
import { AsyncQueue } from "../async-queue.ts";
import type { Mp4Segment } from "./mp4-assembler.ts";

/**
 * One transcoding output's hand-off to its reader, the rule the transcoding process and its double share. The output's producer delivers its initialization segment
 * and each media segment as it is made, and ends the output once nothing more will come.
 *
 * One reader at a time holds an output, attached at the call to {@link TranscodeOutputChannel.stream} rather than at its first pull, so nothing made between the call
 * and the pull is lost. While no reader holds it, the output keeps its initialization segment and drops its media, so an output nobody reads costs no memory and never
 * holds back its producer. A reader that attaches later is handed the kept initialization segment and then media from the next segment on, and a reader slower than
 * the producer queues without bound and never holds back another output. A reader's stream ends when its signal aborts or the output ends, handing over what it had
 * queued first, or when it is returned, thrown into or disposed, pulled or not, dropping what it had queued. However it ends, the reader lets go of the output and
 * a new reader may attach, and a reader that attaches after the end is handed the kept initialization segment and then ends.
 *
 * @category FFmpeg
 *
 * @internal
 */
export class TranscodeOutputChannel {

  // Aborted once the output's producer will deliver nothing more, which ends every reader's stream.
  readonly #ended = new AbortController();

  // The output's initialization segment, kept from its delivery for every reader that attaches after it.
  #init: Mp4Segment | undefined;

  // The class the output belongs to, which a refusal names.
  readonly #owner: string;

  // The queue of the reader that holds the output, or `undefined` while none does.
  #reader: AsyncQueue<Mp4Segment> | undefined;

  /**
   * Create an output channel.
   *
   * @param owner - The class the output belongs to, which a refused second reader's error names.
   */
  public constructor(owner: string) {

    this.#owner = owner;
  }

  /**
   * `true` once the output has ended.
   */
  public get ended(): boolean {

    return this.#ended.signal.aborted;
  }

  /**
   * Hand the reader holding the output a segment, keeping an initialization segment for any reader that attaches later and dropping media no reader holds.
   *
   * @param segment - The segment the output's producer made.
   */
  public deliver(segment: Mp4Segment): void {

    if(segment.kind === "init") {

      this.#init = segment;
    }

    this.#reader?.push(segment);
  }

  /**
   * End the output: every reader's stream hands over what it had queued and ends, and a reader that attaches afterwards is handed the kept initialization segment and
   * then ends. Safe to call more than once.
   */
  public end(): void {

    this.#ended.abort();
  }

  /**
   * Attach a reader to the output, at this call, and answer its stream.
   *
   * @param init        - Optional init options.
   * @param init.signal - Ends this reader's stream, and nothing else, when it aborts.
   *
   * @returns The reader's stream: the output's initialization segment, then its media segments as they are made.
   *
   * @throws `TypeError` when another reader holds the output.
   */
  public stream({ signal }: { signal?: AbortSignal } = {}): AsyncGenerator<Mp4Segment> {

    if(this.#reader) {

      throw new TypeError(this.#owner + ": a reader already holds this output, so a second cannot read it until the first one's stream ends.");
    }

    const queue = new AsyncQueue<Mp4Segment>();

    if(this.#init) {

      queue.push(this.#init);
    }

    this.#reader = queue;

    // A reader lets go of the output only while it still holds it, so a reader that ends after a new one has attached leaves the new one holding it.
    return new OutputReader({

      letGo: (): void => {

        if(this.#reader === queue) {

          this.#reader = undefined;
        }
      },
      lifetime: composeSignals(this.#ended.signal, signal),
      queue
    });
  }
}

// What a reader is made from: how it lets go of the output, its lifetime, and its queue.
interface OutputReaderInit {

  letGo: () => void;
  lifetime: AbortSignal;
  queue: AsyncQueue<Mp4Segment>;
}

/* One reader's stream over an output, the object TranscodeOutputChannel.stream hands back. A reader is attached and not yet pulled, pulling, or ended, and every way
 * its stream ends reaches one release, which removes the reader's listener on its lifetime and lets go of the output. The lifetime ending reaches it through that
 * listener, from any state, and the stream then hands over what it had queued. Its return(), its throw() and its disposal reach it through the generator's own body
 * once the stream is pulled, but a generator returned or thrown into before its first pull never runs its body, so for a stream not yet pulled this object releases
 * first and then hands the call on, and nothing the queue held is ever handed over. The release is safe to repeat. Once the stream is pulled every call is the
 * generator's own, so a return() or throw() that arrives while a pull is pending waits for that pull, as any async generator's does, and releases when it runs.
 */
class OutputReader implements AsyncGenerator<Mp4Segment> {

  // Lets go of the output, while this reader still holds it.
  readonly #letGo: () => void;

  // The reader's one listener, on its lifetime. It is unset only while the constructor registers it against a lifetime that has already ended, whose release runs
  // during the registration.
  readonly #listener: Disposable | undefined;

  // Set by the first pull, from which the generator's own body releases the reader however its stream ends.
  #pulled = false;

  // The reader's stream: everything its queue holds, until its lifetime ends and the queue is empty.
  readonly #stream: AsyncGenerator<Mp4Segment>;

  public constructor({ letGo, lifetime, queue }: OutputReaderInit) {

    this.#letGo = letGo;
    this.#stream = this.#read(queue.drain(lifetime));
    this.#listener = onAbort(lifetime, () => this.#release());
  }

  public async next(): Promise<IteratorResult<Mp4Segment>> {

    this.#pulled = true;

    return this.#stream.next();
  }

  public async return(value?: unknown): Promise<IteratorResult<Mp4Segment>> {

    if(!this.#pulled) {

      this.#release();
    }

    return this.#stream.return(value);
  }

  public async throw(error: unknown): Promise<IteratorResult<Mp4Segment>> {

    if(!this.#pulled) {

      this.#release();
    }

    return this.#stream.throw(error);
  }

  public [Symbol.asyncIterator](): this {

    return this;
  }

  public async [Symbol.asyncDispose](): Promise<void> {

    await this.return();
  }

  // Remove the reader's listener on its lifetime and let go of the output. Safe to repeat.
  #release(): void {

    this.#listener?.[Symbol.dispose]();
    this.#letGo();
  }

  // The queue's drain, releasing the reader once it ends, however it ends.
  async *#read(drain: AsyncGenerator<Mp4Segment>): AsyncGenerator<Mp4Segment> {

    try {

      yield* drain;
    } finally {

      this.#release();
    }
  }
}
