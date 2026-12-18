[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/fmp4-command-line

# ffmpeg/fmp4-command-line

The pieces every fMP4 command line is built from: the arguments that open it, from the global flags through the input, and the arguments that end each output
it writes, through that output's pipe.

The recording, the livestream and the transcoding process each build their command line through here, so the flags they share are stated once. Each export
is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
