[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-transcode-plan

# ffmpeg/fmp4-transcode-plan

Whether a camera's fMP4 stream needs converting for HomeKit's newer camera form, and what converting it takes.

[planTranscode](#plantranscode) answers, for a stream's description and the outputs a plugin wants, whether each output's video and sound can be copied, must be encoded or
cannot be had on this host, and whether the conversion is needed at all. It is pure: it reads only what it is handed, reaches no transport, and decides nothing a
plugin has not asked, so a plugin asks it first and passes a stream that needs no conversion through untouched.

The rule [planTranscode](#plantranscode) answers by for each output lives in the internal module `ffmpeg/fmp4-transcode-setup`, beside the refusals a transcoding process
builds through, so the plan a plugin asks for and the plan a process carries out are read by one rule.

## FFmpeg

### TranscodeOutputPlan

How one output is had.

#### Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="audio"></a> `audio` | `readonly` | [`TranscodeAudioPlan`](#transcodeaudioplan) | How the output's sound is had. |
| <a id="video"></a> `video` | `readonly` | [`TranscodeVideoPlan`](#transcodevideoplan) | How the output's video is had. |

***

### TranscodePlan

What a transcode of one stream takes, as [planTranscode](#plantranscode) answers it.

#### Properties

| Property | Modifier | Type | Description |
| ------ | ------ | ------ | ------ |
| <a id="needed"></a> `needed` | `readonly` | `boolean` | `true` when any track of any output is encoded. A plugin whose plan is not needed passes its stream through untouched. |
| <a id="outputs"></a> `outputs` | `readonly` | readonly [`TranscodeOutputPlan`](#transcodeoutputplan)[] | One plan per target, in the order of the targets. |
| <a id="viable"></a> `viable` | `readonly` | `boolean` | `false` when any output's video must be encoded and the host has no HEVC encoder. A copied output's bitrate is the camera's own, which the plan cannot see and does not judge. |

***

### TranscodePlanInit

What [planTranscode](#plantranscode) plans from.

#### Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="description"></a> `description` | [`FMp4Description`](fmp4.md#fmp4description) | The source's description, as [describeInitSegment](fmp4.md#describeinitsegment) reads it from the stream's initialization segment. |
| <a id="inputfps"></a> `inputFps` | `number` | The source's frame rate, in frames per second, as the plugin knows it. |
| <a id="support"></a> `support` | [`TranscodingSupport`](options.md#transcodingsupport-1) | What the host's FFmpeg offers, as [FfmpegOptions.transcodingSupport](options.md#transcodingsupport) reports it. |
| <a id="targets"></a> `targets` | readonly [`TranscodeTarget`](#transcodetarget)[] | The outputs the plugin wants, in order. |

***

### TranscodeTarget

One output a plugin wants from a transcode: its video, always HEVC, and its sound, Opus or none.

#### Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="audio-1"></a> `audio` | [`Nullable`](../util.md#nullable)\<[`OpusEncoderOptions`](options.md#opusencoderoptions)\> | The Opus encoding the output's sound takes when it is encoded, or `null` for an output without sound. |
| <a id="video-1"></a> `video` | [`HevcTarget`](options.md#hevctarget) | The HEVC target the output's video meets: its size, rate, bitrate and keyframe interval. |

***

### TranscodeAudioPlan

```ts
type TranscodeAudioPlan = 
  | {
  kind: "copy";
}
  | {
  kind: "encode";
}
  | {
  kind: "none";
  reason: "absent" | "unsupported" | "unwanted";
};
```

How one output's sound is had: copied when the source's sound is Opus, encoded when it is anything else and the host has libopus, and otherwise left out, with the
reason: the source has no sound (`"absent"`), the host cannot encode it (`"unsupported"`), or the output asked for none (`"unwanted"`).

***

### TranscodeVideoPlan

```ts
type TranscodeVideoPlan = "copy" | "encode" | "unsupported";
```

How one output's video is had: `"copy"` when the source is HEVC already, no wider and no taller than the target and at or below its frame rate, so an encode
would change neither the picture's size nor its rate; `"encode"` otherwise; and `"unsupported"` when it must be encoded and the host has no HEVC encoder at all.

***

### planTranscode()

```ts
function planTranscode(init): Nullable<TranscodePlan>;
```

Plans a transcode of one stream into the outputs a plugin wants.

An output's video is copied when the source is HEVC, no wider and no taller than the target and at or below the target's frame rate, encoded otherwise, and
unsupported when it must be encoded and the host has neither a hardware nor a software HEVC encoder. Its sound is copied when the source's is Opus, encoded when it is
anything else and the host has libopus, and otherwise left out with the reason. The plan is needed when any track of any output is encoded, and viable unless an
output's video is unsupported.

#### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `init` | [`TranscodePlanInit`](#transcodeplaninit) | The source's description and frame rate, the host's support and the targets. See [TranscodePlanInit](#transcodeplaninit). |

#### Returns

[`Nullable`](../util.md#nullable)\<[`TranscodePlan`](#transcodeplan)\>

The plan, or `null` when the source has no video track.

#### Example

```ts
const plan = planTranscode({ description: describeInitSegment(initSegment), inputFps: 30, support: ffmpegOptions.transcodingSupport, targets });

// A stream the newer camera form takes as it is needs no process at all.
if(plan && !plan.needed) {

  return;
}
```
