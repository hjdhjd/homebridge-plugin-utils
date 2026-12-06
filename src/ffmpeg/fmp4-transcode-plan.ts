/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-plan.ts: The fMP4 transcoding plan.
 */

/**
 * Whether a camera's fMP4 stream needs converting for HomeKit's newer camera form, and what converting it takes.
 *
 * {@link planTranscode} answers, for a stream's description and the outputs a plugin wants, whether each output's video and sound can be copied, must be encoded or
 * cannot be had on this host, and whether the conversion is needed at all. It is pure: it reads only what it is handed, reaches no transport, and decides nothing a
 * plugin has not asked, so a plugin asks it first and passes a stream that needs no conversion through untouched.
 *
 * The rule {@link planTranscode} answers by for each output lives in the internal module `ffmpeg/fmp4-transcode-setup`, beside the refusals a transcoding process
 * builds through, so the plan a plugin asks for and the plan a process carries out are read by one rule.
 *
 * @module
 */
import type { HevcTarget, OpusEncoderOptions, TranscodingSupport } from "./options.ts";
import { planOutput, summarize } from "./fmp4-transcode-setup.ts";
import type { FMp4Description } from "./fmp4.ts";
import type { Nullable } from "../util.ts";

/**
 * One output a plugin wants from a transcode: its video, always HEVC, and its sound, Opus or none.
 *
 * @property audio - The Opus encoding the output's sound takes when it is encoded, or `null` for an output without sound.
 * @property video - The HEVC target the output's video meets: its size, rate, bitrate and keyframe interval.
 *
 * @category FFmpeg
 */
export interface TranscodeTarget {

  audio: Nullable<OpusEncoderOptions>;
  video: HevcTarget;
}

/**
 * How one output's video is had: `"copy"` when the source is HEVC already, no wider and no taller than the target and at or below its frame rate, so an encode
 * would change neither the picture's size nor its rate; `"encode"` otherwise; and `"unsupported"` when it must be encoded and the host has no HEVC encoder at all.
 *
 * @category FFmpeg
 */
export type TranscodeVideoPlan = "copy" | "encode" | "unsupported";

/**
 * How one output's sound is had: copied when the source's sound is Opus, encoded when it is anything else and the host has libopus, and otherwise left out, with the
 * reason: the source has no sound (`"absent"`), the host cannot encode it (`"unsupported"`), or the output asked for none (`"unwanted"`).
 *
 * @category FFmpeg
 */
export type TranscodeAudioPlan =
  { readonly kind: "copy" } |
  { readonly kind: "encode" } |
  { readonly kind: "none"; readonly reason: "absent" | "unsupported" | "unwanted" };

/**
 * How one output is had.
 *
 * @property audio - How the output's sound is had.
 * @property video - How the output's video is had.
 *
 * @category FFmpeg
 */
export interface TranscodeOutputPlan {

  readonly audio: TranscodeAudioPlan;
  readonly video: TranscodeVideoPlan;
}

/**
 * What a transcode of one stream takes, as {@link planTranscode} answers it.
 *
 * @property needed  - `true` when any track of any output is encoded. A plugin whose plan is not needed passes its stream through untouched.
 * @property outputs - One plan per target, in the order of the targets.
 * @property viable  - `false` when any output's video must be encoded and the host has no HEVC encoder. A copied output's bitrate is the camera's own, which the plan
 *                     cannot see and does not judge.
 *
 * @category FFmpeg
 */
export interface TranscodePlan {

  readonly needed: boolean;
  readonly outputs: readonly TranscodeOutputPlan[];
  readonly viable: boolean;
}

/**
 * What {@link planTranscode} plans from.
 *
 * @property description - The source's description, as {@link ffmpeg/fmp4!describeInitSegment | describeInitSegment} reads it from the stream's initialization
 *                         segment.
 * @property inputFps    - The source's frame rate, in frames per second, as the plugin knows it.
 * @property support     - What the host's FFmpeg offers, as {@link ffmpeg/options!FfmpegOptions.transcodingSupport | FfmpegOptions.transcodingSupport} reports it.
 * @property targets     - The outputs the plugin wants, in order.
 *
 * @category FFmpeg
 */
export interface TranscodePlanInit {

  description: FMp4Description;
  inputFps: number;
  support: TranscodingSupport;
  targets: readonly TranscodeTarget[];
}

/**
 * Plans a transcode of one stream into the outputs a plugin wants.
 *
 * An output's video is copied when the source is HEVC, no wider and no taller than the target and at or below the target's frame rate, encoded otherwise, and
 * unsupported when it must be encoded and the host has neither a hardware nor a software HEVC encoder. Its sound is copied when the source's is Opus, encoded when it is
 * anything else and the host has libopus, and otherwise left out with the reason. The plan is needed when any track of any output is encoded, and viable unless an
 * output's video is unsupported.
 *
 * @param init - The source's description and frame rate, the host's support and the targets. See {@link TranscodePlanInit}.
 *
 * @returns The plan, or `null` when the source has no video track.
 *
 * @example
 *
 * ```ts
 * const plan = planTranscode({ description: describeInitSegment(initSegment), inputFps: 30, support: ffmpegOptions.transcodingSupport, targets });
 *
 * // A stream the newer camera form takes as it is needs no process at all.
 * if(plan && !plan.needed) {
 *
 *   return;
 * }
 * ```
 *
 * @category FFmpeg
 */
export function planTranscode({ description, inputFps, support, targets }: TranscodePlanInit): Nullable<TranscodePlan> {

  const { audio, video } = description;

  return video && summarize(targets.map((target) => planOutput({ audio, inputFps, support, target, video })));
}
