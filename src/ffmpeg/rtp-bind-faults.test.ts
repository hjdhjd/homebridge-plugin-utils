/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ffmpeg/rtp-bind-faults.test.ts: Unit tests for the bind faults the socket doubles share - the error a refused bind raises.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { refusedBindError } from "./rtp-bind-faults.ts";

// The invented port the row hands the error. No row binds it.
const PORT = 50010;

describe("refusedBindError", () => {

  test("builds an Error carrying EADDRINUSE, bind and the port it is handed, its message naming the IPv4 any-address and that port", () => {

    const { code, message, port, syscall } = refusedBindError(PORT);

    assert.deepEqual({ code, message, port, syscall }, { code: "EADDRINUSE", message: "bind EADDRINUSE 0.0.0.0:" + PORT.toString(), port: PORT, syscall: "bind" });
  });
});
