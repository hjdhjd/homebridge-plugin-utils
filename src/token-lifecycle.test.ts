/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * token-lifecycle.test.ts: Unit tests for TokenLifecycle - option validation, one acquisition however many calls arrive and wherever they come from, lazy renewal at
 * the margin on the monotonic clock, a refused renewal signing in within the same acquisition, a passing failure keeping what is held, every way the held state is
 * invalidated, the refresh-token save ordered before any caller holds the new access token, and the sign-in hold.
 *
 * The plugin's requests are stand-ins the rows answer by hand, so every row acts while a request is demonstrably in flight rather than hopefully so, and the clock is
 * a TestClock, so every expiry and hold boundary is read to the millisecond.
 */
import type { TokenAnswer, TokenGrant, TokenLifecycleOptions } from "./token-lifecycle.ts";
import { assertNoUnhandledRejections, settle } from "./testing/index.ts";
import { describe, test } from "node:test";
import type { Nullable } from "./util.ts";
import { TestClock } from "./clock-double.ts";
import { TokenLifecycle } from "./token-lifecycle.ts";
import assert from "node:assert/strict";

// The plugin's own description of a failure, as a row's requests answer it.
interface Failure {

  reason: string;
}

// The renewal margin and grant lifetime every row uses, in seconds, and how long after a grant its token comes inside the margin, in the clock's milliseconds.
const MARGIN = 60;
const LIFETIME = 3600;
const RENEWS_AFTER = (LIFETIME - MARGIN) * 1000;

/* A stand-in for one of the plugin's requests. Each call records what it was handed and parks until the row answers it, and `onCall` runs inside the call itself, for
 * a row that acts from within the plugin's function. `throwNext` makes the next call throw synchronously rather than answer.
 */
class ParkedRequest<Args extends unknown[]> {

  public readonly calls: Args[] = [];
  public onCall: (() => void) | undefined;
  public throwNext: Error | undefined;
  readonly #parked: PromiseWithResolvers<TokenGrant<Failure>>[] = [];

  public readonly fn = (...args: Args): Promise<TokenGrant<Failure>> => {

    this.calls.push(args);
    this.onCall?.();

    const fault = this.throwNext;

    if(fault !== undefined) {

      this.throwNext = undefined;

      throw fault;
    }

    const parked = Promise.withResolvers<TokenGrant<Failure>>();

    this.#parked.push(parked);

    return parked.promise;
  };

  public get parked(): number {

    return this.#parked.length;
  }

  public answer(grant: TokenGrant<Failure>): void {

    this.#next().resolve(grant);
  }

  public fail(error: Error): void {

    this.#next().reject(error);
  }

  #next(): PromiseWithResolvers<TokenGrant<Failure>> {

    const next = this.#parked.shift();

    assert.ok(next, "a request is parked for the row to answer");

    return next;
  }
}

interface Harness {

  clock: TestClock;
  renew: ParkedRequest<[string]>;
  saved: string[];
  signIn: ParkedRequest<[]>;
  tokens: TokenLifecycle<Failure>;
}

// A lifecycle over a TestClock and parked requests, saving each refresh token it is handed into `saved`. A row overrides any option it is about.
function harness(options: Partial<TokenLifecycleOptions<Failure>> = {}): Harness {

  const clock = new TestClock();
  const renew = new ParkedRequest<[string]>();
  const saved: string[] = [];
  const signIn = new ParkedRequest<[]>();
  const tokens = new TokenLifecycle<Failure>({

    clock,
    onRefreshToken: (refreshToken: string): void => {

      saved.push(refreshToken);
    },
    renew: renew.fn,
    renewalMargin: MARGIN,
    signIn: signIn.fn,
    ...options
  });

  return { clock, renew, saved, signIn, tokens };
}

function granted(accessToken: string, refreshToken?: string, lifetime = LIFETIME): TokenGrant<Failure> {

  return { accessToken, kind: "granted", lifetime, ...((refreshToken === undefined) ? {} : { refreshToken }) };
}

function refused(reason: string): TokenGrant<Failure> {

  return { failure: { reason }, kind: "refused" };
}

function transient(reason: string): TokenGrant<Failure> {

  return { failure: { reason }, kind: "transient" };
}

function answered(accessToken: string): TokenAnswer<Failure> {

  return { accessToken, kind: "granted" };
}

// Run one acquisition whose sign-in is granted `accessToken` and `refreshToken`, with no refresh token for a null one, and read its answer.
async function signedIn(h: Harness, accessToken = "A1", refreshToken: Nullable<string> = "R1", lifetime = LIFETIME): Promise<TokenAnswer<Failure>> {

  const answer = h.tokens.acquire();

  h.signIn.answer(granted(accessToken, refreshToken ?? undefined, lifetime));

  return answer;
}

// Run one acquisition whose renewal is granted `accessToken` and `refreshToken`, and read its answer.
async function renewed(h: Harness, accessToken: string, refreshToken?: string, lifetime = LIFETIME): Promise<TokenAnswer<Failure>> {

  const answer = h.tokens.acquire();

  h.renew.answer(granted(accessToken, refreshToken, lifetime));

  return answer;
}

// Whether a promise has settled once every continuation already queued has run, read without awaiting it.
async function isSettled(promise: Promise<unknown>): Promise<boolean> {

  let settled = false;

  const mark = (): void => {

    settled = true;
  };

  void promise.then(mark, mark);
  await settle();

  return settled;
}

describe("TokenLifecycle - construction", () => {

  test("refuses a renewal margin that is not a positive, finite number of seconds", () => {

    for(const renewalMargin of [ 0, -1, Number.NaN, Number.POSITIVE_INFINITY ]) {

      assert.throws(() => harness({ renewalMargin }), { message: "TokenLifecycle: `renewalMargin` must be a positive, finite number of seconds.", name: "TypeError" });
    }
  });

  test("refuses a sign-in hold that is not greater than zero, and accepts Infinity", () => {

    for(const signInHold of [ 0, -1, Number.NaN ]) {

      assert.throws(() => harness({ signInHold }), { message: "TokenLifecycle: `signInHold` must be a positive number of seconds.", name: "TypeError" });
    }

    assert.doesNotThrow(() => harness({ signInHold: Number.POSITIVE_INFINITY }));
    assert.doesNotThrow(() => harness({ signInHold: 0.5 }));
  });

  test("reads the system clock when none is injected", async () => {

    const h = harness({ clock: undefined });

    assert.deepEqual(await signedIn(h), answered("A1"));
    assert.deepEqual(await h.tokens.acquire(), answered("A1"), "an hour-long token answers the next call on real time");
    assert.equal(h.signIn.calls.length, 1);
  });
});

describe("TokenLifecycle - acquire()", () => {

  test("joins an acquisition in flight, so concurrent calls run one sign-in and read one promise", async () => {

    const h = harness();
    const first = h.tokens.acquire();
    const second = h.tokens.acquire();

    assert.equal(second, first, "the second call joins the first");
    assert.equal(h.signIn.calls.length, 1, "one sign-in serves every caller");

    h.signIn.answer(granted("A1", "R1"));

    assert.deepEqual(await first, answered("A1"));
  });

  test("holds the pending promise before signIn is called, so a call from inside it joins rather than starting a second", async () => {

    const h = harness();
    let inner: Promise<TokenAnswer<Failure>> | undefined;

    h.signIn.onCall = (): void => {

      inner = h.tokens.acquire();
    };

    const outer = h.tokens.acquire();

    assert.equal(inner, outer, "the call made from inside signIn joins the acquisition that called it");
    assert.equal(h.signIn.calls.length, 1);

    h.signIn.answer(granted("A1", "R1"));

    assert.deepEqual(await outer, answered("A1"));
  });

  test("holds the pending promise before renew is called, so a call from inside it joins rather than starting a second", async () => {

    const h = harness({ refreshToken: "R0" });
    let inner: Promise<TokenAnswer<Failure>> | undefined;

    h.renew.onCall = (): void => {

      inner = h.tokens.acquire();
    };

    const outer = h.tokens.acquire();

    assert.equal(inner, outer, "the call made from inside renew joins the acquisition that called it");
    assert.equal(h.renew.calls.length, 1);

    h.renew.answer(granted("A1", "R1"));

    assert.deepEqual(await outer, answered("A1"));
  });

  test("keeps the acquisition in flight through the sign-in after a refused renewal, so a call made then joins it", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const outer = h.tokens.acquire();

    h.renew.answer(refused("invalid_grant"));
    await settle();

    assert.equal(h.signIn.calls.length, 2, "the refused renewal has reached its sign-in");
    assert.equal(h.tokens.acquire(), outer, "a call made during that sign-in joins the acquisition");
    assert.equal(h.signIn.calls.length, 2, "and starts no sign-in of its own");

    h.signIn.answer(granted("A2", "R2"));

    assert.deepEqual(await outer, answered("A2"));
  });

  test("keeps the acquisition in flight through a 401 reported during a renewal, so a call made then joins it", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const outer = h.tokens.acquire();

    h.tokens.invalidate("A1");

    assert.equal(h.tokens.acquire(), outer, "a call made after the refusal joins the renewal in flight");
    assert.equal(h.renew.calls.length, 1, "and starts no renewal of its own");

    h.renew.answer(granted("A2", "R2"));

    assert.deepEqual(await outer, answered("A2"));
  });

  test("answers an access token outside the renewal margin with nothing requested", async () => {

    const h = harness();

    await signedIn(h);

    assert.deepEqual(await h.tokens.acquire(), answered("A1"));
    assert.equal(h.signIn.calls.length, 1);
    assert.equal(h.renew.calls.length, 0);
  });

  test("renews a held refresh token and holds the new tokens", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    assert.deepEqual(await renewed(h, "A2", "R2"), answered("A2"));
    assert.deepEqual(h.renew.calls, [["R1"]], "the renewal presents the refresh token held");
    assert.deepEqual(await h.tokens.acquire(), answered("A2"), "the renewed token is held and answered");
    assert.equal(h.renew.calls.length, 1);
  });

  test("renews exactly at the margin on the monotonic clock and not one millisecond before", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER - 1);

    assert.deepEqual(await h.tokens.acquire(), answered("A1"), "one millisecond before the margin the token is answered");
    assert.equal(h.renew.calls.length, 0);

    h.clock.advance(1);

    const answer = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "at the margin the token is renewed");

    h.renew.answer(granted("A2", "R2"));

    assert.deepEqual(await answer, answered("A2"));
  });

  test("signs in within the same acquisition when the renewal is refused", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const answer = h.tokens.acquire();

    h.renew.answer(refused("invalid_grant"));

    await settle();

    assert.equal(h.signIn.calls.length, 2, "the refused renewal signs in");

    h.signIn.answer(granted("A2", "R2"));

    assert.deepEqual(await answer, answered("A2"), "the call that needed a token gets the sign-in's");
  });

  test("answers the refusal when the sign-in after a refused renewal is refused, and holds no refresh token after it", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const answer = h.tokens.acquire();

    h.renew.answer(refused("invalid_grant"));
    await settle();
    h.signIn.answer(refused("bad password"));

    assert.deepEqual(await answer, { failure: { reason: "bad password" }, kind: "refused" }, "a refused sign-in answers its refusal, not the token still held");

    const next = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "the refused refresh token is not presented again");
    assert.equal(h.signIn.calls.length, 3, "the next call signs in");

    h.signIn.answer(granted("A2", "R2"));
    await next;
  });

  test("answers the unexpired access token when a renewal fails for a passing reason, without signing in, and renews again on the next call", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const answer = h.tokens.acquire();

    h.renew.answer(transient("503"));

    assert.deepEqual(await answer, answered("A1"), "the held token has not expired");
    assert.equal(h.signIn.calls.length, 1, "a passing failure does not sign in");

    const next = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [ ["R1"], ["R1"] ], "everything held is kept, so the next call renews with the same refresh token");

    h.renew.answer(granted("A2", "R2"));

    assert.deepEqual(await next, answered("A2"));
  });

  test("answers transient when a renewal fails for a passing reason once the access token has expired, without signing in", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance((LIFETIME * 1000) - 1);

    const before = h.tokens.acquire();

    h.renew.answer(transient("503"));

    assert.deepEqual(await before, answered("A1"), "one millisecond before expiry the held token is answered");

    h.clock.advance(1);

    const at = h.tokens.acquire();

    h.renew.answer(transient("503"));

    assert.deepEqual(await at, { failure: { reason: "503" }, kind: "transient" }, "at expiry the passing failure is answered");
    assert.equal(h.signIn.calls.length, 1, "a passing failure does not sign in");
  });

  test("signs in when no refresh token is held", async () => {

    const h = harness();
    const answer = h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 1);
    assert.equal(h.renew.calls.length, 0);

    h.signIn.answer(granted("A1", "R1"));

    assert.deepEqual(await answer, answered("A1"));
  });

  test("answers the unexpired access token when a sign-in fails for a passing reason, and transient when none is held", async () => {

    const h = harness();
    const first = h.tokens.acquire();

    h.signIn.answer(transient("timeout"));

    assert.deepEqual(await first, { failure: { reason: "timeout" }, kind: "transient" }, "with nothing held the passing failure is answered");

    await signedIn(h, "A1", null);
    h.clock.advance(RENEWS_AFTER);

    const second = h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 3, "with no refresh token held, a sign-in renews the token inside the margin");

    h.signIn.answer(transient("timeout"));

    assert.deepEqual(await second, answered("A1"), "the held token has not expired");
  });

  test("answers a zero lifetime to the call that fetched it and renews on the next call", async () => {

    const h = harness();

    assert.deepEqual(await signedIn(h, "A1", "R1", 0), answered("A1"));

    const next = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [["R1"]], "the next call renews with no time passing");

    h.renew.answer(granted("A2", "R2"));
    await next;
  });

  test("reads a NaN lifetime as expired", async () => {

    const h = harness();

    assert.deepEqual(await signedIn(h, "A1", "R1", Number.NaN), answered("A1"));

    const next = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "a NaN lifetime is inside the margin, so the next call renews");

    h.renew.answer(transient("503"));

    assert.deepEqual(await next, { failure: { reason: "503" }, kind: "transient" }, "a NaN lifetime has expired, so a passing failure answers transient");
  });

  test("keeps the presented refresh token when a renewal returns none, and holds none when a sign-in returns none", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A2");
    h.clock.advance(RENEWS_AFTER);

    const third = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [ ["R1"], ["R1"] ], "a renewal that returned no refresh token keeps the one it presented");

    h.renew.answer(refused("invalid_grant"));
    await settle();
    h.signIn.answer(granted("A3"));
    await third;
    h.clock.advance(RENEWS_AFTER);

    const fourth = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 2, "a sign-in that returned no refresh token holds none, so nothing is renewed");
    assert.equal(h.signIn.calls.length, 3, "the next call signs in");

    h.signIn.answer(granted("A4", "R4"));
    await fourth;
  });
});

describe("TokenLifecycle - what invalidates the state", () => {

  test("the access token ages out: the next call renews by the margin check, with nothing armed on the clock", async () => {

    const h = harness();

    await signedIn(h);

    assert.equal(h.clock.pending, 0, "no timer is armed for renewal");

    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A2", "R2");

    assert.equal(h.clock.pending, 0);
    assert.deepEqual(h.clock.requested, [], "nothing was ever asked of the clock but readings");
  });

  test("the host sleeps and the monotonic clock stops: the service's 401 through invalidate() makes the next call renew", async () => {

    const h = harness();

    await signedIn(h);

    // The token reads as fresh, because the clock did not count the sleep, but the service has expired it.
    h.tokens.invalidate("A1");

    const answer = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [["R1"]], "the refused token is not answered again");

    h.renew.answer(granted("A2", "R2"));

    assert.deepEqual(await answer, answered("A2"));
  });

  test("the wall clock is stepped: nothing changes, because expiry is held on the monotonic reading", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.stepWall(LIFETIME * 2000);

    assert.deepEqual(await h.tokens.acquire(), answered("A1"), "a forward step does not age the token");

    h.clock.stepWall(-LIFETIME * 4000);
    h.clock.advance(RENEWS_AFTER - 1);

    assert.deepEqual(await h.tokens.acquire(), answered("A1"), "a backward step does not hold the token past its margin");
    assert.equal(h.renew.calls.length, 0);

    h.clock.advance(1);

    const answer = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "the renewal comes at the margin on the monotonic clock");

    h.renew.answer(granted("A2", "R2"));
    await answer;
  });

  test("a 401 on the held token drops the access token and keeps the refresh token", async () => {

    const h = harness();

    await signedIn(h);
    h.tokens.invalidate("A1");

    const answer = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [["R1"]], "the refresh token is kept and renewed with");
    assert.equal(h.signIn.calls.length, 1, "no sign-in is needed");

    h.renew.answer(granted("A2", "R2"));

    assert.deepEqual(await answer, answered("A2"));
  });

  test("a late 401 for a token that already has a successor changes nothing", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A2", "R2");
    h.tokens.invalidate("A1");

    assert.deepEqual(await h.tokens.acquire(), answered("A2"), "the refused token's successor stands");
    assert.equal(h.renew.calls.length, 1);
  });

  test("a 401 while a renewal is in flight leaves nothing for a passing failure to restore", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const answer = h.tokens.acquire();

    h.tokens.invalidate("A1");
    h.renew.answer(transient("503"));

    assert.deepEqual(await answer, { failure: { reason: "503" }, kind: "transient" }, "the refused token is not answered");

    const next = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [ ["R1"], ["R1"] ], "the refresh token is kept");

    h.renew.answer(granted("A2", "R2"));
    await next;
  });

  test("a renewal granted after a 401 on the token it was renewing follows that refusal, so a 401 for the new token signs in", async () => {

    const h = harness();

    await signedIn(h);
    h.clock.advance(RENEWS_AFTER);

    const answer = h.tokens.acquire();

    h.tokens.invalidate("A1");
    h.renew.answer(granted("A2", "R2"));
    await answer;
    h.tokens.invalidate("A2");

    const next = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "the refresh token is dropped beside the second refused token");
    assert.equal(h.signIn.calls.length, 2, "the next call signs in");

    h.signIn.answer(granted("A3", "R3"));
    await next;
  });

  test("a 401 on a token that followed a refused token drops the refresh token too, so the next call signs in", async () => {

    const h = harness();

    await signedIn(h);
    h.tokens.invalidate("A1");
    await renewed(h, "A2", "R2");
    h.tokens.invalidate("A2");

    const answer = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "the renewed token was refused as well, so renewing again is not tried");
    assert.equal(h.signIn.calls.length, 2, "the next call signs in");

    h.signIn.answer(granted("A3", "R3"));

    assert.deepEqual(await answer, answered("A3"));
  });

  test("a grant from renewing a held token clears that mark, so a 401 after it keeps the refresh token", async () => {

    const h = harness();

    await signedIn(h);
    h.tokens.invalidate("A1");
    await renewed(h, "A2", "R2");
    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A3", "R3");
    h.tokens.invalidate("A3");

    const answer = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [ ["R1"], ["R2"], ["R3"] ], "the token aged out rather than being refused, so one refusal of its successor renews");
    assert.equal(h.signIn.calls.length, 1);

    h.renew.answer(granted("A4", "R4"));
    await answer;
  });

  test("a sign-in that follows a refused token carries the mark, so a 401 for the new token signs in again", async () => {

    const h = harness();

    await signedIn(h);
    h.tokens.invalidate("A1");
    await renewed(h, "A2", "R2");
    h.tokens.invalidate("A2");
    await signedIn(h, "A3", "R3");
    h.tokens.invalidate("A3");

    const answer = h.tokens.acquire();

    assert.equal(h.renew.calls.length, 1, "the refresh token beside a refused token that followed a refusal is not presented");
    assert.equal(h.signIn.calls.length, 3);

    h.signIn.answer(granted("A4", "R4"));
    await answer;
  });

  test("a sign-in that replaces a marked token that aged out clears the mark, so a 401 after it keeps the refresh token", async () => {

    const h = harness();

    await signedIn(h);
    h.tokens.invalidate("A1");
    await renewed(h, "A2", "R2");
    h.clock.advance(RENEWS_AFTER);

    // A2 followed a refusal but was never refused itself. It ages into the margin, its renewal is refused, and the sign-in that takes its place replaces it.
    const replaced = h.tokens.acquire();

    h.renew.answer(refused("invalid_grant"));
    await settle();
    h.signIn.answer(granted("A3", "R3"));

    assert.deepEqual(await replaced, answered("A3"));

    h.tokens.invalidate("A3");

    const answer = h.tokens.acquire();

    assert.deepEqual(h.renew.calls, [ ["R1"], ["R2"], ["R3"] ], "one 401 on the replacement renews with its refresh token");
    assert.equal(h.signIn.calls.length, 2, "rather than signing in again");

    h.renew.answer(granted("A4", "R4"));

    assert.deepEqual(await answer, answered("A4"));
  });

  test("renew() throws: the acquisition rejects with that fault and the state returns to what was held", async () => {

    await assertNoUnhandledRejections(async () => {

      const h = harness();
      const fault = new Error("renew threw");

      await signedIn(h);
      h.clock.advance(RENEWS_AFTER);
      h.renew.throwNext = fault;

      await assert.rejects(h.tokens.acquire(), fault);

      const next = h.tokens.acquire();

      assert.deepEqual(h.renew.calls, [ ["R1"], ["R1"] ], "the state is not left acquiring, and the refresh token is still held");

      h.renew.answer(transient("503"));

      assert.deepEqual(await next, answered("A1"), "the access token is still held");
    });
  });

  test("signIn() throws: the acquisition rejects with that fault and the state returns to what was held", async () => {

    await assertNoUnhandledRejections(async () => {

      const h = harness();
      const fault = new Error("signIn threw");

      h.signIn.throwNext = fault;

      await assert.rejects(h.tokens.acquire(), fault);

      const next = h.tokens.acquire();

      assert.equal(h.signIn.calls.length, 2, "the state is not left acquiring");

      h.signIn.answer(granted("A1", "R1"));

      assert.deepEqual(await next, answered("A1"));
    });
  });

  test("signIn() rejects: the acquisition rejects with that fault and the state returns to what was held, as the refused renewal left it", async () => {

    await assertNoUnhandledRejections(async () => {

      const h = harness();
      const fault = new Error("signIn rejected");

      await signedIn(h);
      h.clock.advance(RENEWS_AFTER);

      const answer = h.tokens.acquire();

      h.renew.answer(refused("invalid_grant"));
      await settle();
      h.signIn.fail(fault);

      await assert.rejects(answer, fault);

      const next = h.tokens.acquire();

      assert.equal(h.renew.calls.length, 1, "the refused refresh token stays dropped");
      assert.equal(h.signIn.calls.length, 3, "the state is not left acquiring");

      h.signIn.answer(transient("timeout"));

      assert.deepEqual(await next, answered("A1"), "the access token is still held");
    });
  });

  test("onRefreshToken() throws: the new tokens are held and the acquisition rejects with the fault", async () => {

    await assertNoUnhandledRejections(async () => {

      const fault = new Error("save failed");
      const h = harness({

        onRefreshToken: (): void => {

          throw fault;
        }
      });

      const answer = h.tokens.acquire();

      h.signIn.answer(granted("A1", "R1"));

      await assert.rejects(answer, fault);

      assert.deepEqual(await h.tokens.acquire(), answered("A1"), "the service has retired the earlier tokens, so the new ones are held");
      assert.equal(h.signIn.calls.length, 1);
    });
  });

  test("the process restarts: a lifecycle built from the saved refresh token renews, and no sign-in hold carries over", async () => {

    const before = harness({ signInHold: Number.POSITIVE_INFINITY });
    const refusal = before.tokens.acquire();

    before.signIn.answer(refused("bad password"));
    await refusal;

    const restarted = harness({ refreshToken: "R1", signInHold: Number.POSITIVE_INFINITY });
    const renewal = restarted.tokens.acquire();

    assert.deepEqual(restarted.renew.calls, [["R1"]], "the saved refresh token renews rather than signing in");

    restarted.renew.answer(refused("invalid_grant"));
    await settle();

    assert.equal(restarted.signIn.calls.length, 1, "the earlier process's hold does not stand in this one");

    restarted.signIn.answer(granted("A1", "R2"));

    assert.deepEqual(await renewal, answered("A1"));
  });

  test("the process dies between a renewal and its save: the next start's renewal is refused and it signs in once", async () => {

    const h = harness({ refreshToken: "R-dead" });
    const answer = h.tokens.acquire();

    h.renew.answer(refused("invalid_grant"));
    await settle();
    h.signIn.answer(granted("A1", "R1"));

    assert.deepEqual(await answer, answered("A1"));
    assert.deepEqual(h.renew.calls, [["R-dead"]]);
    assert.equal(h.signIn.calls.length, 1, "one sign-in replaces the dead token");
    assert.deepEqual(h.saved, ["R1"], "the replacement is saved");
  });
});

describe("TokenLifecycle - onRefreshToken", () => {

  test("settles before any caller holds the new access token", async () => {

    const save = Promise.withResolvers<undefined>();
    const handed: string[] = [];
    const h = harness({

      onRefreshToken: async (refreshToken: string): Promise<void> => {

        handed.push(refreshToken);
        await save.promise;
      }
    });

    const first = h.tokens.acquire();
    const second = h.tokens.acquire();

    h.signIn.answer(granted("A1", "R1"));

    assert.equal(await isSettled(first), false, "the first caller waits on the save");
    assert.deepEqual(handed, ["R1"], "the save is in flight");
    assert.equal(h.tokens.acquire(), first, "a call made during the save joins the acquisition rather than reading the new token");
    assert.equal(await isSettled(second), false, "the joined caller waits on the save too");

    save.resolve(undefined);

    assert.deepEqual(await first, answered("A1"));
    assert.deepEqual(await second, answered("A1"));
  });

  test("runs only when the refresh token changed: the first sign-in's and a replacement, never an unchanged or absent one", async () => {

    const h = harness();

    await signedIn(h);

    assert.deepEqual(h.saved, ["R1"], "the first sign-in's refresh token is saved");

    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A2", "R1");
    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A3");

    assert.deepEqual(h.saved, ["R1"], "an unchanged or absent refresh token is not saved again");

    h.clock.advance(RENEWS_AFTER);
    await renewed(h, "A4", "R2");

    assert.deepEqual(h.saved, [ "R1", "R2" ], "a replacement is saved");
  });
});

describe("TokenLifecycle - the sign-in hold", () => {

  test("with no hold, a refused sign-in is tried again on the next call", async () => {

    const h = harness();
    const first = h.tokens.acquire();

    h.signIn.answer(refused("bad password"));

    assert.deepEqual(await first, { failure: { reason: "bad password" }, kind: "refused" });

    const second = h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 2, "the next call signs in again");

    h.signIn.answer(refused("bad password"));
    await second;
  });

  test("with a hold, the stored refusal is answered and no sign-in is made while it stands", async () => {

    const h = harness({ signInHold: 300 });
    const first = h.tokens.acquire();

    h.signIn.answer(refused("bad password"));
    await first;
    h.clock.advance(150000);

    assert.deepEqual(await h.tokens.acquire(), { failure: { reason: "bad password" }, kind: "refused" }, "the stored refusal is answered");
    assert.equal(h.signIn.calls.length, 1, "no sign-in is made while the hold stands");
  });

  test("the hold ends at its reading", async () => {

    const h = harness({ signInHold: 300 });
    const first = h.tokens.acquire();

    h.signIn.answer(refused("bad password"));
    await first;
    h.clock.advance(299999);
    await h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 1, "one millisecond before its end the hold stands");

    h.clock.advance(1);

    const answer = h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 2, "at its end the hold has ended");

    h.signIn.answer(granted("A1", "R1"));

    assert.deepEqual(await answer, answered("A1"));
  });

  test("an Infinity hold stands however long the process runs", async () => {

    const h = harness({ signInHold: Number.POSITIVE_INFINITY });
    const first = h.tokens.acquire();

    h.signIn.answer(refused("locked"));
    await first;
    h.clock.advance(365 * 24 * 3600 * 1000);

    assert.deepEqual(await h.tokens.acquire(), { failure: { reason: "locked" }, kind: "refused" });
    assert.equal(h.signIn.calls.length, 1);
  });

  test("a sign-in that fails for a passing reason never starts the hold", async () => {

    const h = harness({ signInHold: 300 });
    const first = h.tokens.acquire();

    h.signIn.answer(transient("timeout"));
    await first;

    const second = h.tokens.acquire();

    assert.equal(h.signIn.calls.length, 2, "the next call signs in");

    h.signIn.answer(granted("A1", "R1"));
    await second;
  });
});
