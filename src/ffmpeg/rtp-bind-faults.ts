/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/rtp-bind-faults.ts: The check every socket double reads a scripted bind answer through, and the error a socket double answers a refused bind with.
 */

/**
 * The bind faults every socket double the package ships shares: the check a scripted answer is read through, and the error a refused bind raises.
 *
 * The probe-socket double and the demuxer double each import this module by value, so both refuse the same scripted answers and raise the same refused-bind error
 * rather than copies of them. Each export is internal, so the testing entry leaves this module out and exposes none of it.
 *
 * @module
 */
import { HIGHEST_UDP_PORT } from "./rtp-port.ts";
import type { Nullable } from "../util.ts";

/**
 * Check the port a scripted answer completes a bind on against what a kernel grants: a whole number from 1 to 65535 and, for a bind to a specific port, that
 * port itself. Every socket double the package ships reads its scripted ports through this one check, so the doubles refuse the same answers and none of them
 * reports a bind no kernel would grant.
 *
 * @param check               - The answer and the bind it completes.
 * @param check.answer        - The port the scripted answer completes the bind on.
 * @param check.double        - The name of the double that read the answer, which opens the error's message.
 * @param check.requestedPort - The port the bind asked for: `0` for a kernel-assigned ephemeral port, any other value for that specific port.
 *
 * @returns An `Error` naming the port no kernel would grant, and `null` when a kernel could grant it.
 *
 * @category Testing
 *
 * @internal
 */
export function bindAnswerError({ answer, double, requestedPort }: { answer: number; double: string; requestedPort: number }): Nullable<Error> {

  // The highest port UDP carries is the highest a bind can complete on.
  if(!Number.isInteger(answer) || (answer < 1) || (answer > HIGHEST_UDP_PORT)) {

    return new Error(double + ": the kernel binds a port from 1 to 65535, so a bind cannot complete on " + String(answer) + ".");
  }

  if((requestedPort !== 0) && (answer !== requestedPort)) {

    return new Error(double + ": a specific-port bind completes on the port it asked for, so it cannot complete on " + String(answer) + ".");
  }

  return null;
}

/**
 * The error a socket double answers a refused bind with: an `Error` carrying `code` `"EADDRINUSE"`, `syscall` `"bind"` and the `port` asked for, as a bind the
 * kernel refuses because the port is taken carries them. The address family is not modeled, so the message names the IPv4 any-address whatever the family asked.
 *
 * @param port - The port the refused bind asked for.
 *
 * @returns The refused bind's error.
 *
 * @category Testing
 *
 * @internal
 */
export function refusedBindError(port: number): Error & { readonly code: "EADDRINUSE"; readonly port: number; readonly syscall: "bind" } {

  return Object.assign(new Error("bind EADDRINUSE 0.0.0.0:" + port.toString()), { code: "EADDRINUSE", port, syscall: "bind" } as const);
}
