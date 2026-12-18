[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-transcode

# ffmpeg/fmp4-transcode

One FFmpeg process that decodes a plugin's fMP4 stream once and writes each output it asks for as HEVC and Opus fMP4, for HomeKit's newer camera form.

A plugin asks [planTranscode](fmp4-transcode-plan.md#plantranscode) whether its camera's stream needs converting and, when it does, builds an
[FfmpegTranscodeProcess](#ffmpegtranscodeprocess) over the stream's own initialization segment. It writes the stream's media segments to the process's `stdin` and reads each output from
`outputs`, a stream of segments it writes to HomeKit itself. HBPU calls nothing on HomeKit's side and sets no cap: how many outputs, at what size and bitrate, and on
what hardware are the plugin's to choose.

Each output carries the capture times its input stated. FFmpeg drops the input's capture-time boxes, so the process reads them on the way in, sets one anchor per
output, and writes a box in front of each segment it can date, as the plugin's input stated them. The module exports the contract a consumer depends on, the
production factory, and the process itself.

## FFmpeg

### FfmpegTranscodeProcess

FFmpeg process that transcodes a plugin's fMP4 stream into HEVC and Opus fMP4 outputs, decoding it once and writing each output its plan names, with the capture
times the input carries. It extends [FfmpegFMp4Process](record.md#abstract-ffmpegfmp4process), with an assembler for each output, and satisfies [TranscodeProcess](#transcodeprocess), whose documentation states
the input, capture-time and delay contract.

The process plans from its init's initialization segment through [planTranscode](fmp4-transcode-plan.md#plantranscode), exposes the plan as `plan`, and
throws a `TypeError` before spawning when the plan is null, not viable or not needed, so it has no do-nothing mode. It writes the initialization segment to FFmpeg
itself, first, and `stdin` is the writable the plugin writes media segments to; the process reads their boxes on the way through for the input's capture times. Each
output's segments are read as FFmpeg makes them, whether or not a reader holds the output, so an unread output never stalls FFmpeg and a late reader finds its output
anchored.

An output at a lower rate goes through FFmpeg's `fps` filter, and its capture times are within half an output frame plus half an input frame of when each shown
frame was taken, on an input whose frames come evenly spaced; an uneven start widens that by its unevenness, and no anchor makes such an output exact. A chunk
written to `stdin` is not changed afterwards, since the process holds the pieces of a box split across chunks until the box completes. An output runs behind its
input by how finely the plugin fragments its input, the input's probe, the encoder's own delay and the output's fragment duration.

The base's single-output views - `getInitSegment`, `segments`, `stream` and `bufferedSegments` - are not this class's surface: each throws a `TypeError` naming
`outputs`. The ending callbacks are asked by the base's rule, no output watchdog is armed unless the init asks for one, and disposal resolves once the child has
exited and every output's reading and the input writable have unwound.

#### Example

```ts
const plan = planTranscode({ description: describeInitSegment(initSegment), inputFps: 30, support: ffmpegOptions.transcodingSupport, targets });

if(plan?.needed && plan.viable) {

  await using proc = new FfmpegTranscodeProcess(ffmpegOptions, { initSegment, inputFps: 30, signal: session.signal, targets });

  const writer = new BackpressureWriter(() => proc.stdin, { signal: proc.signal });

  // Write each media segment from the camera through `writer`, and read each output.
  for await(const segment of proc.outputs[0]?.stream() ?? []) {

    // Write the segment to HomeKit.
  }
}
```

#### See

 - FfmpegFMp4Process
 - TranscodeProcess

#### Extends

- [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process)

#### Implements

- [`TranscodeProcess`](#transcodeprocess)

#### Constructors

##### Constructor

```ts
new FfmpegTranscodeProcess(options, init): FfmpegTranscodeProcess;
```

Construct and spawn a new transcoding process.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `options` | [`FfmpegOptions`](options.md#ffmpegoptions) | Shared [FfmpegOptions](options.md#ffmpegoptions) configuration (codec support, logger, debug flag, name). |
| `init` | [`FfmpegTranscodeInit`](#ffmpegtranscodeinit) | Init options. See [FfmpegTranscodeInit](#ffmpegtranscodeinit). |

###### Returns

[`FfmpegTranscodeProcess`](#ffmpegtranscodeprocess)

###### Throws

`TypeError` before spawning when the source has no video track, when an output's video must be encoded and the host has no HEVC encoder, or when nothing
        needs encoding.

###### Overrides

`FfmpegFMp4Process.constructor`

#### Properties

| Property | Modifier | Type | Description | Overrides | Inherited from |
| ------ | ------ | ------ | ------ | ------ | ------ |
| <a id="exited"></a> `exited` | `public readonly` | [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<[`FfmpegProcessExitInfo`](process.md#ffmpegprocessexitinfo)\> | Resolves with the child's exit code and signal once the process terminates. Rejects with `this.signal.reason` only when the child never started (e.g., the FFmpeg binary could not be located); in every other case it resolves with the actual exit information, even when the abort reason is `"failed"`. | - | [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`exited`](record.md#exited) |
| <a id="outputs"></a> `outputs` | `public readonly` | readonly [`TranscodeOutput`](#transcodeoutput)[] | The process's outputs, one per target, in the order of the targets. | - | - |
| <a id="plan"></a> `plan` | `public readonly` | [`TranscodePlan`](fmp4-transcode-plan.md#transcodeplan) | The plan the process carries out. | - | - |
| <a id="ready"></a> `ready` | `public readonly` | [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`void`\> | Resolves when FFmpeg has produced its first stderr byte - the earliest point at which we can reliably say the child is running. Rejects with `this.signal.reason` when the process aborts before becoming ready (external abort, spawn failure, startup timeout, early natural exit). | - | [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`ready`](record.md#ready) |
| <a id="signal"></a> `signal` | `public readonly` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | The composed abort signal representing this process's lifetime. Aborts exactly once when the child exits, the parent signal fires, or `abort()` is called; the reason encoded on `signal.reason` names the cause (see [HbpuAbortReason](../util.md#hbpuabortreason)). Subclasses and external callers attach `"abort"` listeners to this signal when they need scope-bound teardown hooks of their own. | - | [`TranscodeProcess`](#transcodeprocess).[`signal`](#signal-2) [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`signal`](record.md#signal) |
| <a id="stderr"></a> `stderr` | `public readonly` | [`Readable`](https://nodejs.org/api/stream.html#class-streamreadable) | Readable standard error stream. Primarily useful to callers who want to observe stderr in addition to the accumulated [FfmpegProcess.stderrLog](process.md#stderrlog); most callers should prefer `stderrLog` since the class already buffers lines for them. | - | [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`stderr`](record.md#stderr) |
| <a id="stdin"></a> `stdin` | `public readonly` | [`Writable`](https://nodejs.org/api/stream.html#class-streamwritable) | The writable the source's media segments are written to. It forwards each chunk to FFmpeg's standard input, which the class reaches through `_stdin`. | [`TranscodeProcess`](#transcodeprocess).[`stdin`](#stdin-1) [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`stdin`](record.md#stdin) | - |
| <a id="stdout"></a> `stdout` | `public readonly` | `never` | stdout is consumed internally by the first output's assembler. The public type is narrowed to `never` so TypeScript callers cannot accidentally attach a concurrent reader. | - | [`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`stdout`](record.md#stdout) |

#### Accessors

##### aborted

###### Get Signature

```ts
get aborted(): boolean;
```

`true` once `this.signal` has aborted. Derived from the signal; no independent state.

###### Returns

`boolean`

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`aborted`](record.md#aborted)

##### bufferedSegments

###### Get Signature

```ts
get bufferedSegments(): number;
```

Not this class's surface: each output is read through `outputs`.

###### Throws

`TypeError` naming `outputs`.

###### Returns

`number`

###### Overrides

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`bufferedSegments`](record.md#bufferedsegments)

##### commandLine

###### Get Signature

```ts
get commandLine(): readonly string[];
```

The composed FFmpeg argument vector this process was spawned with, readable from construction onward. The array is the frozen copy the class itself holds, returned
as a readonly view: callers read the exact vector the child received rather than recovering it from the construction log line.

###### Returns

readonly `string`[]

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`commandLine`](record.md#commandline)

##### hasError

###### Get Signature

```ts
get hasError(): boolean;
```

`true` when the abort reason was `HbpuAbortError("failed")`. Covers spawn failures and non-zero natural exits. Derived from `this.signal.reason`; no stored flag.
The value is final by the time any listener on `this.signal` runs, so a consumer's abort handler can read it synchronously rather than waiting on `exited`.

###### Returns

`boolean`

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`hasError`](record.md#haserror)

##### isTimedOut

###### Get Signature

```ts
get isTimedOut(): boolean;
```

`true` when the abort reason indicates a timeout. Matches both the canonical `HbpuAbortError("timeout")` and the platform `TimeoutError` emitted by
`AbortSignal.timeout()`. The branching lives in [isTimeoutReason](../util.md#istimeoutreason) so this getter stays a one-line delegation and every resource class in the library
shares one definition of "timeout."

###### Returns

`boolean`

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`isTimedOut`](record.md#istimedout)

##### stderrLog

###### Get Signature

```ts
get stderrLog(): readonly string[];
```

The accumulated stderr lines this process has produced, preserved across teardown for post-mortem inspection. The array is returned as a readonly view to make the
intent explicit: callers read from it, they do not mutate it.

###### Returns

readonly `string`[]

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`stderrLog`](record.md#stderrlog)

#### Methods

##### \[asyncDispose\]()

```ts
[asyncDispose](): Promise<void>;
```

`AsyncDisposable` implementation. Aborts the process (defaulting to `"shutdown"`) and resolves once the child has exited and every output's reading and the input
writable have unwound.

###### Returns

[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`void`\>

A promise that resolves once the process has fully unwound.

###### Implementation of

`TranscodeProcess.[asyncDispose]`

###### Overrides

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`[asyncDispose]`](record.md#asyncdispose)

##### abort()

```ts
abort(reason?): void;
```

Abort the process and tear it down. Defaults to `HbpuAbortError("shutdown")` when no reason is supplied; explicit reasons pass through unchanged.

Safe to call more than once: subsequent calls are no-ops because the underlying signal only aborts once. Calling `abort()` after natural exit is also safe for the
same reason.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `reason?` | `unknown` | Optional abort reason. Typically an [HbpuAbortError](../util.md#hbpuaborterror); platform errors (`TimeoutError`, `AbortError`) also interoperate by convention. |

###### Returns

`void`

###### Inherited from

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`abort`](record.md#abort)

##### getInitSegment()

```ts
getInitSegment(): Promise<Buffer<ArrayBufferLike>>;
```

Not this class's surface: each output is read through `outputs`.

###### Returns

[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`Buffer`\<`ArrayBufferLike`\>\>

###### Throws

`TypeError` naming `outputs`.

###### Overrides

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`getInitSegment`](record.md#getinitsegment)

##### segments()

```ts
segments(): AsyncGenerator<Buffer<ArrayBufferLike>>;
```

Not this class's surface: each output is read through `outputs`.

###### Returns

`AsyncGenerator`\<`Buffer`\<`ArrayBufferLike`\>\>

###### Throws

`TypeError` naming `outputs`.

###### Overrides

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`segments`](record.md#segments)

##### stream()

```ts
stream(): AsyncGenerator<Mp4Segment>;
```

Not this class's surface: each output is read through `outputs`.

###### Returns

`AsyncGenerator`\<[`Mp4Segment`](mp4-assembler.md#mp4segment)\>

###### Throws

`TypeError` naming `outputs`.

###### Overrides

[`FfmpegFMp4Process`](record.md#abstract-ffmpegfmp4process).[`stream`](record.md#stream)

***

### FfmpegTranscodeInit

Construction-time options for [FfmpegTranscodeProcess](#ffmpegtranscodeprocess).

#### Remarks

Supplying `args` (inherited from [FfmpegProcessInit](process.md#ffmpegprocessinit)) replaces the auto-built command line entirely, as it does for the other fMP4 processes. The plan
is still read from `initSegment` and `targets`, and the process still opens one output for each target.

#### See

 - FfmpegProcessInit
 - TranscodeTarget

#### Extends

- [`FfmpegProcessInit`](process.md#ffmpegprocessinit)

#### Properties

| Property | Type | Description | Inherited from |
| ------ | ------ | ------ | ------ |
| <a id="args"></a> `args?` | `string`[] | Optional. FFmpeg command-line arguments. Defaults to an empty array. | [`FfmpegProcessInit`](process.md#ffmpegprocessinit).[`args`](process.md#args) |
| <a id="fragmentduration"></a> `fragmentDuration?` | `number` | Optional. The duration of each output fragment, in milliseconds, which is also how long a segment waits to be complete before it is handed on. Defaults to `100`. | - |
| <a id="hardwaredecoding"></a> `hardwareDecoding?` | `boolean` | Optional. If `false`, the source is decoded in software. Otherwise it resolves as [HevcPipelineOptions.hardwareDecoding](options.md#hardwaredecoding-1) does. | - |
| <a id="hardwaretranscoding"></a> `hardwareTranscoding?` | `boolean` | Optional. If `false`, every encoded output is encoded in software with libx265. Otherwise it resolves as [HevcPipelineOptions.hardwareTranscoding](options.md#hardwaretranscoding-1) does. | - |
| <a id="initsegment"></a> `initSegment` | `Buffer` | The source's own initialization segment, which the process writes to FFmpeg first and plans from. | - |
| <a id="inputfps"></a> `inputFps` | `number` | The source's frame rate, in frames per second. | - |
| <a id="onfailed"></a> `onFailed?` | (`ending`) => [`FfmpegEndingVerdict`](process-ending.md#ffmpegendingverdict) | Optional. Asked when the process fails: an exit other than with code 0, a spawn failure, or a `"failed"` reason handed in through `abort()` or the parent signal. A failed process that asked for its decoded frames on the GPU and read its hardware decoder's refusal ends at debug ahead of this callback, which it does not ask. On `"handled"` the process logs nothing more for the failure; on `"default"` it logs its summary, its command line and every stderr line at error. | [`FfmpegProcessInit`](process.md#ffmpegprocessinit).[`onFailed`](process.md#onfailed) |
| <a id="ontimeout"></a> `onTimeout?` | (`ending`) => [`FfmpegEndingVerdict`](process-ending.md#ffmpegendingverdict) | Optional. Asked when the process ends with `HbpuAbortError("timeout")` alone, whether a watchdog or the code that aborted the process raised it, and never for a platform `TimeoutError`, which ends at debug. On `"handled"` the process logs nothing more for the timeout; on `"default"` it logs one warning. | [`FfmpegProcessInit`](process.md#ffmpegprocessinit).[`onTimeout`](process.md#ontimeout) |
| <a id="segmenttimeout"></a> `segmentTimeout?` | `number` | Optional. A watchdog window, in milliseconds, armed on every output: an output that makes no media segment within it ends the process with `HbpuAbortError("timeout")`, so a caller sizes it to its slowest output. No watchdog is armed when it is omitted. | - |
| <a id="signal-1"></a> `signal?` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | Optional. Parent [AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) to compose with the process's internal controller. When the parent aborts, the process tears down. | [`FfmpegProcessInit`](process.md#ffmpegprocessinit).[`signal`](process.md#signal-1) |
| <a id="startuptimeout"></a> `startupTimeout?` | `number` | Optional. If FFmpeg does not produce stderr output within this many milliseconds, the process is aborted with `HbpuAbortError("timeout")`. The window is armed on the options' clock, so a consumer's virtual clock drives it. | [`FfmpegProcessInit`](process.md#ffmpegprocessinit).[`startupTimeout`](process.md#startuptimeout) |
| <a id="targets"></a> `targets` | readonly [`TranscodeTarget`](fmp4-transcode-plan.md#transcodetarget)[] | The outputs to write, one or more, in order: the first to standard output and each one after it to a further pipe. | - |
| <a id="verbose"></a> `verbose?` | `boolean` | Optional. When `true`, FFmpeg is invoked with verbose logging (`-loglevel level+verbose`) regardless of the global `codecSupport.verbose` flag. Defaults to `false`. | - |

***

### TranscodeOutput

One output of a transcoding process.

#### Methods

##### stream()

```ts
stream(init?): AsyncGenerator<Mp4Segment>;
```

Attach a reader to the output, at this call, and answer its stream: the output's initialization segment, then its media segments as they are made, each a kind-tagged
[Mp4Segment](mp4-assembler.md#mp4segment), a dated media segment carrying its capture-time box in front of its fragment.

One reader at a time holds an output. While none does, the output keeps its initialization segment and drops its media, so an output nobody reads costs no memory
and FFmpeg is never stalled. A reader that attaches later is handed the initialization segment and then media from the next segment on, which need not open on a
keyframe, so a plugin that needs one skips to it. A reader slower than FFmpeg queues without bound and never holds back another output. The stream ends when its
signal aborts or the process ends, handing over what it had queued first, or when it is returned, thrown into or disposed, whether or not it has been read,
dropping what it had queued. However it ends, the reader lets go of the output and the output takes a new reader, and a reader that attaches after the end is
handed the kept initialization segment and then ends. A return or a throw that arrives while a read is pending waits for that read, as any async generator's
does, so the signal is how a reader waiting on a segment is ended at once.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `init?` | \{ `signal?`: [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal); \} | Optional init options. |
| `init.signal?` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | Ends this reader's stream, and nothing else, when it aborts. |

###### Returns

`AsyncGenerator`\<[`Mp4Segment`](mp4-assembler.md#mp4segment)\>

The reader's stream.

###### Throws

`TypeError` when another reader holds the output.

***

### TranscodeProcess

The minimal surface a consumer reads off a transcoding process: the product half of the transcoding dependency-inversion boundary, so a test can substitute a
double without bringing FFmpeg into the consumer's dependency graph. The interface is type-only, so importing it costs a consumer nothing at runtime.

**Input.** The consumer writes the source's media segments to `stdin`, under its own backpressure writer, after the process has written the source's
initialization segment itself. Each chunk reaches FFmpeg unchanged and in order, and a chunk written is not changed afterwards, as is true of any stream FFmpeg
reads. The input begins at a keyframe before which no frame presents, and stays one timeline: a reconnect of the source is a new process.

**Capture times.** Each output carries the capture times its input stated, in the input's own capture-time boxes, as a box in front of each media segment it can
date. A copied output, and an encoded output at the input's rate, are dated within a tick of each timescale. An output at a lower rate goes through FFmpeg's `fps`
filter, and its capture times are within half an output frame plus half an input frame of when each shown frame was taken, on an input whose frames come evenly
spaced. An uneven start widens that by its unevenness, and a frame the filter repeats, because the next came late, is dated by its slot: no anchor makes such an
output exact. No box is written in front of a segment without video, of the segment that opens with an output's first video sample, of a segment before its
output can be anchored, or of any segment of a source that states no capture time. When the input's capture times stop, later segments are dated from the newest
one held. An input the process cannot date safely, one with a frame that presents before its first in decode order or whose samples it cannot place, dates no
output at all, and the process says why in one warning once the input has stated a capture time. An input whose boxes the process cannot read still reaches FFmpeg
unchanged, every chunk of it, and from then on the process reads none of it and dates no output, saying so at once in one warning that carries the error. An
output the process cannot read is handed on as FFmpeg made it, and no output is dated from then on, with the same one warning.

**Delay.** An output runs behind its input by the sum of how finely the plugin fragments what it writes, since FFmpeg cannot read a frame until the fragment
holding it is whole; the input's probe, which the process holds to the stream's opening packets; the encoder's own delay, small for a hardware encoder and
larger for libx265, whose lookahead and frame threads trade delay for quality; and the output's fragment duration, since a segment is handed on once it is complete.
A plugin that wants the least delay writes its input in the smallest fragments it has.

#### See

 - FfmpegTranscodeProcess
 - TranscodeProcessFactory

#### Extends

- [`AsyncDisposable`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Symbol/asyncDispose)

#### Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="outputs-1"></a> `outputs` | `readonly` | readonly [`TranscodeOutput`](#transcodeoutput)[] | The process's outputs, one per target, in the order of the targets. |
| <a id="plan-1"></a> `plan` | `readonly` | [`TranscodePlan`](fmp4-transcode-plan.md#transcodeplan) | The plan the process carries out, as [planTranscode](fmp4-transcode-plan.md#plantranscode) answered it for the process's source and targets. |
| <a id="signal-2"></a> `signal` | `readonly` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | The abort signal representing the process's lifetime. Aborts exactly once; the reason on `signal.reason` names the cause. |
| <a id="stdin-1"></a> `stdin` | `readonly` | [`Writable`](https://nodejs.org/api/stream.html#class-streamwritable) | The writable the source's media segments are written to. Its end ends FFmpeg's input, so FFmpeg writes what it holds and exits on its own. |

***

### TranscodeProcessFactory

The creational half of the transcoding dependency-inversion boundary: build a [TranscodeProcess](#transcodeprocess) from the shared options and the transcoding init. The
production factory is [transcodeProcessFactory](#transcodeprocessfactory-1), whose `create` is exactly the [FfmpegTranscodeProcess](#ffmpegtranscodeprocess) constructor call.

#### See

 - transcodeProcessFactory
 - TranscodeProcess

#### Methods

##### create()

```ts
create(options, init): TranscodeProcess;
```

Construct a transcoding process for the supplied options and init.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `options` | [`FfmpegOptions`](options.md#ffmpegoptions) | Shared [FfmpegOptions](options.md#ffmpegoptions) configuration (codec support, logger, debug flag, name). |
| `init` | [`FfmpegTranscodeInit`](#ffmpegtranscodeinit) | Transcoding init options. See [FfmpegTranscodeInit](#ffmpegtranscodeinit). |

###### Returns

[`TranscodeProcess`](#transcodeprocess)

A new [TranscodeProcess](#transcodeprocess).

***

### transcodeProcessFactory

```ts
const transcodeProcessFactory: TranscodeProcessFactory;
```

The production [TranscodeProcessFactory](#transcodeprocessfactory): builds the concrete FFmpeg-backed transcoding process. A consumer holds this typed as the abstraction; a test
substitutes a double's factory. `create` is exactly the [FfmpegTranscodeProcess](#ffmpegtranscodeprocess) constructor call.

#### See

TranscodeProcessFactory
