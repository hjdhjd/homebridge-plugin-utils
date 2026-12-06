/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/fmp4-command-line.ts: The arguments that open every fMP4 command line and the arguments that end each output it writes.
 */

/**
 * The pieces every fMP4 command line is built from: the arguments that open it, from the global flags through the input, and the arguments that end each output
 * it writes, through that output's pipe.
 *
 * The recording, the livestream and the transcoding process each build their command line through here, so the flags they share are stated once. Each export
 * is internal, so the FFmpeg barrel leaves this module out and the package root exposes none of it.
 *
 * @module
 */
import type { FfmpegOptions } from "./options.ts";

// What opens an fMP4 command line: the mode's input arguments, the options whose codec support carries the global verbose flag, whether this process asks for
// verbose logging itself, and the decode arguments that go ahead of the input.
interface FMp4InputPrefixInput {

  inputArgs: readonly string[];
  options: FfmpegOptions;
  verbose: boolean;
  videoDecoderArgs: readonly string[];
}

// What ends one fMP4 output: the arguments for its sound, empty for an output without any, its fragment cadence, the label its metadata names the session by, the
// options that name the camera, and the descriptor of the pipe it is written to, 1 being standard output.
interface FMp4OutputTailInput {

  audioArgs: string[];
  fragmentArgs: string[];
  metadataLabel: string;
  options: FfmpegOptions;
  pipe: number;
}

/**
 * Assemble the arguments that open an fMP4 command line, from the global flags through the mode's input. Every fMP4 command line opens here, so the flags that keep
 * a live source flowing past a corrupt packet and bound its demux delay are stated once.
 *
 * @param input - The command line's input arguments, the options, whether verbose logging is asked for, and the decode arguments.
 *
 * @returns The opening arguments.
 *
 * @category FFmpeg
 *
 * @internal
 */
export function fMp4InputPrefix({ inputArgs, options, verbose, videoDecoderArgs }: FMp4InputPrefixInput): string[] {

  // Configure our video parameters for our input:
  //
  // -loglevel level+verbose       Additional logging, but only if we're debugging.
  // -hide_banner                  Suppress printing the startup banner in FFmpeg.
  // -nostats                      Suppress printing progress reports while encoding in FFmpeg.
  // -fflags flags                 Set the format flags to discard any corrupt packets rather than exit.
  // -err_detect ignore_err        Ignore decoding errors and continue rather than exit.
  // -max_delay 500000             Set an upper limit on how much time FFmpeg can take in demuxing packets, in microseconds. Half a second keeps demuxing latency
  //                               bounded in line with the low-delay, near-realtime goal every fMP4 mode shares, without cutting it so close that ordinary jitter
  //                               in the source stream trips the limit.
  return [

    ...((verbose || options.config.codecSupport.verbose) ? [ "-loglevel", "level+verbose" ] : []),
    "-hide_banner",
    "-nostats",
    "-fflags", "+discardcorrupt",
    "-err_detect", "ignore_err",
    ...videoDecoderArgs,
    "-max_delay", "500000",

    // The mode's own input arguments: an RTSP source for a livestream, and standard input for a recording or a transcode.
    ...inputArgs
  ];
}

/**
 * Assemble the arguments that end one fMP4 output, from its fragment cadence through the pipe it is written to. Every fMP4 command line ends each output it writes
 * here, once per output and with that output's pipe, so the muxer flags HomeKit reads and the metadata naming the session are stated once. The output's sound sits
 * between the metadata and the output's format, the order the recording's and the livestream's command lines hold, and FFmpeg reads every option ahead of an
 * output as that output's own wherever it stands, so the order changes nothing FFmpeg does.
 *
 * @param input - The output's sound, fragment cadence, metadata label, the options that name the camera, and its pipe.
 *
 * @returns The output's closing arguments.
 *
 * @category FFmpeg
 *
 * @internal
 */
export function fMp4OutputTail({ audioArgs, fragmentArgs, metadataLabel, options, pipe }: FMp4OutputTailInput): string[] {

  // -movflags flags               In the generated fMP4 stream: set the default-base-is-moof flag in the header, write an initial empty MOOV box, start a new fragment
  //                               at each keyframe, skip creating a segment index (SIDX) box in fragments, and skip writing the final MOOV trailer since it is unneeded.
  // -flush_packets 1              Ensure we flush our write buffer after each muxed packet.
  // -reset_timestamps             Reset timestamps at the beginning of each segment.
  // -metadata                     Set the metadata to the name of the camera to distinguish between FFmpeg sessions.
  // -f mp4                        Tell ffmpeg that it should create an MP4-encoded output stream.
  // pipe:N                        Write the stream to the output's pipe: `pipe:1` is standard output, and `pipe:3` onward is each further output pipe in order.
  return [

    // The mode's fragment-cadence arguments, `-frag_duration` where it sets one.
    ...fragmentArgs,
    "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer",
    "-flush_packets", "1",
    "-reset_timestamps", "1",
    "-metadata", "comment=" + options.name() + " " + metadataLabel,
    ...audioArgs,
    "-f", "mp4",
    "pipe:" + pipe.toString()
  ];
}
