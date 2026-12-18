[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-transcode-setup

# ffmpeg/fmp4-transcode-setup

What a transcoding process builds from once its plan admits it, and the rule each output of a transcode is planned by.

`requireTranscodePlan` plans a process from its source's initialization segment and refuses a plan no process can carry out. It plans each output by
`planOutput` and the stream by `summarize`, the rule [planTranscode](fmp4-transcode-plan.md#plantranscode) answers a plugin by, so the plan a plugin
asks for and the plan a process carries out cannot disagree. The transcoding process and its test double each import this module by value, so the double's plan
and its refusals follow the rules the real process follows rather than a copy of them, and loading the double loads no child process.

Each export is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
