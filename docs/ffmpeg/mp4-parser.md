[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/mp4-parser

# ffmpeg/mp4-parser

Pure stateful byte-to-record parser for ISO BMFF (fMP4) box streams.

This module ships the streaming counterpart to the one-shot readers in [fmp4](fmp4.md), each of which answers a question about a complete Buffer.
[Mp4BoxParser](#mp4boxparser) solves a different problem: incrementally consuming an unbounded byte stream (typically FFmpeg stdout producing fMP4 fragments) and emitting
each complete box as it becomes available.

The parser is intentionally signal-free, event-free, and allocation-light. A whole box is handed out as a zero-copy `subarray` view over the chunk that carried it,
and a box split across chunks is held as a list of its pieces and joined once, when its last piece arrives, so a large box costs one copy however many chunks it
spans. A parser can also be told which boxes to materialize: one it refuses is passed over by counting its bytes, never held or yielded. Resource lifetime, async
consumption, and cancellation are not this class's job - those belong to the composing caller
(see [Mp4SegmentAssembler](mp4-assembler.md#mp4segmentassembler)).

## FFmpeg

### Mp4BoxParser

Pure stateful parser that converts a stream of ISO BMFF byte chunks into discrete [Mp4Box](#mp4box) records.

Feed each chunk from the byte source through [Mp4BoxParser.consume](#consume) and iterate the returned values for every complete box now available. Across calls the
parser carries only what an incomplete trailing box needs: the pieces of a box still arriving, held as a list it joins once when the box completes, or the count of
bytes still to pass over of a box it was told to refuse. Chunk boundaries in the middle of a box are handled transparently, and a single chunk may produce zero,
one, or many boxes depending on how the stream falls on chunk boundaries.

A parser built with a `select` predicate materializes only the boxes it accepts. The predicate is asked once per box, as soon as the box's header has been read,
with its type and declared size, and a box it refuses is passed over without being held or yielded. A caller that wants a few small boxes out of a stream of media
reads them this way without holding the media.

The class is intentionally signal-free and event-free. It performs one job, synchronously, and leaves resource lifecycle and async consumption to the composing
caller - typically [Mp4SegmentAssembler](mp4-assembler.md#mp4segmentassembler) for fMP4 streams driven by an FFmpeg process.

#### Remarks

**Trust boundary.** A parser built without `select` does not bound the size field it reads from the wire: a source that claims a multi-gigabyte box would
have the parser hold incoming chunks as pieces until the declared box completes. That is safe for trusted sources like FFmpeg stdout, where the size field reflects
the actual payload. A caller feeding an untrusted byte stream (user-uploaded media, network input from arbitrary peers) builds the parser with `select` and refuses
any box larger than its type can be. A refused box is passed over by counting its bytes, so it costs no memory however large it declares itself.

#### Example

```ts
import { BOX_TYPE_MDAT, BOX_TYPE_MOOF, Mp4BoxParser } from "homebridge-plugin-utils";

const parser = new Mp4BoxParser();

for(const box of parser.consume(chunk)) {

  if(box.type === BOX_TYPE_MDAT) {

    // We have just received a complete mdat box.
  }
}

// A parser that materializes fragment headers of a plausible size and passes every other box over, media included.
const headers = new Mp4BoxParser({ select: (type, size) => (type === BOX_TYPE_MOOF) && (size <= 65536) });
```

#### See

Mp4SegmentAssembler

#### Constructors

##### Constructor

```ts
new Mp4BoxParser(init?): Mp4BoxParser;
```

Create a box parser.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `init?` | [`Mp4BoxParserInit`](#mp4boxparserinit) | Optional init options. See [Mp4BoxParserInit](#mp4boxparserinit). |

###### Returns

[`Mp4BoxParser`](#mp4boxparser)

#### Methods

##### consume()

```ts
consume(chunk): Iterable<Mp4Box>;
```

Feed the parser a new byte chunk and yield every complete box now available.

The iterable is single-pass: consume it with a `for...of` loop (or spread into an array) before the next call to `consume`. A whole box is a zero-copy subarray
view over the input chunk; copy with `Buffer.from()` if you intend to hold a box past the upstream chunk's lifetime.

A box split across chunks is held as a list of its pieces, each a view over the chunk that carried it rather than a copy, and joined once, when its last piece
arrives. Every box after it in the same chunk is again a view over that chunk. A box `select` refuses is passed over by counting its bytes, however many chunks it
spans, and is neither held nor yielded.

The parser's state advances as the caller exhausts the iterable. An iterable abandoned partway leaves the parser where this call found it, so feeding the same
chunk again yields its boxes again.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `chunk` | `Buffer` | A contiguous slice of box-stream bytes from the source. |

###### Returns

`Iterable`\<[`Mp4Box`](#mp4box)\>

An iterable of every box contained in (or completed by) this chunk, in stream order.

***

### Mp4Box

A complete parsed ISO BMFF box emitted by [Mp4BoxParser](#mp4boxparser).

#### Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="bytes"></a> `bytes` | `readonly` | `Buffer` | The complete box bytes, including the 8-byte header. A whole box is a zero-copy subarray view over the chunk that carried it, and a box split across chunks is one buffer joined from its pieces; consumers that need to hold it past the iteration loop should copy with `Buffer.from()` if the upstream chunk lifetime is suspect. |
| <a id="type"></a> `type` | `readonly` | `number` | The box type encoded as a 32-bit big-endian integer. Compare against the `BOX_TYPE_*` constants exported from this module; numeric comparison avoids the per-box string allocation that an ASCII tag comparison would incur. |

***

### Mp4BoxParserInit

Construction-time options for [Mp4BoxParser](#mp4boxparser).

#### Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="select"></a> `select?` | (`type`, `size`) => `boolean` | Optional. Asked once for each box, as soon as its header has been read, with the box's 32-bit type code and its declared size in bytes, header included. A box it refuses is passed over by counting its bytes: it is never held or yielded, however many chunks it spans and however large it declares itself, so a caller reading bytes it does not trust refuses a box too large to be what it claims. Omitted, every box is yielded. |

***

### BOX\_TYPE\_FTYP

```ts
const BOX_TYPE_FTYP: 1718909296 = 0x66747970;
```

ISO BMFF box type code for the `ftyp` (file type) box, encoded as a 32-bit big-endian integer. Useful for branching on [Mp4Box.type](#type) without re-encoding
the 4-character ASCII tag on every comparison.

***

### BOX\_TYPE\_MDAT

```ts
const BOX_TYPE_MDAT: 1835295092 = 0x6D646174;
```

ISO BMFF box type code for the `mdat` (media data) box. The mdat box carries the sample payload for the preceding `moof` in an fMP4 fragment and is the end-of-segment
marker that [Mp4SegmentAssembler](mp4-assembler.md#mp4segmentassembler) watches for.

***

### BOX\_TYPE\_MOOF

```ts
const BOX_TYPE_MOOF: 1836019558 = 0x6D6F6F66;
```

ISO BMFF box type code for the `moof` (movie fragment) box. Marks the start of a new fMP4 media fragment; the first `moof` in a stream also marks the end of the
initialization segment.

***

### BOX\_TYPE\_MOOV

```ts
const BOX_TYPE_MOOV: 1836019574 = 0x6D6F6F76;
```

ISO BMFF box type code for the `moov` (movie) box. Part of the initialization segment that precedes the first `moof` in an fMP4 stream.
