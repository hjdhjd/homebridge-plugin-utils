[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-transcode-process-double

# ffmpeg/fmp4-transcode-process-double

An FFmpeg-free [TranscodeProcess](fmp4-transcode.md#transcodeprocess) test double.

A plugin that transcodes has its hard cases in timing rather than in bytes: a reader that attaches late, an output nobody reads, an abort while a reader waits, a
write after the process has ended. This module ships the double for those - a [TestTranscodeProcess](#testtranscodeprocess) a test drives one step at a time, resolving each output's
initialization segment, feeding it media and ending the process when the row says so, with no child process anywhere in sight - and a
[TestTranscodeProcessFactory](#testtranscodeprocessfactory) that builds one per `create` from the init the consumer passed.

The double plans through the same rule the real process plans through, so its `plan` and its refusals are the real process's answers, and its outputs hand their
segments to readers by the rule the real outputs follow. It yields what a test feeds it and writes no capture-time box of its own.

The drivers refuse a sequence no real process produces rather than modeling it: feeding an output media ahead of its initialization segment, resolving an output's
initialization segment twice, naming an output the process does not have, or driving a double whose lifetime has ended throws.

Signatures come from the process's own exported types, imported for their types alone, so a member here cannot drift from the contract it stands in for without the
compiler saying so.

## Testing

### TestTranscodeProcess

A driven, FFmpeg-free [TranscodeProcess](fmp4-transcode.md#transcodeprocess) double: each output yields the initialization segment and the media segments a test hands it, in the order the test
hands them, and its lifetime ends the ways a real process's does.

The lifetime is the parent signal the init carries composed with the double's own, and it ends once, by whichever comes first: the parent aborting,
[TestTranscodeProcess.abort](#abort), [TestTranscodeProcess.end](#end) for FFmpeg exiting on its own, or `[Symbol.asyncDispose]`. Every output then ends, and `stdin`
closes, so a later write fails as a write to a closed stream does.

Where it differs from the real process: it spawns nothing, so it has no exit and no stderr, it dates nothing, and it forwards what is written to `stdin` nowhere,
recording each chunk in [TestTranscodeProcess.stdinWrites](#stdinwrites) instead. Ending `stdin` ends nothing on its own: a test that models FFmpeg finishing calls
[TestTranscodeProcess.end](#end). Its end destroys `stdin` as it stands, so a writer parked on a `stdin` the test corked stays parked, where the real process
uncorks its input and releases that writer. It asks no ending callback.

#### Example

```ts
import { TestTranscodeProcessFactory, expectAt } from "homebridge-plugin-utils/testing";

const factory = new TestTranscodeProcessFactory();
const session = new CameraTranscodeSession({ processFactory: factory, signal: controller.signal });
const transcode = expectAt(factory.createCalls, 0, "the transcoding process the session built").process;

// The consumer's own readers and writer, exercised with no FFmpeg at all.
transcode.resolveInit(0, initSegment);
transcode.feed(0, mediaSegment);
controller.abort();
```

#### See

TestTranscodeProcessFactory

#### Implements

- [`TranscodeProcess`](fmp4-transcode.md#transcodeprocess)

#### Constructors

##### Constructor

```ts
new TestTranscodeProcess(options, init): TestTranscodeProcess;
```

Construct a double.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `options` | [`FfmpegOptions`](options.md#ffmpegoptions) | The [FfmpegOptions](options.md#ffmpegoptions) the real process would be built over, whose `transcodingSupport` the plan reads. |
| `init` | [`FfmpegTranscodeInit`](fmp4-transcode.md#ffmpegtranscodeinit) | The [FfmpegTranscodeInit](fmp4-transcode.md#ffmpegtranscodeinit) the real process would be built from. Its `initSegment`, `inputFps` and `targets` are planned from, and its `signal` is composed into the lifetime. |

###### Returns

[`TestTranscodeProcess`](#testtranscodeprocess)

###### Throws

`TypeError` when the real process would refuse the plan: the source has no video track, an output's video must be encoded and the host has no HEVC
        encoder, or nothing needs encoding.

#### Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="outputs"></a> `outputs` | `public readonly` | readonly [`TranscodeOutput`](fmp4-transcode.md#transcodeoutput)[] | The double's outputs, one per target, in the order of the targets. |
| <a id="plan"></a> `plan` | `public readonly` | [`TranscodePlan`](fmp4-transcode-plan.md#transcodeplan) | The plan the real process would carry out for the same init and options. |
| <a id="signal"></a> `signal` | `public readonly` | [`AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) | The abort signal representing this double's lifetime, composed from the init's signal and this double's own, as the real process composes its parent with its own. |
| <a id="stdin"></a> `stdin` | `public readonly` | [`Writable`](https://nodejs.org/api/stream.html#class-streamwritable) | The writable the consumer writes the source's media segments to. Each chunk is recorded in [TestTranscodeProcess.stdinWrites](#stdinwrites), and the writable closes when the lifetime ends. |

#### Accessors

##### disposeCalls

###### Get Signature

```ts
get disposeCalls(): number;
```

How many times `[Symbol.asyncDispose]` has been called.

###### Returns

`number`

##### stdinWrites

###### Get Signature

```ts
get stdinWrites(): readonly Buffer<ArrayBufferLike>[];
```

Every chunk written to `stdin`, in order, as the consumer wrote it.

###### Returns

readonly `Buffer`\<`ArrayBufferLike`\>[]

#### Methods

##### \[asyncDispose\]()

```ts
[asyncDispose](): Promise<void>;
```

`AsyncDisposable` implementation: it records the call and ends the lifetime as [TestTranscodeProcess.abort](#abort) does with no reason. There is no child to wait
on, so it resolves once the abort has run. Safe to call more than once, and every call is counted in [TestTranscodeProcess.disposeCalls](#disposecalls).

###### Returns

[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`void`\>

A promise that resolves once the abort has run.

###### Implementation of

`TranscodeProcess.[asyncDispose]`

##### abort()

```ts
abort(reason?): void;
```

End the lifetime, mirroring [FfmpegProcess.abort](process.md#abort): it defaults to `HbpuAbortError("shutdown")` when no reason is
supplied, and explicit reasons pass through unchanged. A no-op once the lifetime has ended, so the first reason stands.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `reason?` | `unknown` | Optional abort reason. See [HbpuAbortError](../util.md#hbpuaborterror). |

###### Returns

`void`

##### end()

```ts
end(): void;
```

End the process as FFmpeg exiting on its own does: the lifetime ends with `HbpuAbortError("closed")`, every reader hands over what it had queued and ends, and
`stdin` closes. A no-op once the lifetime has ended.

###### Returns

`void`

##### feed()

```ts
feed(output, segment): void;
```

Produce one media segment on an output, as an `mdat` completing a fragment does for a real process.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `output` | `number` | The output's position. |
| `segment` | `Buffer` | The media segment bytes. |

###### Returns

`void`

###### Throws

The lifetime's reason once the lifetime has ended, a `RangeError` for an output the process does not have, and an `Error` when the output's
        initialization segment has not resolved, because a real process produces no media ahead of it.

##### resolveInit()

```ts
resolveInit(output, bytes): void;
```

Resolve an output's initialization segment, as the output's first `moof` arriving does for a real process.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `output` | `number` | The output's position. |
| `bytes` | `Buffer` | The initialization segment bytes. |

###### Returns

`void`

###### Throws

The lifetime's reason once the lifetime has ended, a `RangeError` for an output the process does not have, and an `Error` when the output's
        initialization segment has already resolved.

***

### TestTranscodeProcessFactory

A [TranscodeProcessFactory](fmp4-transcode.md#transcodeprocessfactory) double that records every `create` call and answers a fresh [TestTranscodeProcess](#testtranscodeprocess) built from the options and init the
consumer passed, so the consumer's own signal ends the process it gets back as it ends a real one, and a plan the real process would refuse is refused here too.

#### See

 - TranscodeProcessFactory
 - TestTranscodeProcess

#### Implements

- [`TranscodeProcessFactory`](fmp4-transcode.md#transcodeprocessfactory)

#### Constructors

##### Constructor

```ts
new TestTranscodeProcessFactory(): TestTranscodeProcessFactory;
```

###### Returns

[`TestTranscodeProcessFactory`](#testtranscodeprocessfactory)

#### Properties

| Property | Modifier | Type | Default value | Description |
| ------ | ------ | ------ | ------ | ------ |
| <a id="createcalls"></a> `createCalls` | `public readonly` | \{ `init`: [`FfmpegTranscodeInit`](fmp4-transcode.md#ffmpegtranscodeinit); `options`: [`FfmpegOptions`](options.md#ffmpegoptions); `process`: [`TestTranscodeProcess`](#testtranscodeprocess); \}[] | `[]` | Every create call's options and init and the process it answered, in order, so a test can assert the boundary was reached with what it expected and can drive the process that came back. A call the plan refuses throws and records nothing, as the real constructor spawns nothing. |

#### Methods

##### create()

```ts
create(options, init): TranscodeProcess;
```

Record the create call and answer a fresh double.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `options` | [`FfmpegOptions`](options.md#ffmpegoptions) | The [FfmpegOptions](options.md#ffmpegoptions) the consumer passed. |
| `init` | [`FfmpegTranscodeInit`](fmp4-transcode.md#ffmpegtranscodeinit) | The [FfmpegTranscodeInit](fmp4-transcode.md#ffmpegtranscodeinit) the consumer passed. |

###### Returns

[`TranscodeProcess`](fmp4-transcode.md#transcodeprocess)

The transcoding-process double.

###### Throws

`TypeError` when the real process would refuse the plan.

###### Implementation of

[`TranscodeProcessFactory`](fmp4-transcode.md#transcodeprocessfactory).[`create`](fmp4-transcode.md#create)
