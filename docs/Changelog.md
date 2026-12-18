# Changelog

All notable changes to this project will be documented in this file.

## 2.12.0 (2026-12-17)
  * New feature: `TokenLifecycle`, which keeps your plugin's OAuth tokens for a cloud API. You supply the requests that renew a token and sign in, and `acquire` hands you a token to send, renewing it shortly before it expires, signing in when a renewal is refused, and asking only once however many of your calls need a token at the same moment. A renewal that fails for a network fault, a rate limit or a server error keeps the token you hold while it's still good, `invalidate` drops one the service refuses, `onRefreshToken` lets you save each new refresh token before it's used, and `signInHold` pauses sign-ins after a refused one so repeated attempts can't lock the account. The endpoints, the error handling and what to log stay your plugin's. Build your token endpoint's dispatcher with `retry: false`...on the default retry policy, a refused sign-in reaches you without the reply that says why.
  * New feature: `isSettled` on the testing entry, which tells your tests whether a promise has settled without awaiting it, so a test can check that a deadline or a save is still pending without hanging on it.
  * Housekeeping.

## 2.11.2 (2026-12-13)
  * Housekeeping.

## 2.11.1 (2026-12-12)
  * Fix: on Intel Quick Sync, H.264 livestreams honor `smartQuality`, where before FFmpeg ignored both the quality and the bitrate it was given and encoded at a fixed quality of its own. A stream now holds its quality through a busy scene by spending up to twice the bitrate your plugin asks for...turn `smartQuality` off for a stream that must stay within its bitrate. Recordings, which never use `smartQuality`, encode as before.
  * Housekeeping.

## 2.11.0 (2026-12-09)
  * Breaking change: the FFmpeg options assume FFmpeg 8 or later, the release ffmpeg-for-homebridge ships, with no arguments shaped around an older one. If your users can point your plugin at an FFmpeg of their own, ask them for 8 or later when you rebuild against this release.
  * New feature: HEVC and Opus transcoding for HomeKit's newer camera form in iOS 27. `planTranscode` tells you whether a camera's stream needs converting and how each output will be made, copying what already fits and encoding the rest, and `FfmpegTranscodeProcess` decodes the camera's fMP4 stream once and writes every output you ask for as HEVC and Opus fMP4...each segment carrying the time the camera captured it. How many outputs, at what size and bitrate, and on what hardware are your plugin's to choose. To stop reading an output, abort the signal you handed its `stream()`, since a reader waiting on a segment ends at once only that way. `transcodeProcessFactory` builds the process in production, and `TestTranscodeProcess` on the testing entry stands in for it in your tests.
  * New feature: `hevcPipeline` and `opusEncoder` build the HEVC and Opus sides of an FFmpeg command line, encoding HEVC on the host's hardware where it can and with libx265 everywhere else, and `transcodingSupport` tells you which of those encoders the host's FFmpeg offers.
  * New feature: `describeInitSegment` reads a camera's fMP4 stream from its initialization segment - its video codec, size and timescale, and its audio codec - and `readVideoSampleTimes` reads when each frame of a fragment plays. `readProducerReferenceTime` and `makeProducerReferenceTime` read and write the box that records when a fragment was captured.
  * Improvement: an FFmpeg process can open further output pipes, and an fMP4 process can write several fMP4 outputs from one FFmpeg run, each with its own segment reader.
  * Improvement: livestreams and recordings parse a camera's fMP4 stream with less work, joining a box that arrives in pieces just once.
  * Fix: the H.264 livestream and recording encoders keep every frame of a camera whose frames arrive unevenly, where before such a camera could drop frames and stutter. Every frame-rate change goes through FFmpeg's `fps` filter, so don't add your own `-r` or `-fps_mode` after the arguments `streamEncoder` or `recordEncoder` hand you...FFmpeg refuses the first, and the second makes it repeat frames without end.
  * Housekeeping.

## 2.10.0 (2026-12-01)
  * Breaking change: the Homebridge test double needs Homebridge 2.5.1 or later, and `loadHomebridge` tells you so when it finds an older one. Move your development dependency to Homebridge 2.5.1 when you rebuild against this release.
  * Breaking change: the test clock keeps its wall clock apart from its monotonic clock, as the platform does. Its timers run on `monotonic()`, which starts decades from `now()`, so a test that mixes the two fails rather than passing by chance, and `stepWall` jumps the wall clock forward or back without moving a timer, where `advance` only moves forward. Read `nextDeadline` against `clock.monotonic()` and turn a backward `advance` into `stepWall` when you rebuild against this release.
  * New feature: option tables on the feature-options page. List choice options that share the same choices under a category's `tables`, and the page lays them out as one table...a column for each option, a row for each choice. Your users' saved options and your feature options reference stay as they were.
  * New feature: linked choices. `defaultFrom` makes another option's selection this option's default until the user picks their own, and `includes` shows another option's selection ticked and locked in this one. Your plugin still enforces `includes` itself. Re-run `prepare-docs` when you add either to your catalog.
  * Improvement: `versionAtLeast` joins the package root, comparing version numbers the way the FFmpeg version checks do.
  * Improvement: `waitUntil` measures its wait on the monotonic clock, so a test that mocks `Date` can't cut it short.
  * Fix: `AccessoryPersistence.unregister` no longer fails when a list names an accessory twice.
  * Fix: the mDNS browser runs its schedule and record lifetimes on the monotonic clock, so a wall clock that jumps - the time sync after a Raspberry Pi boots, say - no longer expires every device it has found or stalls discovery. `hblog` times its log windows the same way.
  * Housekeeping.

## 2.9.2 (2026-11-30)
  * Housekeeping.

## 2.9.1 (2026-11-28)
  * Fix: the `AsyncDisposableStack` that `homebridge-plugin-utils/polyfills` installs on Node 22 picks a resource's disposal method exactly as Node's own does...an async disposer is taken without reading the sync one, an async disposer that isn't a function is refused rather than skipped, and what a sync disposer returns is no longer waited on.
  * Housekeeping.

## 2.9.0 (2026-11-20)
  * Breaking change: `isKeyframe` answers whether a fragment holds a keyframe anywhere in it, not only as its first sample, since a producer that cuts fragments by time leaves the keyframe wherever the cut falls. If your plugin needs a fragment a decoder can start from, call `startsWithKeyframe` instead when you rebuild against this release.
  * Breaking change: an FFmpeg process takes `onFailed` and `onTimeout` callbacks in place of the protected `logFailedTeardown` and `logTimeoutTeardown` hooks. Answer `"handled"` once you've reported the ending your way, or `"default"` to keep the standard report, and drop any subclass you kept only for those hooks.
  * New feature: `Mp4FrameFeed`, which feeds FFmpeg a live fMP4 stream one video frame at a time, paced by the video's own timing, so a livestream plays smoothly rather than in bursts. It adds no more than 200 ms of delay, and `onUnpaced` tells you when a fragment went through whole. `makeInitSegment` and `makeFragment` on the testing entry build the streams your tests feed it.
  * New feature: `writePaced` on `BackpressureWriter`, which writes a list of pieces each at its own time rather than all at once. Issue each write without awaiting the one before it...a write that's running late catches up when the next one falls due.
  * New feature: `streamingProcessFactory`, `execProcessFactory` and `rtpDemuxerFactory`, with `TestStreamingProcess`, `TestExecProcess`, `TestRtpDemuxer` and `TestProbeSocketFactory` on the testing entry, so your tests drive a livestream, a one-shot FFmpeg run or a two-way audio session without spawning FFmpeg or binding a socket.
  * Improvement: `findKeyframe` tells you where a fragment's first keyframe sits, and `startsWithKeyframe` whether a decoder can start from the fragment, counting a keyframe behind samples of zero duration - the way some packagers deliver a stream's parameter sets - as starting it. Hand either one the track `findVideoTrack` reads from the initialization segment to check the video track rather than the fragment's first. Thanks to @ztolley for tracking this down and verifying it against a live camera.
  * Improvement: a process whose hardware decoder refused its stream ends without an error report, and `hardwareDecoderRefusalLine` on the testing entry lets your tests hand a double that refusal.
  * Housekeeping.

## 2.8.0 (2026-11-14)
  * Improvement: FFmpeg pipelines scale a transcoded stream to fit inside the requested width and height, keeping its aspect ratio, and `fitFilter` gives your own filter chains the same rule.
  * Improvement: a stream the hardware decoder can't open decodes in software from then on, still encoding on hardware, rather than failing every livestream and recording. Call `resetHardwareDecoderRefusal()` when your source's resolution or codec changes.
  * Improvement: the shared ESLint preset's own `@hjdhjd/array-bracket-spacing` replaces the stylistic rule that `@stylistic/eslint-plugin` 6 deprecates, with the same findings. On stylistic 6, write `for await(` the way you write `for(`.
  * Housekeeping.

## 2.7.4 (2026-11-07)
  * Fix: in the feature options reference, an option that starts with no value - an API key, say, or a list that starts empty - reads simply "none" as its default, rather than "disabled, none when enabled", which says the same thing twice. Re-run `prepare-docs` when you rebuild against this release.
  * Housekeeping.

## 2.7.3 (2026-11-07)
  * Improvement: `setAccessoryName` takes an `owned` option, so it follows the family's rule for who owns a HomeKit name. Pass `owned: false` when the user owns the name and the call updates only the accessory's display name - the name your plugin logs under and your settings page lists - leaving the names the user gave it in HomeKit as they stand.
  * Improvement: `readOptionsSetting` on the package root, the rule the feature options engine reads your options setting by, so a settings page migration or first-run write of your own reads a setting that isn't a list of option strings exactly as the engine does, rather than throwing on it.
  * Improvement: an option that holds a list logs as "enabled for" its entries rather than "enabled at" them, and the feature options reference lists each option's choices beside its description and words the default of a value option that's off by default as "disabled, 30 when enabled". A line break in a description or an MQTT message stays on its table row, too. Re-run `prepare-docs` and `prepare-mqtt` when you rebuild against this release.
  * Fix: on the feature-options page, an options setting holding a number or anything else beside its option strings no longer crashes the page...it keeps the text entries in order and drops the rest, exactly as your plugin reads the setting.
  * Housekeeping.

## 2.7.2 (2026-11-06)
  * New feature: `TestMqttClientFactory` on the testing entry, a stand-in for `createMqttClient`, so your platform builds its MQTT client in your tests the same way it does in production.
  * Housekeeping.

## 2.7.1 (2026-11-05)
  * New feature: `createRetiredOptions`, for the plugin that's folded a set of on/off options - one per detection type, button, or logging category - into a single option. Declare each retired option family once, and `migrate` rewrites a user's configuration from your settings page while `translate` lets your plugin read an older one correctly at startup.
  * New feature: show-and-hide toggles for your own secret fields. Wrap a field in `.fo-secret-field`, say what it holds with `data-secret-subject`, and `mountSecretReveals` adds the same eye toggle that secret feature options use, labeled for screen readers by what the field holds ("Show the API token."). `maskSecrets` hides every revealed field again.
  * New feature: `advanceUntil` on the testing entry, which steps the test clock until your condition holds, so a test waiting on a poll loop or a backoff never restates your plugin's timing.
  * Improvement: new page kit classes for laying out your own settings pages. `.fo-sidebar-column` keeps your sidebar the same width as the feature options sidebar, `.fo-sidebar-control` gives its controls a compact look that wraps a long label instead of widening the column, `.fo-compact-card` does the same for a card's buttons, and `.fo-result` reserves room for the result or status line beneath a control so the page doesn't jump when it appears.
  * Fix: on the feature-options page, a checkbox group only shows the choices a device actually offers, plus any already saved at the level you're viewing, so editing a device's choices no longer quietly saves an inherited choice the device doesn't support onto that device.
  * Housekeeping.

## 2.7.0 (2026-11-03)
  * Breaking change: `logFeature` takes a single options bag and logs each setting once, at the level the user set it and through that level's logger. Each level is measured against what it inherits, so a device that turns off a global setting now gets its own line. Convert your calls when you rebuild against this release.
  * Improvement: a legacy `Enable.Option.Value` entry has one reading - the global value, unless your catalog says otherwise - and a save rewrites it to `Enable.Option=Value`.
  * Improvement: window coverings, garage door openers, and locks carry a `ConfiguredName`, so a rename in the Home app reaches your plugin.
  * Fix: HomeKit's naming module works in Safari, answering every name exactly as your plugin does.
  * Housekeeping.

## 2.6.0 (2026-10-31)
  * Breaking change: your settings page's modules are cache-busted automatically, so the webUI loader config's `bust` list is retired. `prepare-ui` finds your page's own modules by itself and refuses a config that still carries `bust`, so trim the loader config comment in your `index.html` to its `entry` alone and re-run `prepare-ui` when you rebuild against this release.
  * New feature: TypeScript for your settings page. Write its logic under `src/webui/` and your ordinary build compiles it beside the rest of your source, the new `copy-webui` command copies the compiled modules to your page, and your plugin can import those same modules, so the page and the plugin share one definition of what they have in common. The shared ESLint preset holds the folder browser-safe - a module that imports a value from outside it or reaches for a Node global fails the lint rather than the page - and each compiled module lands in a content-hashed folder your page's `./lib/webui/` imports are mapped to, so the browser caches a module until it actually changes.
  * New feature: `resolveNameOverride` and `displayedName`, a shared custom-name rule so your plugin and its settings page agree on the name a user gives an accessory.
  * New feature: `ownedName` and `watchServiceName`, the family's rule for who owns a HomeKit name and the watcher that holds your plugin to it. A custom name typed in your plugin's settings owns the HomeKit name, the device's name owns it when Sync Name is on and there's no custom name, and otherwise the user does...and when your plugin owns the name, `watchServiceName` puts it back the moment someone renames the service in the Home app, while a name the user owns is never touched.
  * Improvement: `HttpListener` takes a `host`, so you can hold a listener to loopback or to one interface's address, and its log lines name the address it's held to. `freePort` on the testing entry now answers a port free on loopback, so give the listener in your tests `host: "127.0.0.1"`.
  * Improvement: `ChangeReason` and `ServiceEventTypes` join the Homebridge enum mirrors, each held to its upstream strings under the same lockstep as the rest.
  * Housekeeping.

## 2.5.0 (2026-10-25)
  * Breaking change: `acquireService` and `validService` take a single options bag and hand back a result instead of a bare service or boolean. `acquireService({ accessory, name, serviceType, subtype, onServiceCreate })` returns `{ service, transition }`, and `validService` takes the same bag plus `validate` and creates the service itself when the verdict is true...the validate-then-acquire pair collapses into one call. Both now match a service by its exact subtype, so a call that leaves `subtype` out no longer finds a subtyped service - pass the subtype the service was created with - and a subtype-less service can now live beside subtyped siblings of the same type. Convert your calls when you rebuild against this release.
  * Breaking change: `Clock.timeout()` gives way to `armDeadline`, a cancellable deadline on the injectable clock that releases its timer the moment the work it bounds finishes, rather than leaving it armed until it fires. Write `using deadline = armDeadline(ms, { clock })` and hand `deadline.signal` to the work. If your plugin implements `Clock` itself, it also adds `monotonic()`. Convert your calls when you rebuild against this release.
  * Breaking change: `FfmpegOptions.videoDecoder()` takes your encoder options instead of a codec name - `videoDecoder({ ...encoderOptions, inputCodec: "hevc" })` - so the decoder and the encoders reason from the same pipeline state, and `hardwareDownloadFilters` is retired. Pass your own filters as `videoFilters` and the encoders add the GPU download themselves, and only when a hardware encoder actually consumes the frames. Convert your calls when you rebuild against this release.
  * Breaking change: the webUI shell no longer tracks a page epoch. Every settings panel opens in a fresh frame, so your module never shares the window with an older copy of itself, and `epochSignal`, `epochBounded()`, and `ui.on()` are retired - register listeners with `addEventListener`, scoped to the signal your hook receives. `commitConfig` no longer answers `superseded`, the page helpers `showToast` and `swapMenuClasses` and the exported `defaultInfoPanel` are retired (leave `infoPanel` out and you get the default panel), and the status contract's browser module moves to `webui/status.js`. Re-run `homebridge-plugin-utils prepare-ui` when you rebuild against this release.
  * Breaking change: MqttClient now states your plugin's availability for you. It registers a retained `offline` last will on `<prefix>/availability` and publishes a retained `online` there on every connect, so anything subscribed to your plugin knows at a glance whether it's there. Drop any availability topic your plugin publishes on its own, and re-run `prepare-mqtt`, whose documentation now opens with that availability block. The MQTT test double records the same `online` publish, and every publish it records now carries its `retain` flag, so update any assertion on its exact list.
  * Breaking change: `onOptionsEdited` fires only when your configured options actually change. A no-op edit, a held write, and a rollback no longer call it, so a hook that reconciled after a failed write moves to the new `onOptionsRolledBack`. And a catalog option whose `group` names a parent you never registered now fails when the catalog is built, instead of rendering under a parent that doesn't exist.
  * Breaking change: the transport-error classifier learns two new kinds. An unreachable peer - `EHOSTUNREACH`, `ENETUNREACH`, `ENETDOWN`, `EHOSTDOWN`, or `ETIMEDOUT` - now reads as `unreachable`, and a certificate failure as `certificate`, where both used to land in the catch-all `transport`. Add the two cases to any exhaustive table you key on the kind.
  * New feature: a Homebridge test double on the testing entry. `loadHomebridge` runs Homebridge's own PlatformAccessory, API, and bridge service over the very hap-nodejs copy Homebridge loads, so your suite exercises the real thing rather than a hand-rolled fake: every characteristic change and every warning HAP raises is captured, `triggerGet` and `triggerSet` reach a handler the way HomeKit does and reject with HAP's status when it fails, and a check after each test fails any test that leaves a Homebridge warning untaken. Beside it, `makeScratchRoot` hands a test a temporary folder its scope removes, and `linesAt` lists exactly what was logged at a level, so one assertion checks every sentence at that level.
  * New feature: `AccessoryPersistence`, for the plugin that saves its accessory cache every time anything changes. It batches those saves into one Homebridge update, with a final save at shutdown so nothing is lost on the way out - and the presence and name helpers now tell you whether they changed anything, so you only ask for a save when something actually did.
  * New feature: final words on the MQTT client. `onEnd` registers what your plugin wants to say as it shuts down, and `end()` states it within a grace period while the client stays quiet - once the end begins, no inbound message or connect handler runs - with the will still firing if the goodbye never reaches the broker. A handler that shutdown or your own abort cuts short logs as a cancellation rather than a failure, because a teardown race is the lifecycle working, and `onConnect` tells you each time the client reaches the broker.
  * New feature: connection fault reporting. `classifyTransportError` names an unreachable peer, `connectionFaultLevel` picks the log level a fault deserves on an open or dialing connection, and the owned connector records the error an established socket raised, so your connection log lines say what actually went wrong instead of just that something did.
  * New feature: a monotonic reading on the clock. `monotonic()` reads the platform's monotonic clock in milliseconds, unmoved by a wall clock that jumps, and the test clock's reading only ever moves forward. The platform timer's ceiling is exported beside it.
  * New feature: a shared save flow for the Save buttons on your settings page. One press runs one check, at most one write, and one delivery decision, with the Save control disabled while the write is in flight, and it imports from the package root alongside the configuration commit's types. The settings pages also say so when a configuration write to Homebridge goes unanswered, rather than leaving you to wonder.
  * New feature: a listed-address rule for your settings pages. Controller addresses compare by the host and port each names, folding in the default port of the scheme your plugin dials, so one host typed two different ways reads as the same controller.
  * New feature: the feature-options page gives your plugin a takeover region of its own and a latest-wins guard for its asynchronous actions, so a slow response can't overwrite a newer one. Its store hands subscribers the state it replaced, reports removed list entries through `onListEntriesRemoved`, and resolves consolidated flags.
  * New feature: `onOptionsRolledBack`, called when a failed write rolls your options back, just ahead of the toast. And every page-cycle hook now receives its cycle's signal, so your timers and listeners end with the cycle that started them.
  * New feature: a livestream process factory for the fMP4 livestream, with a step-driven `TestLivestreamProcess` double on the testing entry, so your livestream tests run on your schedule rather than FFmpeg's.
  * New feature: a `faulted` status reason, for a device that answers but answers with an error. Add it to any exhaustive switch over the panel's reasons.
  * New feature: pointer scrubbing on the webUI sparkline - a cursor, a highlight dot, and an `onScrub` callback that hands you the sample under the pointer.
  * New feature: HomeKit's naming rule as a browser module, so your settings page validates a name exactly the way your plugin will.
  * New feature: the mDNS browser ranks the addresses worth dialing, tells you whether an address is one a service actually advertises, and composes TXT records from a plain fields object.
  * New feature: shared option guards and repeat-demoting logging - a failure that keeps repeating is reported once and then drops to debug until it clears, rather than flooding the log - and the log client dials through an owned connector that calls a certificate failure what it is.
  * Improvement: `notResponding` wraps set handlers as well as get handlers, so a device that's unavailable refuses writes too, not just reads.
  * Improvement: `setServiceName` and `setAccessoryName` write a name in the form HAP stores - registering a name characteristic a service lacks and cutting the name to the length HAP keeps - and refuse a name that sanitizes to nothing, rather than blanking the one a service already carries.
  * Improvement: the Homebridge enum mirrors gain `Perms` and `CharacteristicWarningType`, each held to its upstream strings under the same lockstep as the rest.
  * Improvement: the feature-options page holds on to its controller selection across a rename, a list refresh, and a re-entry, and when your plugin has no controllers to list yet, it loads on its global options instead of stopping at the helper text.
  * Improvement: the configuration commit answers `unchanged`, and writes nothing, when your composer returns null. Add `unchanged` to any exhaustive switch over its outcomes.
  * Improvement: the shared ESLint preset tightens again. It refuses comparing DOM nodes for equality in an assertion, allows only an identity comparison as the predicate of a rejection or throw assertion, and refuses a blank line at the end of a file or more than one in a row. New `node`, `tests`, and `fixtures` options declare Node's globals, relax your test files, and let a fixture file keep the key order of the data it captures, and `performance` joins the browser globals.
  * Improvement: `hblog` gives up on a stalled log download promptly, serves line counts from the live stream whenever it already holds them, says how far back the live stream reaches when a time window's download fails, and writes the log client's connection diagnostics to stderr with any token-bearing URL redacted.
  * Fix: `sanitizeName` strips every trailing character a HomeKit name may not end with, and `validateName` accepts a single letter or number as a name. If you store a name or a key built from `sanitizeName`, re-derive it.
  * Fix: the FFmpeg host probe reads the Apple Silicon generation from any M-series model, base chips included, and FFmpeg pipelines encode 8-bit H.264 from any source.
  * Fix: an infinite delay never elapses on the clock or its test double - it used to fire after a millisecond - and the test double fires a NaN delay as the platform does.
  * Fix: the API dispatcher settles a request at its own abort, and dials nothing for one that was aborted while it waited in the pool.
  * Fix: the MQTT change gate remembers a payload the moment its publish goes out and forgets it if that publish fails, so a failed publish never suppresses the retry.
  * Fix: a malformed JSON file - your hblog config, the webUI loader config, the documentation chrome's manifest - is reported by its path and position without echoing any of its content, `hblog` refuses an empty connection value and skips empty ones in its environment and config-file precedence, a login can be cancelled mid-flight, and a Homebridge core log line's timestamp parses.
  * Fix: on the feature-options page, a plugin hook that fails while listing controllers or devices reads as your plugin's own failure, a controller refresh during load waits for the load and one after a staged edit waits for its write, the search box shows the query whenever the panel is built, a whitespace-only status value renders as the placeholder dash, and the first-run button takes one press at a time.
  * Housekeeping.

## 2.4.0 (2026-09-18)
  * New feature: mDNS service discovery. `discoverServices` browses one service type for you over a dual-stack RFC 6762 querier and hands back what a plugin wants: a pure `classify` from a resolved service to your own device, an ordered stream of what appeared, changed, and went away, a live snapshot, and a promise that says when the first look is over. The browser double ships on the testing entry so your discovery tests run on virtual time, and `WakeableWait` lets a connect loop sleeping out a retry wake the moment discovery hands it a new candidate.
  * New feature: a plugin-hosted HTTP listener shaped to the library's lifecycle model - its lifetime an `AbortSignal`, its port retried while something else holds it, exact-path and catch-all routes with the methods you name, a bounded body read, and a teardown that releases the port rather than leaking it across a reload. A companion probe answers the local address routed toward a host, in whichever family the host resolves to.
  * New feature: `DeliverySupervisor`, for the plugin that sends a command and then waits for the world to agree it happened. Open a window, name the slots you will answer, arm one deadline on the injected clock, and every waiting consumer is answered exactly once however the window ends.
  * New feature: every wait in the library now runs on the injectable clock - callback timers, deadline signals, watchdogs, codec probes, and awaited delays alike - so one `TestClock` drives every timeout your plugin inherits, and a timer can be told not to hold the process open. `AsyncQueue` joins the primitives as the single-consumer FIFO you reach for when something arrives on its own schedule and the code that wants it is an `await` away.
  * New feature: HomeKit projection helpers. A Not-Responding wrapper refuses every characteristic read with your HAP status error while a device is unavailable; `updatePresenceCharacteristic` keeps a characteristic on a service for as long as its metric reports, holding the last reading through a quiet spell; `validCharacteristic` gates a characteristic on a service the way `validService` gates a service on an accessory; and a shared sweep writes one characteristic to every service that carries it.
  * New feature: choice-bearing feature options. Declare a `choices` list on a value option - inline label and value pairs, or the name of a choice source your plugin registers and resolves against the device in view - and the settings page renders the control the declaration calls for: a dropdown or radio group for a single selection, with the presentation yours to declare or the framework's to pick, and a checkbox group when the option declares `multiple`. Selection matches case-insensitively and always answers in the domain's own spelling.
  * New feature: list editing for free-form multi-value options. A value option collecting several entries is edited as a list - each entry individually removable beside the field the next one is typed into - rather than one delimiter-packed text field.
  * New feature: a sanctioned toolkit for feature-option scope addresses. Compose an address through the engine's own grammar, screen an identifier with the exported predicate, or repair one with the sanitizer - the same character set and separator rule the engine parses by, stated once - and the write path validates addresses by that rule, so an address your plugin builds from device ids cannot drift from what the engine reads back.
  * New feature: a sidebar group-order comparator on the feature-options page, so a plugin places its device groups deliberately instead of accepting alphabetical order.
  * New feature: an `onLoaded` hook on the feature-options page, fired once per loaded model at the moment the page is established, and one page-lifetime catalog fetch that the boot and every plugin read share - bounded and validated once.
  * New feature: scope-describer builders on the feature-options documentation renderer, so your generated Feature Options reference describes controller and device scopes in your topology's own language.
  * New feature: a status row can carry a choices list. Declare the row's vocabulary and your server pushes the device's current selections - the panel renders them as a read-only multiselect, checkbox glyphs flowing left beneath the row's label and wrapping only when the panel genuinely runs out of width. It reports and answers nothing: no hover, no cursor, no control affordance.
  * New feature: the status panel hosts an optional plugin content dock. Supply `statusPanel.contentPanel` and your plugin renders its own content beneath the live grid, refreshed per device selection, while the framework keeps the grid itself.
  * New feature: a declared MQTT topic surface. Declare your plugin's whole topic catalog once and every publish and subscribe site takes its tails and log labels from it, with placeholders guarded at compile time and refused at runtime. The new `prepare-mqtt` CLI verb projects the catalog into your MQTT documentation, and every publish verb takes a change-gated option that skips a payload identical to the last one published on that topic.
  * New feature: a dedicated `homebridge-plugin-utils/testing` entry point carrying the library's shipped test support in one place: the silent and capturing loggers, the formatted-line log finders, the `waitUntil` poll, the helpers that walk a test clock through awaited delays, the runtime-floor guard machinery, and every shipped double - the clock, the fMP4 builders, the recording process, the socket, a recording MqttClient with a refusal lever and on-demand delivery, and the mDNS browser with `makeService` composing the services it announces. Your tests consume the same doubles the library's own suite trusts.
  * New feature: a pooled API dispatcher factory. `createApiDispatcher` builds the family's vetted undici pool - HTTP/2, one warm connection, the retry interceptor over the shared retry-status list, your user-agent stamp - from a single options bag, so a plugin's API layer starts from the vetted defaults rather than re-deriving them.
  * New feature: a shared transport-error classifier. `classifyTransportError` reads any thrown transport failure into one kind-tagged record - your lifetime signal outranks every shape reading - so retry and messaging logic branch on one vocabulary instead of parsing undici's shapes by hand, and it exports the type of its coded kinds, so you can key an exhaustive table on the library's own concept.
  * New feature: `CoalescingTask`, a single-flight task runner: one asynchronous pass at a time, with a burst of triggers arriving mid-pass collapsing into exactly one follow-up pass - built for the refresh storm where five events deserve two refreshes, not five. `request()` answers with the verdict of the pass that served it, so a caller can await the work it asked for, and a follow-up a trigger bought during a pass that then fails still runs.
  * New feature: an order-preserving membership diff for reconciling reported ids against configured ones - what appeared and what went away, in the order the source reports them.
  * New feature: `debugGatedLog`, the config-gated debug logging primitive every plugin has been hand-rolling. Wrap your logger once and your plugin's debug output emits at warn level whenever your own gate answers true - visible regardless of Homebridge's global debug switch - with the predicate read on every call, so a just-changed setting reaches the very next line and a per-device gate is just a closure over your own option lookup.
  * New feature: a console-backed logger for plugin UI servers - silent on its debug channel, every other channel written to the console the Homebridge UI captures - so your `ui-server` speaks the family's log shape without hand-rolling a logger.
  * Improvement: one configurable exponential-backoff ladder, with the default retry policy and the log client's reconnect curve both derived from it.
  * Improvement: the engine exposes a value-centric option's declared default, and `valueList` can opt into substituting it for an option enabled with nothing stored.
  * Improvement: the plugin config session owns the save direction alongside its read and stage conduits, so staged changes persist through the same session that read them.
  * Improvement: device-list outcomes speak with your voice. A `getDevices` failure outcome carries plugin-supplied headline and guidance copy, and a first-class nothing-to-list outcome renders your notice in place of the option table - an empty system reads as a described state rather than an error - and a `getControllers` failure carries the same headline and guidance.
  * Improvement: the feature-options sidebar's refresh control centers its glyph exactly, rather than a hair low wherever the host font's metrics happened to seat it.
  * Improvement: the live status panel lays identity and state cells on one shared column grid: a state value reads in the column its identity label heads, and the identity line holds to a single row and trims each cell to an ellipsis as the panel narrows.
  * Improvement: the status panel's error-reason vocabulary gains not-ready, misconfigured, unsupported, and throttled - each with sensible default copy, each overridable like the rest.
  * Improvement: `publishGuarded`, MqttClient's fire-and-forget counterpart to `publish`. It returns nothing and never rejects - a delivery failure lands in the log naming the full topic, while a publish cancelled by shutdown or a per-publish signal drops to a debug line, because a teardown race is the lifecycle working, not an error worth shouting about.
  * Improvement: MqttClient refuses a publish while disconnected with a typed offline error rather than queuing it silently, exposes its connection state, and its broker error line says when automatic reconnection is disabled - the answer to a missing publish now lives at the call site.
  * Improvement: a runtime `Categories` mirror joins the Homebridge enum mirrors. Assign accessory categories by name - `Categories.WINDOW_COVERING`, no literal cast, no hand-verifying values against hap-nodejs - with the full upstream member set mirrored and the compiler enforcing lockstep, so a mirror that drifts from hap-nodejs cannot build, let alone ship. A runtime `HAPStatus` mirror joins it, for raising characteristic errors by name under the same lockstep.
  * Improvement: the duration formatters gain a day tier above the hour rung - an uptime measured in days renders in days, not a ballooning hour count.
  * Improvement: a read-only command-line view on the FFmpeg process, so diagnostics can report exactly the invocation that ran.
  * Improvement: a documentation-index entry can point outside the repository, so a doc hosted elsewhere joins the stamped chrome's index like any local file.
  * Improvement: the documentation verbs gain a check mode that names every target that would change and writes nothing - a CI gate for stale docs - and `prepare-chrome` stamps the config schema's footer from the manifest and takes an offline mode that leaves a remote project list unfetched.
  * Improvement: the shared TypeScript base splits into library and plugin profiles, so a plugin build emits no declaration files, and the shared ESLint preset tightens - warnings fail the run by default as in CI, unused parameters report, duplicate imports are refused, and underscore separators in numeric literals are barred.
  * Improvement: `hblog` reports a usage error when `--otp` is supplied without `--user` and `--pass`, and `toStartCase` capitalizes a word opening with a letter in any script, not only ASCII.
  * Fix: a timer, a deadline, or an awaited delay longer than 24.8 days fires when asked - the clock carries a delay past the platform timer's ceiling itself, so no plugin clamps for it.
  * Fix: `waitWithSignal` delivers a promise that had already settled even under a signal that had already aborted, so a stream request that starts after an assembler's lifetime ended still hands over what was assembled.
  * Fix: a datagram socket from the library's factory sends to an address literal without a resolver round trip, so each send goes out under the multicast interface set just before it.
  * Fix: the option table defers to an active connection error and fills in once a device outcome lands cleanly, rather than racing the error view for the page.
  * Fix: in dark mode a picker group and a list editor sit on the row surface rather than glaring white.
  * Fix: the MQTT client keeps reconnecting after a broker hostname fails to resolve, treating a DNS failure as the transient it usually is.
  * Fix: caller-supplied video filters apply to HKSV recordings on the encoder's own filter chain exactly as they do to live streams, and the recording-only fMP4 options now live on the recording options type where they apply.
  * Fix: every duration and size formatter rounds to one decimal and drops the decimal from a value that rounds whole, at every tier.
  * Fix: the stamped webUI bundle's content hash digests identically on every host, so a build on macOS and one on Linux agree on the bundle name.
  * Housekeeping.

## 2.3.2 (2026-08-16)
  * Improvement: the live status panel keeps per-device state memory and renders a device's last-known state instantly on selection.
  * Housekeeping.

## 2.3.1 (2026-08-15)
  * Fix: the shared ESLint preset flags undefined identifiers in plain-JavaScript files, which have no TypeScript compiler behind them to catch a mistyped name.
  * Housekeeping.

## 2.3.0 (2026-08-14)
  * Breaking change: a plugin's `infoPanel` hook now receives a single options bag - `infoPanel({ device, panel, signal })` - instead of positional arguments. Named keys can't disagree about argument order the way two positional signatures can, and the bag carries something the old shape had no room for: `signal`, the mount's lifetime. Convert your hook when you rebuild against this release... an unconverted positional hook receives the bag as its first argument and renders nothing rather than failing loudly. `defaultInfoPanel` takes the same shape, so the internal default and the plugin-facing contract are one signature rather than two.
  * Breaking change: the feature-options webUI's `getControllers` hook now resolves `{ controllers, error }` instead of a bare controller array - the same shape `getDevices` adopted in 2.1.0, carrying a connection failure back with the response it belongs to. A reported failure lands on the connection-error view with its retry affordance instead of the "no controllers configured" helper text - two situations whose remedies have nothing in common, and only one of which you can act on from that page. A hook still resolving the bare array fails loudly with an error naming the contract rather than degrading quietly, and the public `refreshControllers()` resolves false on a reported error and leaves the current view standing, since an explicit refresh belongs to the caller that asked for it. Convert your hook when you rebuild against this release.
  * New feature: a live device status panel for the feature-options webUI. Supply a `statusPanel` config and the panel renders your device's live state beside its options - identity rows you define, status rows your server pushes, and per-reason error copy you can override. A companion status protocol module carries the vocabulary, and a server `hello` on restart re-adopts the feed so a helper process that respawns doesn't strand the panel.
  * New feature: link-lost detection for an unresponsive host bridge. When the Homebridge server stops answering, the panel says so plainly and offers a full-line reload action rather than sitting on data that quietly went stale - and it clears itself hands-free the moment a fresh server hello arrives.
  * New feature: shared connection-liveness primitives for plugin webUIs - `withDeadline` bounds an await the host bridge may never settle, `createRequestWatchdog` watches a request that carries no failure plumbing of its own, and `createResumeDetector` notices that the browser froze and woke again. That last one reads a clock rather than trusting `visibilitychange`, which WebKit does not reliably deliver to an embedded settings frame.
  * New feature: `ui.liveness.onResume` on the webUI surface, so your plugin can refresh a poll or re-elicit a feed when the page wakes from an OS freeze - the one liveness event a plugin cannot observe for itself.
  * New feature: the stamped webUI loader recognizes a page pinned to a replaced bundle. The settings frame's document can outlive a plugin rebuild, and a loader that ran again in that window would request files that no longer exist while cached code kept running. It now detects that its content-hashed bundle is gone and presents a plain-language reload prompt instead.
  * New feature: one-call theming for your plugin's own webUI pages. `ui.registerTheming()` dresses a first-run or custom settings page in the same design language as the feature-options page - the design tokens, the themed canvas, and a page kit of classes (`fo-page`, `fo-card`, `fo-monospace`, and an `fo-action` ghost treatment that dresses your own controls like the framework's) - and it follows the host: flip the Homebridge UI's theme and every view retints live, no reload required.
  * New feature: `webUi.epochSignal`, the lifetime of your module copy's claim on the settings window. A plugin holds resources with two different lifetimes and each now has its own signal: scope anything serving the panel on screen to the `signal` your render hook receives, and anything belonging to the module copy itself - a recurring poll, a listener on an object the frame keeps across copies - to `epochSignal`. And you rarely need to touch the signal directly: `ui.on(target, event, handler, options?)` registers a listener already scoped to the epoch - pass your own `signal` and it honors both lifetimes, and a nullish target registers nothing, so a page that declares its controls in markup wires what exists without guarding every call - while `ui.epochBounded(signal)` returns the composed lifetime bare, for anything that consumes a signal rather than a listener. Additive; nothing built against 2.2.0 needs a change.
  * New feature: global-only mode for the feature-options webUI. A plugin that registers a single accessory and evaluates every option globally can now declare `globalOnly` and get the page it actually needs - no device list to navigate, no device scope to flip between, and the info panel and options table spanning the vacated width.
  * New feature: feature option entries can declare the scope levels they belong to - `scopes: [ "controller", "device" ]` on the catalog entry - and the declaration is enforced everywhere the framework speaks for an option: resolution walks only declared levels, each view of the options page offers only what its declaration admits, and the click machinery predicts inheritance through the same declaration it resolves by. An entry that declares nothing behaves exactly as it always has, everywhere - declaring is opt-in, per option.
  * New feature: secret feature options. Declare `secret: true` on a value option and the settings page renders its value masked - dots, not text - with browser autofill kept out of the field and an eye control beside it that reveals and re-masks the value on demand. A row that locks returns behind the mask, so a value you can no longer edit is also one a passerby cannot read. Entirely opt-in: an option that declares nothing renders exactly as it always has. The value still lands in your config as plain text like every other option...this guards against reading over your shoulder at the settings page, not secrecy at rest.
  * New feature: plugin-composed device links in the feature-options sidebar. Supply a `sidebar.deviceContent` hook and your plugin decides what a device's sidebar link renders - a badge, a status glyph, a styled composition - falling back to the plain device name for any device you leave alone. The framework keeps the link itself: identity, click handling, and highlighting stay its business, so your content is purely presentational.
  * New feature: a plugin-suppliable refresh action on the feature-options sidebar. Declare `sidebar.refresh` with a label and a handler and the framework docks a refresh control on the device list's heading - glyph, accessibility, in-flight disabling, and page re-entry are all its business; your handler just invalidates whatever your device list caches.
  * New feature: the connection-error view hosts an optional plugin panel. Supply `connectionErrorPanel` and your plugin renders its own guidance beside the failure - the bag carries the controller that failed, when one did - while the framework keeps the retry affordance. Boot failures land there too: the page selects its initial controller the same way a click does, so a controller that fails during boot arrives carrying the controller it belongs to.
  * New feature: the feature-options page shows a connecting affordance while it boots - the copy is yours via `connectingMessage` - instead of a blank frame, and plugin chrome marked `data-fo-region` joins the page's hide-and-reveal, so your own sidebar controls never float alone over an empty page.
  * New feature: an `onOptionsEdited` notification hook, invoked after the store has transitioned for any option mutation, so a consumer reading `editedConfig` from inside the callback sees the post-edit state.
  * New feature: a public controllers-refresh entry point on the feature-options webUI, so a plugin can refresh its controller list without re-entering the whole show cycle.
  * New feature: a supported way to enumerate a feature option's configured entries. `enumerateConfiguredEntries` yields each entry addressing an option - the scope it names in the casing the user wrote it, whether it enables or disables, and the value it carries - decoded through the engine's own grammar. A plugin discovering which scopes its users configured no longer re-reads the storage format by hand, so it cannot drift when the grammar grows.
  * New feature: the canonical MQTT configuration surface. `mqttFeatureOptions` returns the broker-URL and topic feature options every MQTT-bearing plugin has been declaring by hand - spread them into your catalog and your plugin speaks the family convention by construction - and `createMqttClient` builds the client from the resolved configuration, returning `null` when no broker is configured so an MQTT-less install never constructs one. Declaring MQTT becomes one line on each side: the options into your catalog, the client from your config.
  * New feature: a sparkline trend-strip primitive for plugin webUIs. Points in, an area-and-line strip out, drawn in `currentColor` so it wears whatever your container wears, with a conveyor-slide update that respects reduced-motion and a pure trend helper that reports rising, falling, or steady against a deadband you choose.
  * New feature: `setAccessoryName`, the accessory-level sibling of `setServiceName`. One call renames an accessory everywhere it carries a name - the display names and the information service's characteristics - from a single sanitized source, so a rename can never leave an accessory answering to two names. A name with nothing left after sanitizing is not applied anywhere: an accessory has to answer to something.
  * New feature: `sameEntries`, an entry-wise array comparator built for persist-on-change: two arrays, your equality for a single pair, strict handling when an entry is missing on one side. A plugin deciding whether anything actually changed before writing state gets one vetted answer instead of another hand-rolled loop.
  * New feature: `RateBudget`, a signal-aware sliding-window rate limiter for pacing outbound work against a budget - so many operations per interval. Callers `acquire()` a grant and wait their turn when the window is spent, and a caller that gives up passes its own signal and consumes no slot. Built for cloud APIs that meter you by the hour and remember it when you forget.
  * New feature: `superviseStream`, the result-carrying sibling of `superviseLoop`. Where `superviseLoop` supervises a loop that produces nothing, `superviseStream` wraps a source that yields values - `for await` its readings and the same supervision contract holds: quiet when the stream ends or its signal tears down, one honest report on a genuine fault.
  * New feature: a `homebridge-plugin-utils/polyfills` entry point carrying the explicit-resource-management bridge - `DisposableStack`, `AsyncDisposableStack`, and `SuppressedError` - so a plugin adopting `using` semantics on the library's Node 22 floor needs no third-party shim.
  * Improvement: value-centric feature options now carry their value behind an `=` delimiter - `Enable.Option=value` globally, `Enable.Option.id=value` at a scope - and the value is free-form text at every scope: periods, interior spaces, even `=` itself, with whitespace tolerated around the delimiter so a hand-spaced entry reads the same as a tight one. The dotted legacy forms keep parsing exactly as they always did, and a configuration modernizes itself into the `=` form as you save edits. Entries written with `=` read as inert on earlier releases.
  * Improvement: value-option fields rest locked and unlock through their checkbox - arming the row is the deliberate gesture that opens the field, so a stray click can no longer edit a value it never meant to touch - and for a value-centric option, entering a value is itself the enabling gesture: type into the field and the option turns on carrying it. An armed row also survives a window-focus departure, so flipping to another app doesn't discard the edit you were mid-way through.
  * Improvement: pending feature-option edits commit and persist when focus leaves the webUI - switching apps or tabs flushes the same way navigating away always has, so an edit made moments before a distraction still reaches your config.
  * Improvement: every await the feature-options page makes during boot is now deadline-bounded, and every failure routes into the existing connection-error retry. A dead host bridge can no longer strand a blank settings page behind an await that never settles - you get the retry affordance instead.
  * Improvement: a superseded copy of your webUI now retires itself. The settings frame is reused across panel opens and each open loads a fresh copy of your module, so an abandoned copy's timers, listeners, and menu handlers would go on running against a page the newest copy owns. Construction now claims the window and stands the predecessor down whole.
  * Improvement: menu tabs draw their active state from the theme's accent - the active tab wears the accent fill, inactive tabs a mode-aware ghost - and they hold those colors through hover, focus, and press in both light and dark modes.
  * Improvement: the Global Options entry presents as a navigable row - the sidebar's heading type, a globe glyph (yours to swap via `sidebar.globalGlyph`), a resting outline, and the same hover and selection treatment as every other destination - rather than a section header pretending not to be clickable.
  * Improvement: value option fields - masked secret fields included - wear the dark form-control treatment in dark mode instead of glaring white.
  * Improvement: plugin-suppliable controller-failure guidance. Set `ui.controllerFailureGuidance` and the connection-error view speaks your topology's language everywhere a controller failure surfaces, instead of one-size-fits-nobody copy.
  * Improvement: one shared recovery button and one failure-text color source across the webUI, so every failure surface looks and behaves the same way.
  * Improvement: the feature-options sidebar width is now the `--fo-sidebar-width` design token, so a plugin anchoring its own chrome to the sidebar references the token instead of mirroring the number.
  * Improvement: `TimerRegistry` can drain every pending timer on demand while staying armed for later registrations, so a mid-lifecycle reset no longer means tearing the registry down and building a new one.
  * Improvement: the timing of an FFmpeg process's failure classification is now a documented contract - the classification is final and readable the moment your abort listener runs, so shutdown logic may rely on that ordering rather than treating it as an implementation accident.
  * Fix: committing an empty value for a feature option clears the option's entry rather than leaving a stale value behind.
  * Fix: unchecking a value-centric feature option that defaults to off clears the option's entry rather than leaving behind an explicit disable that only restates the default.
  * Fix: the feature-options table renders inert - dimmed and unclickable - while a controller's device list loads, so a click in that window can no longer record an option at the wrong scope.
  * Fix: switching views quickly can no longer leave an expanded feature-option category showing empty...an open category now always fills in on the page's next update.
  * Fix: a controller's options page presents at controller scope - the header, the scope coloring, and the inheritance display all agree with the write machinery now, including for controllers whose device list reports a different identity than their sidebar entry.
  * Fix: hardware-accelerated transcoding with caller-supplied video filters no longer fails at the macOS VideoToolbox upload - the pixel-format conversion runs ahead of the hardware handoff, so your filters and the hardware path compose on every platform.
  * Fix: the webUI's menu listeners are registered once across repeated show cycles, rather than stacking a fresh set on every re-entry.
  * Housekeeping.

## 2.2.0 (2026-07-19)
  * New feature: `prepare-ui` now stamps your plugin's webUI script loader into `index.html` as a marked, regenerated region - declare your plugin name in a config comment once and every rebuild keeps the loader current (content-hashed library path included), so the snippet can't drift from the shell it loads.
  * New feature: the stamped webUI loader region now reports its own boot failures on the page. When the settings interface can't start - an unsupported browser, files that won't download from the Homebridge server, or an unexpected error - you get a plain-language message and a screenshot-ready technical-details panel instead of a blank white page, and a boot that simply hangs raises a "taking longer than expected" notice after ten seconds. The panel stands down the instant the interface renders, so a healthy load never shows it.
  * New feature: `prefixedLog`, a pass-through prefixed logging factory. It prefixes every line through a live supplier - so a renamed device shows its new name immediately - while passing parameters straight through to your base logger, which formats once behind its own gate: a disabled debug log never pays for formatting.
  * New feature: `TimerRegistry`, a lifecycle-scoped keyed timer registry. A keyed registration replaces the pending timer under the same key, anonymous one-shots schedule alongside, and every pending timer drains automatically when the registry's `AbortSignal` fires - so a torn-down accessory can't leak timers or fire into dead state.
  * Improvement: the fMP4 test-construction builders are now published on the package's main surface, so a consumer plugin can assemble valid initialization and media fragments in its own tests instead of hand-rolling binary fixtures.
  * Improvement: `FfmpegOptions.hardwareEncodes()` is now public - it reports whether a transcode context runs on the host's hardware encoder in the resolved configuration, so a consumer's narration and policy can key on the same decision the encoder selection itself uses.
  * Improvement: `videoFilters` on the video encoder options - supply your own CPU-side filters (motion interpolation, for example) and the stream and record encoders splice them into the composed filter chain on every platform path, handling the GPU-resident download handoff for you so a hardware-accelerated session and your filters no longer conflict.
  * Improvement: the feature options webUI now decides device-list staleness in the store itself for every dispatcher - including a re-click of the same controller racing its own earlier fetch - so a late result can never overwrite the newest view.
  * Improvement: a configuration sync failure when entering the feature options page now lands on the connection-error view with its retry path, instead of leaving a blank frame behind a toast.
  * Improvement: a documentation-index entry can now opt out of the stamped footer chrome (`footer: false`), matching the masthead opt-out - with both opted out, a linked file such as a changelog stays entirely free of stamped chrome while remaining listed in every documentation index.
  * Improvement: the shared TypeScript config base now resolves `homebridge` and `@homebridge/hap-nodejs` types to your plugin's own installed copies. When you develop against a symlinked homebridge-plugin-utils whose tree pins different homebridge or hap-nodejs versions, the HAP types no longer split into two incompatible identities and flood your editor with false type errors - version skew surfaces only as genuine API incompatibilities, exactly as it would in a published install.
  * Housekeeping.

## 2.1.0 (2026-07-13)
  * Breaking change: the feature options webUI's `getDevices` hook now resolves `{ devices, error }` instead of a bare device array, carrying a connection failure back with the response it belongs to. The `/getErrorMessage` side-channel convention is gone, closing a race where rapid controller switches could show one controller's error under another. The webUI also discards a superseded controller click's late result rather than letting it overwrite the newest view, and a failed re-entry into the feature options page - from the menu or the connection-error retry - surfaces as an error toast rather than vanishing. The default Homebridge accessory-cache device source resolves the same shape, so device-only plugins need no changes.
  * New feature: the CLI's `prepare-docs` can now generate your plugin family's shared documentation chrome - the masthead and documentation index across your README, docs, and webUI support page - from a single manifest, so the common elements can't drift between plugins.
  * New feature: `guardedDispatch` wraps the async handlers HomeKit invokes without awaiting, so a failure inside them is contained and reported instead of escaping as an unhandled rejection.
  * New feature: the fMP4 assembler and recording process surfaces now expose a tagged segment stream that distinguishes the initialization segment from media segments, so a consumer can route each without re-parsing.
  * Improvement: a failed first-run submit in the webUI now surfaces as an error toast, whether the failure lands before the page swap (you stay on the first-run form) or after it (the main shell stays usable).
  * Fix: restored Node 22 compatibility to RTP port reservation with an internal `DisposableStack` implementation.
  * Housekeeping.

## 2.0.0 (2026-07-07)
  * Breaking change: the feature options web UI has been rebuilt on a new reactive architecture, and its internal module files were reorganized (the old `webUi-featureoptions-*.mjs` files are gone). It re-reads the host configuration when you open it, so a change made on the Settings tab is reflected on return, and it flushes any pending edit when you leave, so a toggle made right before navigating away still reaches the config. Just re-run `prepare-ui` to mirror the new files into your plugin; only a plugin that loaded those individual module files by name needs to update.
  * Breaking change: `FeatureOptions.color()` has been removed. The web UI now derives its scope-based coloring internally, so the method had no remaining callers. If you called it directly, resolve the scope with `FeatureOptions.scope()` and map it to your own class.
  * Breaking change: the FFmpeg, RTP, MQTT, and backpressure classes are now constructed from a single options object instead of positional arguments. `FfmpegProcess`, `FfmpegStreamingProcess`, `FfmpegExec`, `FfmpegRecordingProcess`, `FfmpegLivestreamProcess`, and `RtpDemuxer`, along with `MqttClient`, `BackpressureWriter`, and `RtpPortAllocator.reserve()`, now take one `init`/config object whose named fields replace the old positional parameters.
  * Breaking change: long-lived objects now spawn on construction and tear down through `AbortSignal` and `AsyncDisposable` rather than imperative start/stop/close. `FfmpegProcess.start()`/`stop()`, `FfmpegLivestreamProcess.start()`, `RtpDemuxer.close()`, `BackpressureWriter.close()`, and `RtpPortAllocator.cancel()` are gone - construct the object (it starts immediately), pass an `AbortSignal` to cancel it, and manage its lifetime with `await using` (or call `abort()`). `FfmpegProcess` and `RtpDemuxer` are no longer `EventEmitter`s: await their `ready`/`exited`/`mediaReady` promises instead of subscribing to events, and `BackpressureWriter.write()` is now `async`.
  * Breaking change: `FfmpegCodecs` is now built through the static factories `FfmpegCodecs.probe()` and `FfmpegCodecs.fromState()` instead of `new FfmpegCodecs(options)` plus an instance `probe()`. The constructor is private, and `probe()` resolves to a ready `FfmpegCodecs` (or `null`) rather than a boolean.
  * Breaking change: several FFmpeg members were renamed or removed. `FfmpegExec.exec()` is now `result()` (its input moves to `init.stdin` and the result shape changed); `FfmpegRecordingProcess.segmentGenerator()` is now `segments()`; `FfmpegOptions.codecSupport` is gone (read `ffmpegOpts.config.codecSupport`); and `FfmpegOptions.hostSystemMaxPixels` is replaced by the context-aware `maxSourcePixels(context)` accessor, which reports the hardware-encode pixel ceiling based on the actual session rather than the host alone. The `FfmpegStreamingProcess.ffmpegProcess`, `FfmpegLivestreamProcess.initSegment` (use `getInitSegment()`), and `RtpDemuxer.socket`/`isRunning` accessors were also removed.
  * Breaking change: `MqttClient` methods no longer take a leading device-id argument. `publish()`, `subscribe()`, `subscribeGet()`, and `subscribeSet()` drop the `id` parameter (and `subscribeGet`/`subscribeSet` drop the trailing `log`); `publish()` is now `async`.
  * Breaking change: `retry()` has a new signature - its operation receives an `AbortSignal` and must throw to signal failure (returning `false` no longer means "failed"), its second argument is an options object rather than a numeric interval, and it resolves to your operation's value (`Promise<T>`); it also gained an optional `shouldRetry` predicate and unbounded-attempt support. The `sleep()` and `runWithTimeout()` helpers have been removed in favor of the signal-aware wait primitives.
  * New feature: `hblog`, a zero-dependency log-tailing tool for `homebridge-config-ui-x`. Use it from the command line (`hblog -f` live-tails the log; `-n N`/`--all` pull history; `-p`/`-g`/`-l` filter by plugin, grep, or level; `--since`/`--until` restrict output to a time window; `--json` emits NDJSON) or programmatically via `import { HomebridgeLogClient } from "homebridge-plugin-utils"` for an `AsyncDisposable` client whose `history()`, `follow()`, and `tail()` channels stream parsed log records. The live tail rides the UI's Socket.IO stream (cheap, incremental, with automatic reconnect and ping-liveness), and deep history falls back to a one-shot whole-file download only when you explicitly ask for it. Connection settings come from flags, the `HBLOG_*` environment variables, or an optional `~/.hblog.json`.
  * New feature: a `homebridge-plugin-utils` command-line tool with two subcommands. `prepare-ui` mirrors the compiled web UI into your plugin's `homebridge-ui/public/lib` under a content-hashed, versioned folder, so the browser never serves a stale cached copy after you rebuild. `prepare-docs` regenerates your plugin's Feature Options reference straight from its catalog, so the docs can't drift from the options you actually ship.
  * New feature: `superviseLoop` runs a detached, signal-bound async loop and keeps it honest - it stays quiet when the loop ends or its signal is torn down, and hands a genuine failure to your error handler exactly once, so the same resilient background-loop boilerplate no longer has to be hand-copied (and quietly drift) across a plugin.
  * New feature: `loopFaultReporter` is the ready-made `superviseLoop` error handler - hand it your logger and a label and drop it straight into `onError`, and a faulted loop is reported with one consistent, operator-friendly message (formatted through `formatErrorMessage`) instead of every plugin spelling out its own.
  * New feature: `FeatureOptions.logFeature()` emits your plugin's startup feature log with one consistent convention - it reports a feature only when it deviates from its default (in either direction) and stays silent otherwise, and it renders values through a shared, named formatter registry (`bps`, `kbps`, `bytes`, `percent`, `ms`, `seconds`) so every plugin shows bitrates, sizes, and durations the same way. The underlying magnitude formatters are exported on their own too (`formatBps`, `formatBytes`, `formatMs`, `formatPercent`, `formatSeconds`).
  * New feature: homebridge-core and HAP const enums are now mirrored at runtime, so you can value-access them under `verbatimModuleSyntax` without a separate import - `APIEvent` (for example `APIEvent.DID_FINISH_LAUNCHING`) plus the full camera-plugin HAP surface (audio and video codec types, sample rates, H.264 level and profile, SRTP suites, and more).
  * New feature: an injectable `Clock` time seam, with a `TestClock` double, so time-dependent code can be tested deterministically instead of waiting on the wall clock.
  * New feature: a shippable `noOpLog` no-op logger, for code paths that need a concrete logger but want no output.
  * New feature: `capabilityGate` builds a `validService` predicate for a service gated on both a hardware capability and a user toggle. It applies an additive-eager, subtractive-conservative asymmetry - a disabled toggle always removes the service, while a transient capability-false keeps an existing service rather than dropping it, and a new service is added only once the capability reports. Pass the result straight to `validService`.
  * New feature: the package now ships an explicit `exports` map defining its public surface, so imports resolve through stable, documented entry points rather than reaching into internal files.
  * New feature: a shippable `@hjdhjd` ESLint preset you can extend with `homebridge-plugin-utils/eslint`. It carries a small set of in-house rules under the `@hjdhjd` namespace, including the `@hjdhjd/comment-style` enforcement rule that keeps comments grep-able and rendering-stable, with autofixes for Unicode-glyph drift, em-dashes, decorative banners, and box-drawing characters.
  * Improvement: two-way audio (talkback) now forwards RTP and RTCP over a single socket with source-port symmetry and a built-in RTCP keepalive heartbeat, which keeps FFmpeg's audio input alive through the quiet stretches of a two-way call.
  * Improvement: RTP and streaming return sockets can now bind to a kernel-assigned ephemeral port, eliminating a reserve-then-rebind race that could occasionally collide on a busy host.
  * Improvement: compatibility with Homebridge 2.0.
  * Improvement: the TypeScript build configuration has been modernized - it now emits source maps and declaration maps so you can step into and jump to `homebridge-plugin-utils` source while developing against it locally (the declaration maps are stripped from the published package to keep the tarball lean), and its relative-import handling lets the source run directly under Node's type-stripping while the published files keep fully-resolvable specifiers.
  * Fix: `getServiceName` is now a pure read - it no longer lazily attaches the name characteristics as a side effect of reading the name.
  * Fix: a cold-start stream is no longer torn down before its first return packet arrives; the streaming inactivity watchdog now arms on the first inbound packet rather than at startup.
  * Housekeeping.

## 1.35.0 (2026-04-07)
  * New feature: `BackpressureWriter`, a backpressure-aware write queue that handles the full serialize-write-pause-drain dance for you when feeding data into writable streams - handy for piping fMP4 segments into FFmpeg without drowning it.
  * New feature: `hasAudioTrack` inspects an fMP4 initialization segment and tells you whether it contains an audio track, which is useful for deciding whether to wire up audio on the FFmpeg command line at all.
  * Improvement: fMP4 box parsing in HKSV recording and livestreaming is now faster and shares its plumbing with the standalone fMP4 utilities, so the two parsers can't drift apart.
  * Improvement: `FfmpegProcess.hasError`, `isEnded`, and `isStarted` are now formally read-only. Reading them works as it always did - we're just making the existing "please don't touch these" contract enforceable by the compiler.
  * Improvement: `FfmpegOptions.codecSupport` is now read-only, because there's no reason anyone should ever be reassigning it after construction.
  * Improvement: `RtpPortAllocator` no longer gets stuck in an infinite loop when asked for a specific port that's already reserved. It now cleanly reports failure so the caller can retry.
  * Improvement: `retry()` is now an iterative loop rather than a recursive call chain. Same behavior, clearer control flow.
  * Improvement: `validateName` compiles its regex once at module scope, giving the `sanitizeName` fast path a little more pep.
  * Improvement: codec probing accumulates decoder and encoder sets cleanly even if a codec appears on multiple lines, and probing failures no longer double-log when FFmpeg isn't in your path.
  * Improvement: error messages in MQTT and codec probing no longer end with double periods when the underlying error message already includes one.
  * Housekeeping.

## 1.34.0 (2026-04-04)
  * Breaking change: `toCamelCase` has been removed. Use `toStartCase` instead - the new name accurately reflects the function's behavior of capitalizing every word unconditionally.
  * Breaking change: `FfmpegProcess.process` is no longer publicly accessible. Use the `stdin`, `stdout`, `stderr` getters, or `FfmpegStreamingProcess.ffmpegProcess` for process-level access.
  * Behavior change: `sleep` now returns `Promise<void>` instead of `Promise<NodeJS.Timeout>`. No consumer should be affected since the resolved value was never meaningful.
  * Improvement: feature option lookups are now significantly faster, using an indexed approach that resolves options in constant time rather than scanning the full configuration on every query.
  * Improvement: fMP4 recording and livestreaming now share a cleaner internal architecture, with audio filter, video filter, and audio transcoding options available to both recording and livestream sessions.
  * Improvement: FFmpeg process stream handling is now more robust, with improved error reporting, more accurate process lifecycle detection, and better protection against edge cases in fMP4 box parsing.
  * Fix: MQTT unsubscribe now correctly notifies the broker to stop sending messages for the topic, rather than only removing the local callback.
  * Housekeeping.

## 1.33.0 (2026-03-20)
  * New feature: fMP4 box parsing utilities for locating ISO BMFF boxes, detecting keyframe segments, and splitting moof/mdat components.
  * Improvement: expose hardware download filters for use outside the encoder pipeline.
  * Housekeeping.

## 1.32.0 (2026-02-14)
  * New feature: add separate audio input support for fMP4 livestreaming, enabling devices like DoorBird where video and audio are served from different endpoints.
  * Improvement: modernize ESLint configuration for ESLint 10 readiness.
  * Housekeeping.

## 1.31.0 (2026-01-24)
  * Fix: address an issue where certain service types were not correctly identified for Name characteristic support.
  * Fix: resolve an issue where FFmpeg command execution could hang indefinitely when process creation failed.
  * Fix: ensure codec detection methods return correct boolean values when a codec is not found.
  * Improvement: additional linting rules.
  * Improvement: optimized service UUID lookups with cached Sets for O(1) performance.
  * Housekeeping.

## 1.30.0 (2026-01-10)
  * Improvement: additional linting rules.
  * Housekeeping.

## 1.29.5 (2025-12-31)
  * Housekeeping.

## 1.29.4 (2025-11-24)
  * Housekeeping.

## 1.29.3 (2025-09-15)
  * Housekeeping.

## 1.29.2 (2025-09-05)
  * Housekeeping.

## 1.29.1 (2025-09-01)
  * Housekeeping.

## 1.29.0 (2025-09-01)
  * Improvement: additional linting rules.
  * Improvement: CPU generation detection now encompasses Apple Silicon as well Intel CPUs. `intelGeneration` has now become `cpuGeneration` as a result, but the semantics are identical.
  * Improvement: modernized the hardware acceleration pipeline to utilize hardware scaling whenever possible (and working correctly) and prepared for the future including FFmpeg 8.0 support.
  * Improvement: added audio and video filter support to HKSV event recording.
  * Improvement: the feature option webUI now maintains the context of what category groups you've left expanded and collapsed.
  * Housekeeping.

## 1.28.0 (2025-08-24)
  * Improvement: additional linting rules.
  * Improvement: refinement to FFmpeg-related functions.
  * Housekeeping.

## 1.27.2 (2025-08-11)
  * Improvement: additional linting rules.
  * Housekeeping.

## 1.27.1 (2025-08-09)
  * Fix: ensure we honor Homebridge Config UI X's lighting theme overrides.
  * Housekeeping.

## 1.27.0 (2025-08-08)
  * Breaking change: feature option webUI has been completely rewritten and enhanced to support Homebridge Config UI's theming, a more responsive UI, search, and other fun goodies.
  * Improvement: value-centric feature options can specify their size so they render in a more user-friendly manner.
  * Improvement: additional linting rules.
  * Housekeeping.

## 1.26.1 (2025-07-26)
  * Housekeeping.

## 1.26.0 (2025-07-15)
  * Fix: address a regression in `validateName`.
  * Improvement: minor improvements to FFmpeg processing.
  * Housekeeping.

## 1.25.0 (2025-07-06)
  * Behavior change: `acquireService` will no longer attempt to rename a service if it's already been created. To get or set a service's user-visible name, use `getServiceName` and `setServiceName`.

## 1.24.0 (2025-07-05)
  * Behavior change: `validateName` is now `sanitizeName`.
  * New feature: `getServiceName` and `setServiceName` will get or set a service's user-visible name.
  * Improvement: A new `validateName` function that returns whether or not a name meets HomeKit naming rules.
  * Improvement: `acquireService` no longer requires a HAP context object. It will derive it from the service instead.
  * Improvement: added matching semantics to `audioEncoder` to mirror `videoEncoder` and better future-proof it. `EncoderOptions` are now `VideoEncoderOptions` as well.
  * Housekeeping.

## 1.23.0 (2025-06-17)
  * Improvement: added `intelGeneration` for better CPU detection of Intel CPU capabilities, particularly as it relates to AV1.
  * Improvement: AV1 decoding will be disabled if an Intel CPU below the 11th generation, since they don't have AV1 decoding available.
  * Housekeeping.

## 1.22.0 (2025-06-14)
  * Improvement: added AV1 support for decoding in FFmpeg.
  * Improvement: exposed the `start` method and the underlying `ChildProcess` in `FfmpegProcess` for use by consumers.
  * Housekeeping.

## 1.21.1 (2025-06-02)
  * Improvement: adjust `audioEncoder` semantics when we use `aac_at` to use `cbr` rather than `cvbr` for better HomeKit compatibility especially in very low bitrate scenarios.
  * Housekeeping.

## 1.21.0 (2025-06-01)
  * Improvement: evolved `audioEncoder` semantics to support multiple encoding types (AAC_LC and AAC_ELD).
  * Improvement: added additional semantics to `FfmpegRecordingProcess` and `FfmpegLivestreamProcess`.
  * Housekeeping.

## 1.20.0 (2025-05-31)
  * Improvement: evolving FFmpeg-related semantics for better future-proofing and growth. Now includes the ability to specify which audio and video stream to use when recording or segmenting into a livestream.
  * Fix: address audio sync issues when recording HKSV events.
  * Housekeeping.

## 1.19.0 (2025-05-29)
  * Improvement: added additional semantics to `videoEncoder` to address QSV-specific use cases.
  * Housekeeping.

## 1.18.0 (2025-05-27)
  * Improvement: added additional semantics to `validService`.

## 1.17.0 (2025-05-26)
  * Improvement: added options to selectively enable verbosity on specific FFmpeg recording or livestream instances.
  * Improvement: evolved semantics for FFmpeg recording to specify what the input codec is to better support hardware acceleration scenarios.
  * Housekeeping.

## 1.16.0 (2025-05-18)
  * New feature: FFmpeg process utilities, including well-tested capabilities that provide livestreaming, HomeKit Secure Video (HKSV) event recording, and more. These capabilities were ported over and enhanced from my existing [Homebridge UniFi Protect](https://github.com/hjdhjd/homebridge-unifi-protect) plugin.
  * Improvement: significant documentation updates.
  * Fix: address a minor issue in value-centric feature option detection.
  * Housekeeping.

## 1.15.3 (2025-03-16)
  * Housekeeping.

## 1.15.2 (2025-03-16)
  * Housekeeping.

## 1.15.1 (2025-03-16)
  * Housekeeping.

## 1.15.0 (2025-03-16)
  * New feature: `formatBps` to format bitrates to bps, kbps, and Mbps.
  * Housekeeping.

## 1.14.0 (2025-01-05)
  * New feature: `toCamelCase` to camel case a string.
  * Housekeeping.

## 1.13.0 (2024-12-23)
  * Behavior change: don't show the first run screen if there are no devices, but the user has configured everything they needed to.
  * Housekeeping.

## 1.12.0 (2024-12-21)
  * Improvement: remove support for anything below Node 20 and optimize for Node 20 and above.
  * Housekeeping.

## 1.11.3 (2024-12-08)
  * Fix: minor regression in `retry`.
  * Housekeeping and documentation updates.

## 1.11.2 (2024-12-08)
  * Minor fixes and enhancements.
  * Housekeeping.

## 1.11.1 (2024-12-07)
  * Minor fixes and enhancements.
  * Housekeeping.

## 1.11.0 (2024-12-07)
  * Breaking change: `serial` is now `serialNumber` in the feature option webUI configuration to be consistent with the `SerialNumber` characteristic in Homebridge/HomeKit.
  * Behavior change: value-centric feature options can now be explicitly disabled like binary feature options. `null` will be returned when a value-centric feature option has been disabled.
  * Behavior change: the feature option webUI now handles value-centric feature options like binary feature options, with the ability to explicitly disable them.
  * Housekeeping.

## 1.10.2 (2024-10-14)
  * Housekeeping.

## 1.10.1 (2024-10-12)
  * Housekeeping.

## 1.10.0 (2024-10-12)
  * New feature: `Nullable` as a template utility type.
  * Housekeeping.

## 1.9.0 (2024-09-29)
  * New feature: `validateName` to ensure a proper HomeKit name.
  * Improvement: `acquireService` will now filter names through `validateName` as well.
  * Housekeeping.

## 1.8.2 (2024-09-22)
  * Housekeeping.

## 1.8.1 (2024-09-14)
  * Housekeeping.

## 1.8.0 (2024-09-14)
  * Improvement: additional typechecking.

## 1.7.0 (2024-08-04)
  * Update to ESlint v9.
  * Housekeeping.

## 1.6.1 (2024-07-22)
  * Housekeeping.

## 1.6.0 (2024-07-20)
  * New feature: added `acquireService` and `validService` functions to allow for convenient service creation, retrieval, naming, and validation.
  * Improvement: additional linting rules.
  * Housekeeping.

## 1.5.0 (2024-06-14)
  * New feature: added `runWithTimeout` function to allow the arbitrary execution of a promise with a guaranteed timeout.

## 1.4.0 (2024-06-06)
  * Improvement: additional typechecking.

## 1.3.0 (2024-06-03)
  * New feature: added a limit option to the retry utility function.

## 1.2.0 (2024-06-01)
  * New feature: full two-level configuration is now available via the webUI. You can now more fully configure feature option webUIs like the ones used in [homebridge-unifi-protect](https://github.com/hjdhjd/homebridge-unifi-protect) to simpler ones like the ones used in [homebridge-hunter-hydrawise](https://github.com/hjdhjd/homebridge-hunter-hydrawise) and [homebridge-ratgdo](https://github.com/hjdhjd/homebridge-ratgdo).
  * New feature: added a robust UDP port allocator and manager to allow you to safely reserve and use UDP ports within Node. This is necessary in Homebridge in part because FFmpeg does not let you specify the port numbers for both the data and control channels in it's RTP support - they must be consecutive. This necessitates a port manager like `RtpPortAllocator` to allocate and manage UDP port reservations across your plugin to ensure there are no conflicts. This problem is really only encountered in the scenario where you have return audio (aka two-way audio) requirements, such as for a doorbell where the HomeKit client app needs to send audio back to the doorbell.
  * New feature: added RTP demuxer capabilities since FFmpeg does not currently support RFC 5761 (multiplexing RTP data and control packets on a single port) and HomeKit requires this for two-way audio capabilities.
  * New feature: added various TypeScript utility types like DeepPartial and DeepReadonly.
  * Improvement: added a show method on the webUi class to separate instantiation from UI rendering.
  * Improvement: added a color method to the feature options class to provide additional visual context to option scope and hierarchy.
  * Improvement: further refinements to our linting rules to ensure consistency across plugins.
  * Housekeeping.

## 1.1.0 (2024-05-20)
  * New feature: added optional firstRunInit, firstRunRequired, and firstRunSubmit handlers for additional customization in the firstRun workflow.
  * New feature: globals are now shared for eslint.
  * Housekeeping.

## 1.0.0 (2024-05-18)
  * Initial release with support for feature options, feature option webUI, plugin MQTT client support, and common linting and build scripts.
