[**homebridge-plugin-utils**](README.md)

***

[Home](README.md) / token-lifecycle

# token-lifecycle

A holder for a plugin's OAuth access and refresh tokens that leaves every request and what a failure means to the plugin.

A plugin talking to a cloud API behind OAuth holds a short-lived access token, renews it with a refresh token, and signs in with the account's credentials when
renewal is not possible. The rules for doing that safely are the same whatever the service: one acquisition at a time however many calls need a token, renewal a
margin before expiry, a refused renewal falling back to a sign-in, a renewal that failed for a passing reason keeping what is held, a refused access token dropped
without losing the refresh token, a new refresh token saved before it is used, and an optional pause after a refused sign-in so repeated attempts cannot lock
the account. This module owns those rules. The plugin supplies the requests, says whether each was granted, refused or failed for a passing reason, and keeps
every endpoint, budget, log line and reading of what went wrong.

A token endpoint is best reached through a dispatcher built with `retry: false`. An OAuth token endpoint refuses a grant with a 400, which
[API\_RETRY\_STATUS\_CODES](api-dispatcher.md#api_retry_status_codes) lists, so on the default retry policy a refused grant reaches the plugin as the
transport's retry error, carrying the status but not the reply that says what was refused, and a policy that adds `POST` to the methods it retries would send
the grant again, which for a sign-in counts toward a lockout. With retries off, every reply reaches the plugin whole, for it to read as granted, refused or
transient.

## Utilities

### TokenLifecycle

A holder for a plugin's OAuth tokens: it answers an access token while one is good, renews it a margin before expiry, signs in when renewal is refused, and leaves
every request and what a failure means to the plugin's own functions.

Every acquisition is single-flight. The first call that has to request a token starts an acquisition, and every call made while it runs joins it and reads the
same answer, so a burst of calls costs one grant. A call made from inside `renew`, `signIn` or `onRefreshToken` joins the acquisition that called it, so
awaiting one there never settles.

Renewal is lazy. A call reads the held token's expiry against the clock's monotonic reading and renews once the token is within `renewalMargin` seconds of it, so
nothing is armed while the plugin is idle and a host that sleeps wakes to no backlog of renewals. A monotonic clock that stops across a suspend makes a token read
younger than it is, and the service's refusal of it reaches [TokenLifecycle.invalidate](#invalidate), which handles it as it handles every refused token.

A renewal the endpoint refuses drops the refresh token and signs in within the same acquisition, so the call that needed a token still gets one. A renewal or a
sign-in that fails for a passing reason keeps everything held and answers the held access token while it has not expired. A `renew` or `signIn` that throws or
rejects ends the acquisition with that fault and leaves what was held, and an `onRefreshToken` that does so ends it with the new tokens held, because the service
has already retired the earlier ones.

The class holds no timer, listener or socket, so there is nothing to dispose, and it takes no signal, because the plugin's own functions bound and cancel their
requests. Each must always settle, because every caller waits on the acquisition in flight.

#### Example

```ts
import { TokenLifecycle, createApiDispatcher } from "homebridge-plugin-utils";

const tokenDispatcher = createApiDispatcher({ origin: "https://auth.example.com", retry: false, userAgent: "my-plugin" });

// The plugin's own requests, each answering granted, refused or transient from the endpoint's reply. The saved refresh token lets a restart renew.
const tokens = new TokenLifecycle({

  onRefreshToken: (refreshToken) => this.saveRefreshToken(refreshToken),
  refreshToken: this.savedRefreshToken,
  renew: (refreshToken) => this.requestGrant(tokenDispatcher, { grant_type: "refresh_token", refresh_token: refreshToken }),
  renewalMargin: 60,
  signIn: () => this.requestGrant(tokenDispatcher, { grant_type: "password", password: this.password, username: this.username }),
  signInHold: 900
});

const answer = await tokens.acquire();

if(answer.kind === "granted") {

  const response = await this.read({ authorization: "Bearer " + answer.accessToken });

  // The service refused this access token, so the next acquisition renews or signs in rather than answering it again.
  if(response.statusCode === 401) {

    tokens.invalidate(answer.accessToken);
  }
}
```

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| <a id="type-parameter-failure"></a> `Failure` | The plugin's own description of a failure, which its `renew` and `signIn` answer and [TokenLifecycle.acquire](#acquire) hands back untouched. |

#### Constructors

##### Constructor

```ts
new TokenLifecycle<Failure>(options): TokenLifecycle<Failure>;
```

Build a token lifecycle. Construction requests nothing; the first [TokenLifecycle.acquire](#acquire) does.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `options` | [`TokenLifecycleOptions`](#tokenlifecycleoptions)\<`Failure`\> | See [TokenLifecycleOptions](#tokenlifecycleoptions). |

###### Returns

[`TokenLifecycle`](#tokenlifecycle)\<`Failure`\>

###### Throws

`TypeError` if `renewalMargin` is not a positive, finite number, or if `signInHold` is given and is not greater than zero.

#### Methods

##### acquire()

```ts
acquire(): Promise<TokenAnswer<Failure>>;
```

Answer an access token to send, requesting one when none is good to send.

An acquisition in flight is joined. An access token outside the renewal margin is answered with nothing requested. Otherwise a held refresh token is renewed,
and a refused renewal signs in within the same acquisition; with no refresh token held, a standing sign-in hold answers its refusal, and otherwise the
acquisition signs in. A renewal or sign-in that fails for a passing reason answers the held access token while it has not expired, and `transient` once it has.

###### Returns

[`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<[`TokenAnswer`](#tokenanswer)\<`Failure`\>\>

The access token to send, or the failure that left none. Every caller joined to one acquisition reads the same promise.

###### Throws

Whatever `renew`, `signIn` or `onRefreshToken` threw or rejected with, for every caller joined to that acquisition.

##### invalidate()

```ts
invalidate(accessToken): void;
```

Report that the service refused an access token, with an HTTP 401 reply or the like, so the next acquisition renews or signs in rather than answering it again.

The refused token is named rather than implied, so a late refusal of a token that already has a successor is ignored and the successor stands. A refused token
that is held, or that the acquisition in flight would fall back to, is dropped and the refresh token kept, unless the refused token itself followed a refused
token. Renewal is then producing tokens the service will not accept, so the refresh token is dropped too and the next acquisition signs in.

###### Parameters

| Parameter | Type | Description |
| ------ | ------ | ------ |
| `accessToken` | `string` | The access token the service refused. |

###### Returns

`void`

***

### TokenLifecycleOptions

Construction options for [TokenLifecycle](#tokenlifecycle). Every duration is in seconds, the unit a token endpoint states a lifetime in.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| <a id="type-parameter-failure-1"></a> `Failure` | The plugin's own description of a failure, which its `renew` and `signIn` answer and [TokenLifecycle.acquire](#acquire) hands back. |

#### Properties

| Property | Type | Description |
| ------ | ------ | ------ |
| <a id="clock"></a> `clock?` | [`Clock`](clock.md#clock) | The time source expiry and the sign-in hold are measured on. Defaults to [systemClock](clock.md#systemclock); a test injects a `TestClock`. The lifecycle takes only its monotonic reading, so a wall-clock step changes nothing, and arms nothing on it. |
| <a id="onrefreshtoken"></a> `onRefreshToken?` | (`refreshToken`) => \| `void` \| [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<`void`\> | Save a refresh token. It is called whenever the refresh token held becomes a different token, the first sign-in's included, and awaited before any caller receives the access token granted beside it, so a service that retires each refresh token as it issues the next never leaves the plugin holding only a dead one. When it throws or rejects, the new tokens are held anyway, because the service has already retired the earlier ones, and the acquisition rejects with the fault. |
| <a id="refreshtoken"></a> `refreshToken?` | `string` | The refresh token the plugin saved, so a restart renews rather than signing in. Omitted, the first acquisition signs in. |
| <a id="renew"></a> `renew` | (`refreshToken`) => [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<[`TokenGrant`](#tokengrant)\<`Failure`\>\> | Renew the tokens by presenting `refreshToken` to the token endpoint, answering what the endpoint granted or why it did not. A throw or a rejection ends the acquisition with that fault and leaves what was held. |
| <a id="renewalmargin"></a> `renewalMargin` | `number` | How long before an access token expires, in seconds, it is renewed. Must be a positive, finite number. |
| <a id="signin"></a> `signIn` | () => [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)\<[`TokenGrant`](#tokengrant)\<`Failure`\>\> | Sign in with the account's credentials, answering what the token endpoint granted or why it did not. A throw or a rejection ends the acquisition with that fault and leaves what was held. |
| <a id="signinhold"></a> `signInHold?` | `number` | How long, in seconds, a refused sign-in stands before another is attempted. While it stands, an acquisition that would sign in answers the stored refusal and calls nothing. `Infinity` holds until the process restarts, and a sign-in that fails for a passing reason never starts a hold. Omitted, every acquisition that needs a sign-in makes one. Must be greater than zero. |

***

### TokenAnswer

```ts
type TokenAnswer<Failure> = 
  | {
  accessToken: string;
  kind: "granted";
}
  | {
  failure: Failure;
  kind: "refused" | "transient";
};
```

What [TokenLifecycle.acquire](#acquire) answers: an access token to send, or the failure that left none to send.

A `refused` answer is a sign-in the endpoint refused, or the refusal a sign-in hold still answers. A `transient` answer is a request that failed for a passing
reason while no unexpired access token was held to answer in its place.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| <a id="type-parameter-failure-2"></a> `Failure` | The plugin's own description of a failure, as its `renew` or `signIn` answered it. |

***

### TokenGrant

```ts
type TokenGrant<Failure> = 
  | {
  accessToken: string;
  kind: "granted";
  lifetime: number;
  refreshToken?: string;
}
  | {
  failure: Failure;
  kind: "refused" | "transient";
};
```

What a plugin's `renew` and `signIn` functions answer: a grant, or a failure in the plugin's own terms.

- `granted` carries the access token, its `lifetime` in seconds as the token endpoint states it, and the refresh token the endpoint returned, if any. A grant
  that states no lifetime passes `0`: the token serves the call that fetched it, and the next call renews.
- `refused` says the endpoint rejected what was presented: a refresh token it does not honor, or credentials it does not accept.
- `transient` says the request failed for a reason that says nothing about what was presented, such as a network fault, a rate limit or a server error.

#### Type Parameters

| Type Parameter | Description |
| ------ | ------ |
| <a id="type-parameter-failure-3"></a> `Failure` | The plugin's own description of a failure, handed through untouched to the caller of [TokenLifecycle.acquire](#acquire). The lifecycle never reads it. |
