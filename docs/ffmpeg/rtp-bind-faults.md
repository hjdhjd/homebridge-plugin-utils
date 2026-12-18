[**homebridge-plugin-utils**](../README.md)

***

[Home](../README.md) / ffmpeg/rtp-bind-faults

# ffmpeg/rtp-bind-faults

The bind faults every socket double the package ships shares: the check a scripted answer is read through, and the error a refused bind raises.

The probe-socket double and the demuxer double each import this module by value, so both refuse the same scripted answers and raise the same refused-bind error
rather than copies of them. Each export is internal, so the testing entry leaves this module out and exposes none of it.
