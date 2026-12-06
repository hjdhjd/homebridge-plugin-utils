/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-transcode-plan.test.ts: Unit tests for the fMP4 transcoding plan - each answer for an output's video and sound, whether a plan is needed and viable,
 * and the refusals a transcoding process builds through.
 */
import { HDLR_TYPE_SOUN, HDLR_TYPE_VIDE } from "./fmp4.ts";
import type { TranscodePlan, TranscodeTarget } from "./fmp4-transcode-plan.ts";
import { describe, test } from "node:test";
import type { FMp4Description } from "./fmp4.ts";
import type { Nullable } from "../util.ts";
import type { TranscodingSupport } from "./options.ts";
import assert from "node:assert/strict";
import { makeInitSegment } from "./fmp4-builders.ts";
import { planTranscode } from "./fmp4-transcode-plan.ts";
import { requireTranscodePlan } from "./fmp4-transcode-setup.ts";

// A source's description: its video at 320 by 180, in the codec a row names, and its sound, when it has one, in the codec a row names.
function source(video: Nullable<"h264" | "hevc">, audio: Nullable<"aac" | "opus">): FMp4Description {

  return {

    audio: audio && { codec: audio },
    video: video && { codec: video, height: 180, timescale: 90000, trackId: 1, width: 320 }
  };
}

// A target at 320 by 180 and 30 frames a second, with sound unless a row asks for none.
const TARGET: TranscodeTarget = { audio: { bitrate: 32 }, video: { bitrate: 500, fps: 30, height: 180, idrInterval: 1, peakBitrate: 750, width: 320 } };

// The host's support: every encoder, software alone, no HEVC encoder at all, and no libopus.
const EVERY: TranscodingSupport = { hevcHardwareEncoder: "hevc_videotoolbox", hevcSoftwareEncoder: "libx265", opusEncoder: true };
const SOFTWARE: TranscodingSupport = { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: true };
const NO_HEVC: TranscodingSupport = { hevcHardwareEncoder: null, hevcSoftwareEncoder: null, opusEncoder: true };
const NO_OPUS: TranscodingSupport = { hevcHardwareEncoder: null, hevcSoftwareEncoder: "libx265", opusEncoder: false };

describe("planTranscode", () => {

  const cases: { expected: Nullable<TranscodePlan>; init: Parameters<typeof planTranscode>[0]; name: string }[] = [

    { expected: null, init: { description: source(null, "aac"), inputFps: 30, support: EVERY, targets: [TARGET] }, name: "a source with no video track plans nothing" },
    { expected: { needed: true, outputs: [{ audio: { kind: "encode" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "aac"), inputFps: 30, support: EVERY, targets: [TARGET] },
      name: "HEVC at the target's size and rate is copied, and AAC is encoded to Opus" },
    { expected: { needed: false, outputs: [{ audio: { kind: "copy" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "opus"), inputFps: 30, support: EVERY, targets: [TARGET] },
      name: "HEVC and Opus are each copied, so nothing is needed" },
    { expected: { needed: false, outputs: [{ audio: { kind: "copy" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "opus"), inputFps: 15, support: EVERY, targets: [TARGET] },
      name: "a source below the target's rate is copied" },
    { expected: { needed: false, outputs: [{ audio: { kind: "copy" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "opus"), inputFps: 30000 / 1001, support: EVERY, targets: [TARGET] },
      name: "a source at a fractional rate under the target's is copied" },
    { expected: { needed: true, outputs: [{ audio: { kind: "copy" }, video: "encode" }], viable: true },
      init: { description: source("hevc", "opus"), inputFps: 30, support: EVERY,
        targets: [{ ...TARGET, video: { ...TARGET.video, height: 90, width: 160 } }] },
      name: "HEVC larger than the target is encoded" },
    { expected: { needed: true, outputs: [{ audio: { kind: "copy" }, video: "encode" }], viable: true },
      init: { description: source("hevc", "opus"), inputFps: 30, support: SOFTWARE, targets: [{ ...TARGET, video: { ...TARGET.video, fps: 15 } }] },
      name: "HEVC above the target's rate is encoded, on software alone" },
    { expected: { needed: true, outputs: [{ audio: { kind: "copy" }, video: "encode" }], viable: true },
      init: { description: source("h264", "opus"), inputFps: 30, support: EVERY, targets: [TARGET] }, name: "H.264 is encoded whatever its size and rate" },
    { expected: { needed: false, outputs: [{ audio: { kind: "copy" }, video: "unsupported" }], viable: false },
      init: { description: source("h264", "opus"), inputFps: 30, support: NO_HEVC, targets: [TARGET] },
      name: "an encode the host has no HEVC encoder for is unsupported, so the plan is not viable" },
    { expected: { needed: false, outputs: [{ audio: { kind: "none", reason: "unsupported" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "aac"), inputFps: 30, support: NO_OPUS, targets: [TARGET] },
      name: "AAC on a host without libopus is left out as unsupported" },
    { expected: { needed: false, outputs: [{ audio: { kind: "none", reason: "absent" }, video: "copy" }], viable: true },
      init: { description: source("hevc", null), inputFps: 30, support: EVERY, targets: [TARGET] }, name: "a source without sound has none to give" },
    { expected: { needed: false, outputs: [{ audio: { kind: "none", reason: "unwanted" }, video: "copy" }], viable: true },
      init: { description: source("hevc", "aac"), inputFps: 30, support: EVERY, targets: [{ ...TARGET, audio: null }] },
      name: "an output that wants no sound leaves the source's out" },
    { expected: { needed: true, outputs: [ { audio: { kind: "encode" }, video: "copy" }, { audio: { kind: "none", reason: "unwanted" }, video: "encode" } ],
      viable: true },
    init: { description: source("hevc", "aac"), inputFps: 30, support: EVERY, targets: [ TARGET, { audio: null, video: { ...TARGET.video, fps: 15 } } ] },
    name: "each output is planned on its own, in the order of the targets" }
  ];

  for(const { expected, init, name } of cases) {

    test(name, () => {

      assert.deepEqual(planTranscode(init), expected);
    });
  }
});

describe("requireTranscodePlan", () => {

  // An initialization segment of a video track in the codec a row names at 320 by 180, with AAC beside it.
  const initSegment = (format: string): Buffer => makeInitSegment([

    { handler: HDLR_TYPE_VIDE, id: 1, sampleEntry: { format, height: 180, width: 320 }, timescale: 90000 },
    { handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }
  ]);

  test("answers the plan, each output's plan beside its target, and the source's video", () => {

    const setup = requireTranscodePlan({ initSegment: initSegment("avc1"), inputFps: 30, owner: "Owner", support: EVERY, targets: [TARGET] });

    assert.deepEqual(setup, {

      outputs: [{ audio: { kind: "encode" }, target: TARGET, video: "encode" }],
      plan: { needed: true, outputs: [{ audio: { kind: "encode" }, video: "encode" }], viable: true },
      video: { codec: "h264", height: 180, timescale: 90000, trackId: 1, width: 320 }
    });
  });

  test("refuses a source with no video track, a plan that is not viable and one that is not needed, each with a TypeError naming its owner", () => {

    const refusals: [ Buffer, TranscodingSupport, TranscodeTarget, RegExp ][] = [

      [ makeInitSegment([{ handler: HDLR_TYPE_SOUN, id: 2, sampleEntry: { format: "mp4a" }, timescale: 48000 }]), EVERY, TARGET, /^Owner: .* no video track/ ],
      [ initSegment("avc1"), NO_HEVC, TARGET, /^Owner: .* no HEVC encoder/ ],
      [ initSegment("hvc1"), NO_OPUS, { ...TARGET, audio: null }, /^Owner: every output takes the source as it is/ ]
    ];

    for(const [ segment, support, target, message ] of refusals) {

      assert.throws(() => requireTranscodePlan({ initSegment: segment, inputFps: 30, owner: "Owner", support, targets: [target] }), { message, name: "TypeError" });
    }
  });
});
