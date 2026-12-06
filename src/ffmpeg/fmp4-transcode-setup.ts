/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-setup.ts: What a transcoding process builds from and the refusals it builds through, with the rule each output of a transcode is planned by.
 */

/**
 * What a transcoding process builds from once its plan admits it, and the rule each output of a transcode is planned by.
 *
 * `requireTranscodePlan` plans a process from its source's initialization segment and refuses a plan no process can carry out. It plans each output by
 * `planOutput` and the stream by `summarize`, the rule {@link ffmpeg/fmp4-transcode-plan!planTranscode | planTranscode} answers a plugin by, so the plan a plugin
 * asks for and the plan a process carries out cannot disagree. The transcoding process and its test double each import this module by value, so the double's plan
 * and its refusals follow the rules the real process follows rather than a copy of them, and loading the double loads no child process.
 *
 * Each export is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
 *
 * @module
 */
import type { FMp4AudioDescription, FMp4VideoDescription } from "./fmp4.ts";
import type { TranscodeAudioPlan, TranscodeOutputPlan, TranscodePlan, TranscodePlanInit, TranscodeTarget } from "./fmp4-transcode-plan.ts";
import type { Nullable } from "../util.ts";
import type { TranscodingSupport } from "./options.ts";
import { describeInitSegment } from "./fmp4.ts";

/**
 * What a transcoding process builds from, once its plan admits it: the plan, each output's plan beside the target it was planned from, and the source's video.
 *
 * @property outputs - Each output's plan beside its target, in the order of the targets.
 * @property plan    - The plan, as {@link ffmpeg/fmp4-transcode-plan!planTranscode | planTranscode} answers it.
 * @property video   - The source's video, as {@link ffmpeg/fmp4!describeInitSegment | describeInitSegment} reads it.
 *
 * @category FFmpeg
 *
 * @internal
 */
export interface TranscodeSetup {

  readonly outputs: readonly (TranscodeOutputPlan & { readonly target: TranscodeTarget })[];
  readonly plan: TranscodePlan;
  readonly video: FMp4VideoDescription;
}

/**
 * Plans a transcoding process from its source's initialization segment, refusing a plan no process can carry out. The transcoding process and its double each build
 * through here, so each refuses exactly what the other does, with the same error.
 *
 * @param init             - The process's source and targets and the host's support.
 * @param init.initSegment - The source's own initialization segment.
 * @param init.inputFps    - The source's frame rate, in frames per second.
 * @param init.owner       - The class building the process, which each error names.
 * @param init.support     - What the host's FFmpeg offers.
 * @param init.targets     - The outputs the plugin wants, in order.
 *
 * @returns What the process builds from.
 *
 * @throws `TypeError` when the source has no video track, when an output's video must be encoded and the host has no HEVC encoder, or when nothing needs encoding,
 *         since a plugin passes such a stream through untouched rather than running a process over it.
 *
 * @category FFmpeg
 *
 * @internal
 */
export function requireTranscodePlan({ initSegment, inputFps, owner, support, targets }: TranscodeSetupInit): TranscodeSetup {

  const { audio, video } = describeInitSegment(initSegment);

  if(!video) {

    throw new TypeError(owner + ": the source's initialization segment holds no video track, so there is nothing to transcode.");
  }

  const outputs = targets.map((target) => ({ ...planOutput({ audio, inputFps, support, target, video }), target }));
  const plan = summarize(outputs.map(({ audio: audioPlan, video: videoPlan }) => ({ audio: audioPlan, video: videoPlan })));

  if(!plan.viable) {

    throw new TypeError(owner + ": an output's video must be encoded and the host's FFmpeg has no HEVC encoder, so the transcode cannot run.");
  }

  if(!plan.needed) {

    throw new TypeError(owner + ": every output takes the source as it is, so there is nothing to transcode and the stream passes through untouched.");
  }

  return { outputs, plan, video };
}

// What a transcoding process plans from: its source's initialization segment in place of the description read from it, and the class that names each refusal.
interface TranscodeSetupInit extends Omit<TranscodePlanInit, "description"> {

  initSegment: Buffer;
  owner: string;
}

// What a target's plan is read from: the source's sound and video, its frame rate, the host's support, and the target.
interface OutputPlanInit {

  audio: Nullable<FMp4AudioDescription>;
  inputFps: number;
  support: TranscodingSupport;
  target: TranscodeTarget;
  video: FMp4VideoDescription;
}

/**
 * Plan one output. A copy is taken only when an encode would change neither the picture's size nor its rate, since the pipeline raises neither.
 *
 * @param init - The source's sound and video, its frame rate, the host's support, and the target.
 *
 * @returns How the output's video and sound are had.
 *
 * @category FFmpeg
 *
 * @internal
 */
export function planOutput({ audio, inputFps, support, target, video }: OutputPlanInit): TranscodeOutputPlan {

  const copies = (video.codec === "hevc") && (video.width <= target.video.width) && (video.height <= target.video.height) && (inputFps <= target.video.fps);
  const encodes = (support.hevcHardwareEncoder ?? support.hevcSoftwareEncoder) !== null;

  return { audio: planAudio(audio, target, support), video: copies ? "copy" : (encodes ? "encode" : "unsupported") };
}

// Plan one output's sound. An output that wants none is left out whatever the source carries, and a source without sound has none to give.
function planAudio(audio: Nullable<FMp4AudioDescription>, target: TranscodeTarget, support: TranscodingSupport): TranscodeAudioPlan {

  if(!target.audio) {

    return { kind: "none", reason: "unwanted" };
  }

  if(!audio) {

    return { kind: "none", reason: "absent" };
  }

  if(audio.codec === "opus") {

    return { kind: "copy" };
  }

  return support.opusEncoder ? { kind: "encode" } : { kind: "none", reason: "unsupported" };
}

/**
 * The plan of a stream from its outputs' plans.
 *
 * @param outputs - Each output's plan, in the order of the targets.
 *
 * @returns The stream's plan: needed when any output encodes a track, and viable unless an output's video is unsupported.
 *
 * @category FFmpeg
 *
 * @internal
 */
export function summarize(outputs: readonly TranscodeOutputPlan[]): TranscodePlan {

  return {

    needed: outputs.some(({ audio, video }) => (video === "encode") || (audio.kind === "encode")),
    outputs,
    viable: outputs.every(({ video }) => video !== "unsupported")
  };
}
