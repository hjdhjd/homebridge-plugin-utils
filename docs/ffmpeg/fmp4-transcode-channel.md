[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-transcode-channel

# ffmpeg/fmp4-transcode-channel

The hand-off of one transcoding output to its reader, as `TranscodeOutputChannel` makes it.

The transcoding process and its test double each import this module by value, so the double's outputs hand their segments to readers by the rule the real
outputs follow rather than a copy of it, and loading the double loads no child process.

Each export is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
