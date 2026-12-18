/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * token-lifecycle.ts: A holder for a plugin's OAuth access and refresh tokens - one acquisition at a time, lazy renewal on the monotonic clock, and a sign-in when a
 * renewal is refused - that leaves every request and what a failure means to the plugin.
 */

/**
 * A holder for a plugin's OAuth access and refresh tokens that leaves every request and what a failure means to the plugin.
 *
 * A plugin talking to a cloud API behind OAuth holds a short-lived access token, renews it with a refresh token, and signs in with the account's credentials when
 * renewal is not possible. The rules for doing that safely are the same whatever the service: one acquisition at a time however many calls need a token, renewal a
 * margin before expiry, a refused renewal falling back to a sign-in, a renewal that failed for a passing reason keeping what is held, a refused access token dropped
 * without losing the refresh token, a new refresh token saved before it is used, and an optional pause after a refused sign-in so repeated attempts cannot lock
 * the account. This module owns those rules. The plugin supplies the requests, says whether each was granted, refused or failed for a passing reason, and keeps
 * every endpoint, budget, log line and reading of what went wrong.
 *
 * A token endpoint is best reached through a dispatcher built with `retry: false`. An OAuth token endpoint refuses a grant with a 400, which
 * {@link api-dispatcher!API_RETRY_STATUS_CODES | API_RETRY_STATUS_CODES} lists, so on the default retry policy a refused grant reaches the plugin as the
 * transport's retry error, carrying the status but not the reply that says what was refused, and a policy that adds `POST` to the methods it retries would send
 * the grant again, which for a sign-in counts toward a lockout. With retries off, every reply reaches the plugin whole, for it to read as granted, refused or
 * transient.
 *
 * @module
 */
import type { Clock } from "./clock.ts";
import type { Nullable } from "./util.ts";
import { assertPositiveFinite } from "./util.ts";
import { systemClock } from "./clock.ts";

/**
 * What a plugin's `renew` and `signIn` functions answer: a grant, or a failure in the plugin's own terms.
 *
 * - `granted` carries the access token, its `lifetime` in seconds as the token endpoint states it, and the refresh token the endpoint returned, if any. A grant
 *   that states no lifetime passes `0`: the token serves the call that fetched it, and the next call renews.
 * - `refused` says the endpoint rejected what was presented: a refresh token it does not honor, or credentials it does not accept.
 * - `transient` says the request failed for a reason that says nothing about what was presented, such as a network fault, a rate limit or a server error.
 *
 * @typeParam Failure - The plugin's own description of a failure, handed through untouched to the caller of {@link TokenLifecycle.acquire}. The lifecycle never
 *                      reads it.
 *
 * @category Utilities
 */
export type TokenGrant<Failure> = { accessToken: string; kind: "granted"; lifetime: number; refreshToken?: string } |
  { failure: Failure; kind: "refused" | "transient" };

/**
 * What {@link TokenLifecycle.acquire} answers: an access token to send, or the failure that left none to send.
 *
 * A `refused` answer is a sign-in the endpoint refused, or the refusal a sign-in hold still answers. A `transient` answer is a request that failed for a passing
 * reason while no unexpired access token was held to answer in its place.
 *
 * @typeParam Failure - The plugin's own description of a failure, as its `renew` or `signIn` answered it.
 *
 * @category Utilities
 */
export type TokenAnswer<Failure> = { accessToken: string; kind: "granted" } | { failure: Failure; kind: "refused" | "transient" };

/**
 * Construction options for {@link TokenLifecycle}. Every duration is in seconds, the unit a token endpoint states a lifetime in.
 *
 * @typeParam Failure - The plugin's own description of a failure, which its `renew` and `signIn` answer and {@link TokenLifecycle.acquire} hands back.
 *
 * @category Utilities
 */
export interface TokenLifecycleOptions<Failure> {

  /**
   * The time source expiry and the sign-in hold are measured on. Defaults to {@link systemClock}; a test injects a `TestClock`. The lifecycle takes only its
   * monotonic reading, so a wall-clock step changes nothing, and arms nothing on it.
   */
  clock?: Clock;

  /**
   * Save a refresh token. It is called whenever the refresh token held becomes a different token, the first sign-in's included, and awaited before any caller
   * receives the access token granted beside it, so a service that retires each refresh token as it issues the next never leaves the plugin holding only a dead one.
   * When it throws or rejects, the new tokens are held anyway, because the service has already retired the earlier ones, and the acquisition rejects with the fault.
   */
  onRefreshToken?: (refreshToken: string) => Promise<void> | void;

  /**
   * The refresh token the plugin saved, so a restart renews rather than signing in. Omitted, the first acquisition signs in.
   */
  refreshToken?: string;

  /**
   * Renew the tokens by presenting `refreshToken` to the token endpoint, answering what the endpoint granted or why it did not. A throw or a rejection ends the
   * acquisition with that fault and leaves what was held.
   */
  renew: (refreshToken: string) => Promise<TokenGrant<Failure>>;

  /**
   * How long before an access token expires, in seconds, it is renewed. Must be a positive, finite number.
   */
  renewalMargin: number;

  /**
   * Sign in with the account's credentials, answering what the token endpoint granted or why it did not. A throw or a rejection ends the acquisition with that
   * fault and leaves what was held.
   */
  signIn: () => Promise<TokenGrant<Failure>>;

  /**
   * How long, in seconds, a refused sign-in stands before another is attempted. While it stands, an acquisition that would sign in answers the stored refusal and
   * calls nothing. `Infinity` holds until the process restarts, and a sign-in that fails for a passing reason never starts a hold. Omitted, every acquisition that
   * needs a sign-in makes one. Must be greater than zero.
   */
  signInHold?: number;
}

// What is held while no acquisition is in flight: no access token, with or without a refresh token, or an access token with its expiry on the monotonic clock.
// `followsRefusal` on the empty arm says the next grant follows a token the service refused, and on the held arm that the held token itself did.
type TokenHeld = { followsRefusal: boolean; kind: "none"; refreshToken: Nullable<string> } |
  { accessToken: string; expiresAt: number; followsRefusal: boolean; kind: "valid"; refreshToken: Nullable<string> };

// The whole token state. An acquisition in flight carries the promise every caller joins and what it falls back to, which a refusal reported meanwhile can change.
type TokenState<Failure> = TokenHeld | { held: TokenHeld; kind: "acquiring"; pending: Promise<TokenAnswer<Failure>> };

// Every duration on the surface is in seconds and the clock reads milliseconds, so this is the one conversion between them.
function milliseconds(seconds: number): number {

  return seconds * 1000;
}

/**
 * A holder for a plugin's OAuth tokens: it answers an access token while one is good, renews it a margin before expiry, signs in when renewal is refused, and leaves
 * every request and what a failure means to the plugin's own functions.
 *
 * Every acquisition is single-flight. The first call that has to request a token starts an acquisition, and every call made while it runs joins it and reads the
 * same answer, so a burst of calls costs one grant. A call made from inside `renew`, `signIn` or `onRefreshToken` joins the acquisition that called it, so
 * awaiting one there never settles.
 *
 * Renewal is lazy. A call reads the held token's expiry against the clock's monotonic reading and renews once the token is within `renewalMargin` seconds of it, so
 * nothing is armed while the plugin is idle and a host that sleeps wakes to no backlog of renewals. A monotonic clock that stops across a suspend makes a token read
 * younger than it is, and the service's refusal of it reaches {@link TokenLifecycle.invalidate}, which handles it as it handles every refused token.
 *
 * A renewal the endpoint refuses drops the refresh token and signs in within the same acquisition, so the call that needed a token still gets one. A renewal or a
 * sign-in that fails for a passing reason keeps everything held and answers the held access token while it has not expired. A `renew` or `signIn` that throws or
 * rejects ends the acquisition with that fault and leaves what was held, and an `onRefreshToken` that does so ends it with the new tokens held, because the service
 * has already retired the earlier ones.
 *
 * The class holds no timer, listener or socket, so there is nothing to dispose, and it takes no signal, because the plugin's own functions bound and cancel their
 * requests. Each must always settle, because every caller waits on the acquisition in flight.
 *
 * @typeParam Failure - The plugin's own description of a failure, which its `renew` and `signIn` answer and {@link TokenLifecycle.acquire} hands back untouched.
 *
 * @example
 *
 * ```ts
 * import { TokenLifecycle, createApiDispatcher } from "homebridge-plugin-utils";
 *
 * const tokenDispatcher = createApiDispatcher({ origin: "https://auth.example.com", retry: false, userAgent: "my-plugin" });
 *
 * // The plugin's own requests, each answering granted, refused or transient from the endpoint's reply. The saved refresh token lets a restart renew.
 * const tokens = new TokenLifecycle({
 *
 *   onRefreshToken: (refreshToken) => this.saveRefreshToken(refreshToken),
 *   refreshToken: this.savedRefreshToken,
 *   renew: (refreshToken) => this.requestGrant(tokenDispatcher, { grant_type: "refresh_token", refresh_token: refreshToken }),
 *   renewalMargin: 60,
 *   signIn: () => this.requestGrant(tokenDispatcher, { grant_type: "password", password: this.password, username: this.username }),
 *   signInHold: 900
 * });
 *
 * const answer = await tokens.acquire();
 *
 * if(answer.kind === "granted") {
 *
 *   const response = await this.read({ authorization: "Bearer " + answer.accessToken });
 *
 *   // The service refused this access token, so the next acquisition renews or signs in rather than answering it again.
 *   if(response.statusCode === 401) {
 *
 *     tokens.invalidate(answer.accessToken);
 *   }
 * }
 * ```
 *
 * @category Utilities
 */
export class TokenLifecycle<Failure> {

  // The injected time source. Expiry and the sign-in hold are read on its monotonic reading alone.
  readonly #clock: Clock;

  // The plugin's save for a refresh token that changed, when it supplied one.
  readonly #onRefreshToken: TokenLifecycleOptions<Failure>["onRefreshToken"];

  // The renewal margin, in milliseconds.
  readonly #renewalMargin: number;

  // The plugin's renewal request.
  readonly #renew: TokenLifecycleOptions<Failure>["renew"];

  // The plugin's sign-in request.
  readonly #signIn: TokenLifecycleOptions<Failure>["signIn"];

  // How long a refused sign-in stands, in milliseconds, or null when the plugin asked for no hold.
  readonly #signInHold: Nullable<number>;

  /* The refusal a refused sign-in left standing and the monotonic reading it stands until, or null when none was left. It is held apart from the token state
   * because it is independent of it: a hold outlasts the tokens it was left beside, and no change to them ends it, while a granted sign-in does.
   */
  #standingRefusal: Nullable<{ answer: TokenAnswer<Failure>; until: number }> = null;

  /* The whole token state, as one value rather than a set of fields that would each answer part of the same question. An acquisition in flight cannot be held
   * beside an access token it would replace, and a refusal reported during one changes what that acquisition falls back to rather than what it is about to
   * grant. `#transition` is the one place it changes.
   */
  #state: TokenState<Failure>;

  /**
   * Build a token lifecycle. Construction requests nothing; the first {@link TokenLifecycle.acquire} does.
   *
   * @param options - See {@link TokenLifecycleOptions}.
   *
   * @throws `TypeError` if `renewalMargin` is not a positive, finite number, or if `signInHold` is given and is not greater than zero.
   */
  public constructor(options: TokenLifecycleOptions<Failure>) {

    const { clock = systemClock, onRefreshToken, refreshToken, renew, renewalMargin, signIn, signInHold } = options;

    assertPositiveFinite(renewalMargin, { optionName: "renewalMargin", owner: "TokenLifecycle", unit: "seconds" });

    // A hold of zero or less holds nothing, and `NaN` fails the comparison the same way, so each is refused here. `Infinity` passes, as the hold that stands
    // until the process restarts.
    if((signInHold !== undefined) && !(signInHold > 0)) {

      throw new TypeError("TokenLifecycle: `signInHold` must be a positive number of seconds.");
    }

    this.#clock = clock;
    this.#onRefreshToken = onRefreshToken;
    this.#renewalMargin = milliseconds(renewalMargin);
    this.#renew = renew;
    this.#signIn = signIn;
    this.#signInHold = (signInHold === undefined) ? null : milliseconds(signInHold);
    this.#state = { followsRefusal: false, kind: "none", refreshToken: refreshToken ?? null };
  }

  /**
   * Answer an access token to send, requesting one when none is good to send.
   *
   * An acquisition in flight is joined. An access token outside the renewal margin is answered with nothing requested. Otherwise a held refresh token is renewed,
   * and a refused renewal signs in within the same acquisition; with no refresh token held, a standing sign-in hold answers its refusal, and otherwise the
   * acquisition signs in. A renewal or sign-in that fails for a passing reason answers the held access token while it has not expired, and `transient` once it has.
   *
   * @returns The access token to send, or the failure that left none. Every caller joined to one acquisition reads the same promise.
   *
   * @throws Whatever `renew`, `signIn` or `onRefreshToken` threw or rejected with, for every caller joined to that acquisition.
   */
  public acquire(): Promise<TokenAnswer<Failure>> {

    const state = this.#state;

    if(state.kind === "acquiring") {

      return state.pending;
    }

    const now = this.#clock.monotonic();

    // A token is outside the margin only while its expiry is greater than the current reading plus the margin, so a `NaN` lifetime reads as one to renew.
    if((state.kind === "valid") && (state.expiresAt > (now + this.#renewalMargin))) {

      return Promise.resolve({ accessToken: state.accessToken, kind: "granted" });
    }

    const standing = this.#standingRefusal;

    // A hold stands only where a sign-in is next, which is wherever no refresh token is held.
    if((state.refreshToken === null) && (standing !== null) && (standing.until > now)) {

      return Promise.resolve(standing.answer);
    }

    /* The promise every caller joins is installed into the state before the acquisition starts, and the acquisition calls `renew` or `signIn` synchronously, so a
     * call made from inside one of them already finds the acquisition in flight and joins it rather than starting a second. Holding the promise before the work it
     * stands for has begun is what `Promise.withResolvers` is for.
     */
    const { promise, reject, resolve } = Promise.withResolvers<TokenAnswer<Failure>>();

    this.#transition({ held: state, kind: "acquiring", pending: promise });
    this.#acquisition(state.refreshToken).then(resolve, reject);

    return promise;
  }

  /**
   * Report that the service refused an access token, with an HTTP 401 reply or the like, so the next acquisition renews or signs in rather than answering it again.
   *
   * The refused token is named rather than implied, so a late refusal of a token that already has a successor is ignored and the successor stands. A refused token
   * that is held, or that the acquisition in flight would fall back to, is dropped and the refresh token kept, unless the refused token itself followed a refused
   * token. Renewal is then producing tokens the service will not accept, so the refresh token is dropped too and the next acquisition signs in.
   *
   * @param accessToken - The access token the service refused.
   */
  public invalidate(accessToken: string): void {

    const held = this.#held();

    if((held.kind !== "valid") || (held.accessToken !== accessToken)) {

      return;
    }

    this.#replaceHeld({ followsRefusal: true, kind: "none", refreshToken: held.followsRefusal ? null : held.refreshToken });
  }

  // Run one acquisition from the refresh token held when it started: renew with it when there is one, and sign in when there is none or the renewal was refused.
  async #acquisition(presented: Nullable<string>): Promise<TokenAnswer<Failure>> {

    if(presented !== null) {

      const renewal = await this.#request(() => this.#renew(presented));

      if(renewal.kind === "granted") {

        return this.#grant(renewal, presented);
      }

      if(renewal.kind === "transient") {

        return this.#fallBack(renewal);
      }

      // The endpoint refused the refresh token, so it is dropped from what this acquisition falls back to before the sign-in that takes its place.
      this.#replaceHeld({ ...this.#held(), refreshToken: null });
    }

    const signIn = await this.#request(() => this.#signIn());

    switch(signIn.kind) {

      case "granted": {

        this.#standingRefusal = null;

        return this.#grant(signIn, null);
      }

      case "refused": {

        if(this.#signInHold !== null) {

          this.#standingRefusal = { answer: { failure: signIn.failure, kind: "refused" }, until: this.#clock.monotonic() + this.#signInHold };
        }

        return this.#fallBack(signIn);
      }

      case "transient": {

        return this.#fallBack(signIn);
      }
    }
  }

  // End an acquisition that won no grant by returning the state to what is held. Only a transient failure answers the held access token, because a refusal says the
  // account itself was refused, while a passing failure says nothing about a token that has not yet expired.
  #fallBack(failure: Extract<TokenGrant<Failure>, { kind: "refused" | "transient" }>): TokenAnswer<Failure> {

    const held = this.#held();

    this.#transition(held);

    if((failure.kind === "transient") && (held.kind === "valid") && (held.expiresAt > this.#clock.monotonic())) {

      return { accessToken: held.accessToken, kind: "granted" };
    }

    return { failure: failure.failure, kind: failure.kind };
  }

  /* Hold a grant and answer its access token. The lifetime runs from the moment the grant arrived, so the time spent saving its refresh token is not added to it.
   *
   * `onRefreshToken` runs only when the refresh token the grant leaves held differs from the one held when it arrived, and the state stays acquiring until it
   * settles, so no caller holds the new access token before the replacement is saved. When it throws, the new tokens are held anyway, because the service has
   * already retired the earlier ones, and the fault rejects the acquisition. A grant that returns no refresh token holds `kept`: the one a renewal presented, and
   * none after a sign-in.
   *
   * A grant that replaces a held access token resets `followsRefusal`, whether a renewal or a sign-in won it, because a refused token is dropped from what is held
   * the moment it is reported, so a token still held aged out rather than being refused. A grant made while no access token is held follows what is held, so a
   * token granted after a refusal is marked as following one, and a refusal of it drops the refresh token as well.
   */
  async #grant(grant: Extract<TokenGrant<Failure>, { kind: "granted" }>, kept: Nullable<string>): Promise<TokenAnswer<Failure>> {

    const expiresAt = this.#clock.monotonic() + milliseconds(grant.lifetime);
    const refreshToken = grant.refreshToken ?? kept;

    try {

      if((refreshToken !== null) && (refreshToken !== this.#held().refreshToken)) {

        await this.#onRefreshToken?.(refreshToken);
      }
    } finally {

      const held = this.#held();

      this.#transition({ accessToken: grant.accessToken, expiresAt, followsRefusal: (held.kind === "valid") ? false : held.followsRefusal, kind: "valid",
        refreshToken });
    }

    return { accessToken: grant.accessToken, kind: "granted" };
  }

  // What the state falls back to: the held state of the acquisition in flight, or the state itself when none is in flight. Only the acquisition in flight moves the
  // state out of acquiring, so while it runs this reads what it started from as any refusal reported meanwhile has left it.
  #held(): TokenHeld {

    return (this.#state.kind === "acquiring") ? this.#state.held : this.#state;
  }

  // Replace what is held, inside the acquisition in flight when there is one, so that acquisition falls back to it.
  #replaceHeld(held: TokenHeld): void {

    const state = this.#state;

    this.#transition((state.kind === "acquiring") ? { held, kind: "acquiring", pending: state.pending } : held);
  }

  // Call the plugin's `renew` or `signIn`. A throw or a rejection returns the state to what is held, as any refusal reported meanwhile has left it, and rejects the
  // acquisition with the fault, so the state is never left acquiring.
  async #request(call: () => Promise<TokenGrant<Failure>>): Promise<TokenGrant<Failure>> {

    try {

      return await call();
    } catch(error) {

      this.#transition(this.#held());

      throw error;
    }
  }

  // The one place the token state changes.
  #transition(next: TokenState<Failure>): void {

    this.#state = next;
  }
}
