/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/mp4-parser.test.ts: Unit tests for the Mp4BoxParser - byte-to-record parsing across chunk boundaries with one join per split box, type-code classification,
 * corruption handling and the reset it makes, the rule that state advances as the caller exhausts the iterable, and selecting the boxes the parser materializes.
 */
import { BOX_TYPE_FTYP, BOX_TYPE_MDAT, BOX_TYPE_MOOF, BOX_TYPE_MOOV, Mp4BoxParser } from "./mp4-parser.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { expectAt } from "../testing/index.ts";
import { makeBox } from "./fmp4-builders.ts";

describe("Mp4BoxParser - single-chunk parsing", () => {

  test("yields each box type as a 32-bit integer matching the exported BOX_TYPE_* constants", () => {

    const parser = new Mp4BoxParser();
    const stream = Buffer.concat([ makeBox("ftyp"), makeBox("moov"), makeBox("moof"), makeBox("mdat") ]);
    const boxes = Array.from(parser.consume(stream));

    assert.deepEqual(boxes.map((box) => box.type), [ BOX_TYPE_FTYP, BOX_TYPE_MOOV, BOX_TYPE_MOOF, BOX_TYPE_MDAT ]);
  });

  test("preserves payload bytes verbatim in Mp4Box.bytes", () => {

    const parser = new Mp4BoxParser();
    const payload = Buffer.from("deadbeef", "hex");
    const stream = makeBox("mdat", payload);
    const boxes = Array.from(parser.consume(stream));
    const box = expectAt(boxes, 0, "parsed box");

    assert.equal(box.bytes.length, stream.length, "emitted box must include header + payload");
    assert.deepEqual(Buffer.from(box.bytes), stream, "emitted bytes must match the original box verbatim");
  });

  test("handles multiple boxes in one chunk and yields them in stream order", () => {

    const parser = new Mp4BoxParser();
    const first = makeBox("moof", Buffer.from([0x01]));
    const second = makeBox("mdat", Buffer.from([ 0x02, 0x03 ]));
    const boxes = Array.from(parser.consume(Buffer.concat([ first, second ])));

    assert.equal(boxes.length, 2);
    assert.deepEqual(Buffer.from(expectAt(boxes, 0, "first box").bytes), first);
    assert.deepEqual(Buffer.from(expectAt(boxes, 1, "second box").bytes), second);
  });

  test("yields nothing when the chunk is too short to contain a box header", () => {

    const parser = new Mp4BoxParser();

    assert.deepEqual(Array.from(parser.consume(Buffer.from([ 0x00, 0x00 ]))), []);
  });

  test("refuses an assignment to a box's fields at compile time", () => {

    const parser = new Mp4BoxParser();
    const chunk = makeBox("moov", Buffer.from("abcd"));
    const boxes = Array.from(parser.consume(chunk));
    const box = expectAt(boxes, 0, "readonly box");

    assert.deepEqual(Buffer.from(box.bytes), chunk, "the box must carry the chunk's bytes verbatim");
    assert.equal(box.type, BOX_TYPE_MOOV, "the box must carry the type code its header encodes");

    // Type-level refusal only. `readonly` is erased at runtime, so the reads above run before the assignments below - each would land if the compiler admitted it.
    // The directives fail typecheck if any field of Mp4Box drops its modifier, so the contract is policed by `tsc --noEmit` rather than by the runner.
    // @ts-expect-error - bytes is readonly.
    box.bytes = Buffer.alloc(0);
    // @ts-expect-error - type is readonly.
    box.type = 0;
  });
});

describe("Mp4BoxParser - cross-chunk reassembly", () => {

  test("reassembles a box whose header is split across two chunks", () => {

    const parser = new Mp4BoxParser();
    const box = makeBox("mdat", Buffer.from("abcd"));

    // Split in the middle of the 8-byte header so the first chunk does not even carry a complete header. The second call must produce the full box.
    const first = Array.from(parser.consume(box.subarray(0, 4)));
    const second = Array.from(parser.consume(box.subarray(4)));

    assert.deepEqual(first, []);
    assert.equal(second.length, 1);
    assert.deepEqual(Buffer.from(expectAt(second, 0, "reassembled box").bytes), box);
  });

  test("reassembles a box whose payload is split across multiple chunks", () => {

    const parser = new Mp4BoxParser();
    const payload = Buffer.alloc(32, 0xAB);
    const box = makeBox("moof", payload);

    // Three-way split: complete header in the first chunk, half the payload in the second, the rest in the third. Only the third call should yield a complete box.
    const firstChunk = box.subarray(0, 10);
    const secondChunk = box.subarray(10, 20);
    const thirdChunk = box.subarray(20);

    assert.deepEqual(Array.from(parser.consume(firstChunk)), []);
    assert.deepEqual(Array.from(parser.consume(secondChunk)), []);

    const final = Array.from(parser.consume(thirdChunk));

    assert.equal(final.length, 1);
    assert.deepEqual(Buffer.from(expectAt(final, 0, "final box").bytes), box);
  });

  test("emits completed boxes and carries the trailing partial to the next call", () => {

    const parser = new Mp4BoxParser();
    const complete = makeBox("ftyp", Buffer.from("isomavc1"));
    const trailing = makeBox("moov", Buffer.from("partial-payload-data"));

    // First chunk: one complete box + the first few bytes of the next. The parser should emit the first box and hold the remainder.
    const partialTail = trailing.subarray(0, 5);
    const firstBoxes = Array.from(parser.consume(Buffer.concat([ complete, partialTail ])));

    assert.equal(firstBoxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(firstBoxes, 0, "completed box").bytes), complete);

    // Second chunk: the rest of the second box. The parser should now emit the trailing box in full.
    const secondBoxes = Array.from(parser.consume(trailing.subarray(5)));

    assert.equal(secondBoxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(secondBoxes, 0, "trailing box").bytes), trailing);
  });

  test("emits multiple boxes completed across a chunk boundary in a single call", () => {

    const parser = new Mp4BoxParser();
    const a = makeBox("moof", Buffer.from([0x11]));
    const b = makeBox("mdat", Buffer.from([ 0x22, 0x33 ]));
    const c = makeBox("moof", Buffer.from([0x44]));

    // First chunk carries `a` plus partial `b`. Second chunk carries the rest of `b` plus all of `c`. The second call should emit `b` and `c` together.
    const firstChunk = Buffer.concat([ a, b.subarray(0, 3) ]);
    const secondChunk = Buffer.concat([ b.subarray(3), c ]);

    const firstBoxes = Array.from(parser.consume(firstChunk));

    assert.equal(firstBoxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(firstBoxes, 0, "box a").bytes), a);

    const secondBoxes = Array.from(parser.consume(secondChunk));

    assert.equal(secondBoxes.length, 2);
    assert.deepEqual(Buffer.from(expectAt(secondBoxes, 0, "box b").bytes), b);
    assert.deepEqual(Buffer.from(expectAt(secondBoxes, 1, "box c").bytes), c);
  });
});

describe("Mp4BoxParser - corruption handling", () => {

  test("stops emitting and resets pending state when a size field is below the header size", () => {

    const parser = new Mp4BoxParser();
    const good = makeBox("moof", Buffer.from([ 0x01, 0x02 ]));

    // A second "box" whose declared size (4) is smaller than the 8-byte header. The parser should emit the good box, abort the bad one, and reset so subsequent good
    // input still works.
    const corrupt = Buffer.alloc(8);

    corrupt.writeUInt32BE(4, 0);
    corrupt.write("mdat", 4, 4, "ascii");

    const firstBoxes = Array.from(parser.consume(Buffer.concat([ good, corrupt ])));

    assert.equal(firstBoxes.length, 1, "well-formed box should emit before the parser aborts on the corrupt one");
    assert.deepEqual(Buffer.from(expectAt(firstBoxes, 0, "good box").bytes), good);

    // Recovery: feeding a fresh well-formed box after corruption should yield it normally. The parser's internal pending state was reset on the corruption abort.
    const recovery = makeBox("mdat", Buffer.from([0xFF]));
    const secondBoxes = Array.from(parser.consume(recovery));

    assert.equal(secondBoxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(secondBoxes, 0, "recovery box").bytes), recovery);
  });
});

// Split bytes into consecutive chunks of near-equal length, each a view over the bytes, so a row can feed a box across as many chunks as it needs.
function splitInto(bytes: Buffer, count: number): Buffer[] {

  const length = Math.ceil(bytes.length / count);

  return Array.from({ length: count }, (_, index) => bytes.subarray(index * length, (index + 1) * length));
}

// A box header whose declared size is under the header size, which resets the parser wherever it is read.
function corruptHeader(): Buffer {

  const header = Buffer.alloc(8);

  header.writeUInt32BE(4, 0);
  header.write("mdat", 4, 4, "ascii");

  return header;
}

// Assert that a yielded box is a view over the chunk that carried it, starting at the given offset, rather than a copy or a view over a join.
function assertViewOver(box: Buffer, chunk: Buffer, offset: number, label: string): void {

  assert.equal(box.buffer, chunk.buffer, label + " must share the chunk's memory");
  assert.equal(box.byteOffset, chunk.byteOffset + offset, label + " must start where it sits in the chunk");
}

describe("Mp4BoxParser - one join per split box", () => {

  test("a box fed in many chunks is joined once, when its last piece arrives", (t) => {

    const box = makeBox("mdat", Buffer.alloc(120, 0x5A));
    const chunks = splitInto(box, 10);
    const parser = new Mp4BoxParser();
    const concat = t.mock.method(Buffer, "concat");
    const boxes = chunks.flatMap((chunk) => Array.from(parser.consume(chunk)));

    assert.equal(concat.mock.callCount(), 1, "the box's pieces must be joined once, not once per chunk that arrives");
    assert.equal(boxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(boxes, 0, "joined box").bytes), box);
  });

  test("a header that arrives in pieces is read without a join of its own", (t) => {

    const box = makeBox("moof", Buffer.from("payload"));
    const parser = new Mp4BoxParser();
    const concat = t.mock.method(Buffer, "concat");

    // The header arrives in pieces too short to carry it, and the box completes in the chunk after them.
    assert.deepEqual(Array.from(parser.consume(box.subarray(0, 2))), []);
    assert.deepEqual(Array.from(parser.consume(box.subarray(2, 5))), []);

    const boxes = Array.from(parser.consume(box.subarray(5)));

    assert.equal(concat.mock.callCount(), 1, "reading a split header must not join, leaving the box's one join for its completion");
    assert.equal(boxes.length, 1);
    assert.deepEqual(Buffer.from(expectAt(boxes, 0, "box with a split header").bytes), box);
    assert.equal(expectAt(boxes, 0, "box with a split header").type, BOX_TYPE_MOOF);
  });

  test("whole boxes, and a box after a completed one, are views over their own chunk", () => {

    const first = makeBox("ftyp", Buffer.from("isomavc1"));
    const second = makeBox("moov", Buffer.from("movie"));
    const split = makeBox("moof", Buffer.alloc(24, 0x01));
    const after = makeBox("mdat", Buffer.alloc(6, 0x02));
    const parser = new Mp4BoxParser();
    const wholeChunk = Buffer.concat([ first, second ]);
    const wholeBoxes = Array.from(parser.consume(wholeChunk));

    assertViewOver(expectAt(wholeBoxes, 0, "first whole box").bytes, wholeChunk, 0, "the first whole box");
    assertViewOver(expectAt(wholeBoxes, 1, "second whole box").bytes, wholeChunk, first.length, "the second whole box");

    // The split box is joined when its last piece arrives, and the box after it in the same chunk is read from that chunk, not from the join.
    assert.deepEqual(Array.from(parser.consume(split.subarray(0, 12))), []);

    const closingChunk = Buffer.concat([ split.subarray(12), after ]);
    const closingBoxes = Array.from(parser.consume(closingChunk));

    assert.deepEqual(Buffer.from(expectAt(closingBoxes, 0, "joined box").bytes), split);
    assert.deepEqual(Buffer.from(expectAt(closingBoxes, 1, "box after the join").bytes), after);
    assertViewOver(expectAt(closingBoxes, 1, "box after the join").bytes, closingChunk, split.length - 12, "the box after the joined one");
  });
});

describe("Mp4BoxParser - exhaustion and reset", () => {

  test("a consumer that stops after the first box gets every box when it feeds the same chunk again", () => {

    const first = makeBox("moof", Buffer.alloc(16, 0x01));
    const second = makeBox("mdat", Buffer.alloc(4, 0x02));
    const third = makeBox("moof", Buffer.alloc(4, 0x03));
    const parser = new Mp4BoxParser();

    // The first box arrives split, so the chunk that completes it starts with the parser holding its pieces.
    assert.deepEqual(Array.from(parser.consume(first.subarray(0, 10))), []);

    const chunk = Buffer.concat([ first.subarray(10), second, third ]);
    const iterator = parser.consume(chunk)[Symbol.iterator]();
    const head = iterator.next();

    assert.ok(!head.done, "the first box must be yielded");
    assert.deepEqual(Buffer.from(head.value.bytes), first);

    // The consumer stops here, as a `break` after the first box would. State advances only as the iterable is exhausted, so the parser still holds the first box's
    // pieces and the same chunk yields every box again.
    iterator.return?.();

    assert.deepEqual(Array.from(parser.consume(chunk), (box) => Buffer.from(box.bytes)), [ first, second, third ]);
  });

  test("a reset while pieces of a split box are held leaves the next whole box reading clean", () => {

    const split = makeBox("moof", Buffer.alloc(20, 0x01));
    const next = makeBox("mdat", Buffer.alloc(6, 0x02));
    const parser = new Mp4BoxParser();

    assert.deepEqual(Array.from(parser.consume(split.subarray(0, 12))), []);

    // The chunk completes the held box and then carries a corrupt header, which resets the parser in a call that began holding the split box's pieces.
    const boxes = Array.from(parser.consume(Buffer.concat([ split.subarray(12), corruptHeader() ])));

    assert.deepEqual(boxes.map((box) => Buffer.from(box.bytes)), [split]);
    assert.deepEqual(Array.from(parser.consume(next), (box) => Buffer.from(box.bytes)), [next], "no held piece may survive the reset");
  });

  test("a split header that reads a size under the header size resets, and the next whole box reads clean", () => {

    const next = makeBox("mdat", Buffer.alloc(6, 0x02));
    const corrupt = corruptHeader();
    const parser = new Mp4BoxParser();

    assert.deepEqual(Array.from(parser.consume(corrupt.subarray(0, 3))), []);
    assert.deepEqual(Array.from(parser.consume(corrupt.subarray(3))), []);
    assert.deepEqual(Array.from(parser.consume(next), (box) => Buffer.from(box.bytes)), [next], "the held header's pieces may not survive the reset");
  });

  test("a reset while bytes are still to pass over leaves the next whole box reading clean", () => {

    const refused = makeBox("skip", Buffer.alloc(32, 0x0F));
    const next = makeBox("mdat", Buffer.alloc(4, 0x02));
    const parser = new Mp4BoxParser({ select: (type): boolean => type !== refused.readUInt32BE(4) });

    assert.deepEqual(Array.from(parser.consume(refused.subarray(0, 12))), []);

    // The chunk ends the refused box and then carries a corrupt header, which resets the parser in a call that began with the refused box's bytes still to pass over.
    assert.deepEqual(Array.from(parser.consume(Buffer.concat([ refused.subarray(12), corruptHeader() ]))), []);
    assert.deepEqual(Array.from(parser.consume(next), (box) => Buffer.from(box.bytes)), [next], "no count of bytes to pass over may survive the reset");
  });
});

describe("Mp4BoxParser - selecting the boxes it materializes", () => {

  test("select is handed each box's type and declared size, and only the boxes it accepts are yielded", () => {

    const ftyp = makeBox("ftyp", Buffer.from("isomavc1"));
    const moov = makeBox("moov", Buffer.from("movie"));
    const moof = makeBox("moof", Buffer.from([0x01]));
    const mdat = makeBox("mdat", Buffer.alloc(40, 0x02));
    const asked: [ number, number ][] = [];
    const parser = new Mp4BoxParser({ select: (type, size): boolean => {

      asked.push([ type, size ]);

      return type === BOX_TYPE_MOOF;
    } });

    const boxes = Array.from(parser.consume(Buffer.concat([ ftyp, moov, moof, mdat ])));

    assert.deepEqual(asked, [ [ BOX_TYPE_FTYP, ftyp.length ], [ BOX_TYPE_MOOV, moov.length ], [ BOX_TYPE_MOOF, moof.length ], [ BOX_TYPE_MDAT, mdat.length ] ]);
    assert.deepEqual(boxes.map((box) => Buffer.from(box.bytes)), [moof]);
  });

  test("a refused box spanning many chunks is passed over with no join, and the box after it reads clean", (t) => {

    const before = makeBox("moof", Buffer.from([0x01]));
    const refused = makeBox("mdat", Buffer.alloc(400, 0x02));
    const after = makeBox("moof", Buffer.from([0x03]));
    const asked: number[] = [];
    const parser = new Mp4BoxParser({ select: (type): boolean => {

      asked.push(type);

      return type === BOX_TYPE_MOOF;
    } });

    // The refused box opens in the first chunk behind an accepted one, runs through the chunks between, and ends in the last ahead of another accepted box.
    const pieces = splitInto(refused, 10);
    const chunks = [ Buffer.concat([ before, expectAt(pieces, 0, "first piece") ]), ...pieces.slice(1, 9), Buffer.concat([ expectAt(pieces, 9, "last piece"), after ]) ];
    const concat = t.mock.method(Buffer, "concat");
    const boxes = chunks.flatMap((chunk) => Array.from(parser.consume(chunk)));

    assert.equal(concat.mock.callCount(), 0, "a refused box must never be held, so nothing is joined");
    assert.deepEqual(asked, [ BOX_TYPE_MOOF, BOX_TYPE_MDAT, BOX_TYPE_MOOF ], "select is asked once per box, not once per chunk");
    assert.deepEqual(boxes.map((box) => Buffer.from(box.bytes)), [ before, after ]);
  });

  test("a refused box whose header arrives split is passed over from the held bytes on", () => {

    const refused = makeBox("mdat", Buffer.alloc(30, 0x02));
    const after = makeBox("moof", Buffer.from([0x03]));
    const parser = new Mp4BoxParser({ select: (type): boolean => type === BOX_TYPE_MOOF });

    // The held bytes are the start of the refused box, so only the rest of it is passed over and the accepted box after it starts exactly where it should.
    assert.deepEqual(Array.from(parser.consume(refused.subarray(0, 5))), []);
    assert.deepEqual(Array.from(parser.consume(Buffer.concat([ refused.subarray(5), after ])), (box) => Buffer.from(box.bytes)), [after]);
  });
});
