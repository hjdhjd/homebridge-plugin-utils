**homebridge-plugin-utils**

***

<SPAN ALIGN="CENTER" STYLE="text-align:center">
<DIV ALIGN="CENTER" STYLE="text-align:center">

# Homebridge Plugin Utilities

[![Downloads](https://img.shields.io/npm/dt/homebridge-plugin-utils?color=%23491F59&logo=icloud&logoColor=%23FFFFFF&style=for-the-badge)](https://www.npmjs.com/package/homebridge-plugin-utils)
[![Version](https://img.shields.io/npm/v/homebridge-plugin-utils?color=%23491F59&label=Latest%20Version&logo=homebridge&logoColor=%23FFFFFF&style=for-the-badge)](https://www.npmjs.com/package/homebridge-plugin-utils)
[![Homebridge Discord](https://img.shields.io/discord/432663330281226270?color=%23491F59&label=Discord&logo=discord&logoColor=%23FFFFFF&style=for-the-badge)](https://discord.gg/QXqfHEW)

## Opinionated utilities to provide useful capabilities and create rich configuration webUI experiences for Homebridge plugins.
</DIV>
</SPAN>

`homebridge-plugin-utils` is a utility library for [Homebridge](https://homebridge.io) [plugins](https://developers.homebridge.io) that aims to provide a set of common core capabilities that can accelerate and streamline plugin development. It's opinionated and largely derived from my other plugins and my desire to increase code reuse and make it easier to provide rich capabilities across all my plugins so that each of my plugins can focus on providing their unique capabilities rather than copying over the same capabilities (feature options, MQTT support, and a rich webUI interface to name a few) time after time.

The design decisions are driven by my own needs as I continue to create, evolve, and maintain my plugins but I also wanted to provide these as a resource to others, should it be of interest.

## Modules

| Module | Description |
| ------ | ------ |
| [accessory-persistence](accessory-persistence.md) | Batched saves of a plugin's changed accessories to the Homebridge accessory cache. |
| [api-dispatcher](api-dispatcher.md) | A pooled HTTP dispatcher carrying vetted defaults for talking to a cloud API or a local gateway. |
| [async-disposable-stack](async-disposable-stack.md) | A drop-in implementation of the TC39 Explicit Resource Management `AsyncDisposableStack`. |
| [async-queue](async-queue.md) | A single-consumer FIFO between a producer that pushes whenever it likes and one asynchronous consumer that reads at its own pace. |
| [backpressure](backpressure.md) | AsyncDisposable write queue that serializes Buffer writes onto a Node [Writable](https://nodejs.org/api/stream.html#class-streamwritable), respects backpressure via the stream's `drain` event, and composes into the library's `AbortSignal`-driven lifecycle so a parent signal can tear the writer down uniformly with every other HBPU resource class. |
| [clock](clock.md) | An injectable clock interface, and the cancellable deadline built on it. |
| [clock-double](clock-double.md) | A reusable, controllable [Clock](clock.md#clock) test double. |
| [coalesce](coalesce.md) | One asynchronous pass at a time, with a burst of triggers collapsing into a single follow-up. |
| [connection-fault](connection-fault.md) | The one level a connection fault is logged at, read from its transport classification and whether the fault ended a long-lived connection that had been working. |
| [delivery-supervisor](delivery-supervisor.md) | Windows of named slots that each settle exactly once, under one deadline armed on the injected clock. |
| [dgram-util](dgram-util.md) | Single source of truth for the `"ipv4"` / `"ipv6"` -> `node:dgram` translations every datagram consumer in the library needs. |
| [disposable-stack](disposable-stack.md) | A drop-in implementation of the TC39 Explicit Resource Management `DisposableStack`. |
| [doc-json](doc-json.md) | The JSON counterpart to the family's marked-region splice: the in-place replacement of a single top-level string member's value in a document a human authors and reads. |
| [doc-markdown](doc-markdown.md) | The markdown mechanics every documentation generator in the family composes over: the in-place splice of a marked region, and the markdown table with padded columns, with the escape a cell's text takes before it goes in. |
| [docChrome](docChrome.md) | A shared documentation-chrome renderer for the family's plugins. |
| [featureOptions](featureOptions.md) | A hierarchical feature option system for plugins and applications. |
| [featureOptions-docs](featureOptions-docs.md) | A shared documentation renderer for the [FeatureOptions](featureOptions.md#featureoptions) catalog. |
| [featureOptions-retired](featureOptions-retired.md) | Retired feature option families, declared as data and translated through the engine's own grammar. |
| [featureOptions-setting](featureOptions-setting.md) | **Why this file exists.** Homebridge hands a plugin its configuration as untyped JSON, so the `options` setting reaches every reader as whatever the user's file holds. `FeatureOptions`, the retired-option translation and a plugin's own code that reads the setting outside the engine, a settings page's migration or first-run write among them, must all read a setting that is not a list of option strings the same way rather than throw on it, so the rule lives here once and is public through the package root. It imports nothing, so the browser loads it beside the modules that use it. |
| [ffmpeg/codecs](ffmpeg/codecs.md) | Probe FFmpeg capabilities and codecs on the host system. |
| [ffmpeg/exec](ffmpeg/exec.md) | One-shot FFmpeg execution with composed signal lifetime. |
| [ffmpeg/exec-process-double](ffmpeg/exec-process-double.md) | An FFmpeg-free [ExecProcess](ffmpeg/exec.md#execprocess) test double. |
| [ffmpeg/fmp4](ffmpeg/fmp4.md) | ISO BMFF (fMP4) box parsing utilities for working with fragmented MP4 data. |
| [ffmpeg/fmp4-builders](ffmpeg/fmp4-builders.md) | Shared ISO BMFF (fMP4) byte-level construction builders. |
| [ffmpeg/fmp4-capture-carry](ffmpeg/fmp4-capture-carry.md) | The capture-time carry a transcoding process dates its outputs through: what it reads of the input, the rule each output's anchor is set by, and why it stands down. |
| [ffmpeg/fmp4-command-line](ffmpeg/fmp4-command-line.md) | The pieces every fMP4 command line is built from: the arguments that open it, from the global flags through the input, and the arguments that end each output it writes, through that output's pipe. |
| [ffmpeg/fmp4-transcode](ffmpeg/fmp4-transcode.md) | One FFmpeg process that decodes a plugin's fMP4 stream once and writes each output it asks for as HEVC and Opus fMP4, for HomeKit's newer camera form. |
| [ffmpeg/fmp4-transcode-channel](ffmpeg/fmp4-transcode-channel.md) | The hand-off of one transcoding output to its reader, as `TranscodeOutputChannel` makes it. |
| [ffmpeg/fmp4-transcode-plan](ffmpeg/fmp4-transcode-plan.md) | Whether a camera's fMP4 stream needs converting for HomeKit's newer camera form, and what converting it takes. |
| [ffmpeg/fmp4-transcode-process-double](ffmpeg/fmp4-transcode-process-double.md) | An FFmpeg-free [TranscodeProcess](ffmpeg/fmp4-transcode.md#transcodeprocess) test double. |
| [ffmpeg/fmp4-transcode-setup](ffmpeg/fmp4-transcode-setup.md) | What a transcoding process builds from once its plan admits it, and the rule each output of a transcode is planned by. |
| [ffmpeg/hap-enums](ffmpeg/hap-enums.md) | Mirrors HAP protocol const enum values that HomeKit camera plugins need at value-side runtime. `verbatimModuleSyntax` disallows value imports of ambient const enums, so the numeric and string contracts from hap-nodejs must be re-declared at value-side. Centralizing the mirrors here gives every consumer a single import path and a single update point if upstream `hap-nodejs` ever changes a value. |
| [ffmpeg/livestream-process-double](ffmpeg/livestream-process-double.md) | An FFmpeg-free [LivestreamProcess](ffmpeg/record.md#livestreamprocess) test double. |
| [ffmpeg/mp4-assembler](ffmpeg/mp4-assembler.md) | AsyncDisposable fMP4 segment assembler. |
| [ffmpeg/mp4-frame-feed](ffmpeg/mp4-frame-feed.md) | Feeds an fMP4 stream to a [BackpressureWriter](backpressure.md#backpressurewriter) one video frame at a time. |
| [ffmpeg/mp4-parser](ffmpeg/mp4-parser.md) | Pure stateful byte-to-record parser for ISO BMFF (fMP4) box streams. |
| [ffmpeg/options](ffmpeg/options.md) | Homebridge FFmpeg transcoding, decoding, and encoding options, selecting codecs, pixel formats, and hardware acceleration for the host system. |
| [ffmpeg/process](ffmpeg/process.md) | FFmpeg process management with AbortSignal-based lifecycle. |
| [ffmpeg/process-ending](ffmpeg/process-ending.md) | The ending an FFmpeg process hands its `onFailed` and `onTimeout` callbacks, and the verdict each answers. |
| [ffmpeg/record](ffmpeg/record.md) | fMP4 FFmpeg processes for HomeKit Secure Video (HKSV) events and livestreaming. |
| [ffmpeg/recording-process-double](ffmpeg/recording-process-double.md) | Reusable test doubles for the recording dependency-inversion boundary. |
| [ffmpeg/rtp](ffmpeg/rtp.md) | Signal-driven RTP/RTCP demultiplexing, FFmpeg keepalive heartbeat, and UDP port reservation for FFmpeg-based HomeKit livestreaming. |
| [ffmpeg/rtp-bind-faults](ffmpeg/rtp-bind-faults.md) | The bind faults every socket double the package ships shares: the check a scripted answer is read through, and the error a refused bind raises. |
| [ffmpeg/rtp-demuxer-double](ffmpeg/rtp-demuxer-double.md) | A socket-free [RtpDemuxerHandle](ffmpeg/rtp.md#rtpdemuxerhandle) test double. |
| [ffmpeg/rtp-parser](ffmpeg/rtp-parser.md) | Pure stateful byte-to-record parser for RTP and RTCP datagrams multiplexed on a single UDP port per RFC 5761. |
| [ffmpeg/rtp-port](ffmpeg/rtp-port.md) | The port rule the two-way audio demuxer shares with its doubles. |
| [ffmpeg/rtp-probe-socket-double](ffmpeg/rtp-probe-socket-double.md) | A socket-free probe-socket test double for the RTP port allocator. |
| [ffmpeg/settings](ffmpeg/settings.md) | - |
| [ffmpeg/stream](ffmpeg/stream.md) | HomeKit livestreaming FFmpeg process with a signal-driven internal stream-health monitor. |
| [ffmpeg/streaming-process-double](ffmpeg/streaming-process-double.md) | An FFmpeg-free [StreamingProcess](ffmpeg/stream.md#streamingprocess) test double. |
| [formatters](formatters.md) | **Why this file exists.** `featureOptions.ts` ships into `dist/ui/` for the browser to load (via the browser-module copy step). The catalog's built-in formatter registry needs `formatBps`, `formatBytes`, `formatMs`, `formatPercent`, and `formatSeconds` at runtime - and pulling them from `util.ts` would drag in `util.ts`'s Node-only dependency graph, which the browser cannot resolve. This module is the SSOT for the magnitude-rendering policy. It has zero runtime imports of any kind, so shipping it alongside `featureOptions.js` is safe in any runtime that can execute ES2024+ JavaScript. |
| [homebridge-enums](homebridge-enums.md) | Mirrors the const enum values every Homebridge plugin needs at value-side runtime, sourced from the "homebridge" module surface: `APIEvent` from homebridge-core's `api.d.ts`, and `Categories` from hap-nodejs's `Accessory.d.ts`, `HAPStatus` from its `HAPServer.d.ts`, `ChangeReason` and `Perms` from its `Characteristic.d.ts` and `ServiceEventTypes` from its `Service.d.ts` as "homebridge" re-exports them. `CharacteristicWarningType`, from hap-nodejs's `Accessory.d.ts`, is the one "homebridge" does not re-export, so it is sourced from hap-nodejs directly. `verbatimModuleSyntax` disallows value imports of ambient const enums, so those contracts are re-declared here at value-side. This is the plugin-facing counterpart of the camera-protocol mirrors in `ffmpeg/hap-enums.ts`: every plugin registers for the `api` lifecycle events, any plugin that registers an accessory names its category, any plugin that reports a device fault to HomeKit names a status code, any plugin that selects an accessory's characteristics by permission names the flag it selects on, any code that listens on a service names the event it listens for and the reason a characteristic changed, and a plugin's suite that reads the warnings HAP raises names the kind it reads, so centralizing the mirrors gives every consumer a single import path and a single update point. |
| [homekit-name](homekit-name.md) | **Why this file exists.** A plugin's settings page names accessories too, and a name it lets a user save has to pass the rule HomeKit holds the plugin to, so the page needs `sanitizeName` and `validateName` at runtime. Pulling them from `util.ts` would drag in `util.ts`'s Node-only dependency graph, which the browser cannot resolve, so the rule lives here as the one definition the server side and the browser read. It has zero runtime imports of any kind, so it ships into `dist/ui/` through the browser-module list and loads in any runtime that can execute ES2024+ JavaScript. |
| [http-listener](http-listener.md) | One plugin-hosted HTTP listener, shaped to the library's own lifecycle model. |
| [http-listener-double](http-listener-double.md) | A socket-free [HttpListener](http-listener.md#httplistener) test double. |
| [logclient/auth](logclient/auth.md) | Token acquisition for the Homebridge UI log client. |
| [logclient/cli](logclient/cli.md) | The `hblog` command-line bin. |
| [logclient/cli-run](logclient/cli-run.md) | The `hblog` command-line logic, written pure-by-injection. |
| [logclient/client](logclient/client.md) | AsyncDisposable client for the Homebridge UI log stream. |
| [logclient/config](logclient/config.md) | CLI-layer configuration for the `hblog` tool: loading the optional `~/.hblog.json` file and the pure merge of file / environment / flags into a connection. |
| [logclient/endpoints](logclient/endpoints.md) | Single authority for constructing the URLs the log client connects to. |
| [logclient/filter](logclient/filter.md) | Pure [LogRecord](logclient/types.md#logrecord) filter construction. |
| [logclient/frame](logclient/frame.md) | Pure Engine.IO / Socket.IO v4 wire codec. |
| [logclient/parser](logclient/parser.md) | Pure, incremental text-to-[LogRecord](logclient/types.md#logrecord) parsing for the Homebridge UI log stream. |
| [logclient/rest](logclient/rest.md) | Streamed REST log retrieval for the Homebridge UI log client. |
| [logclient/socket](logclient/socket.md) | AsyncDisposable live-log socket for the Homebridge UI log stream. |
| [logclient/socket-double](logclient/socket-double.md) | Reusable test doubles for the log client's two socket boundaries. |
| [logclient/stitch](logclient/stitch.md) | Pure join of a REST history tail with a socket-seeded live buffer. |
| [logclient/time-expression](logclient/time-expression.md) | Pure, CLI-layer parsing of the `hblog` `--since`/`--until` time expressions into an absolute epoch interval. |
| [logclient/time-window](logclient/time-window.md) | The internal time-window stream transform for the `hblog` CLI. |
| [logclient/types](logclient/types.md) | Shared, dependency-light type definitions for the Homebridge UI log client. |
| [mark-handled](mark-handled.md) | **Why this file exists.** The webUI ships into `dist/ui/` for the browser to load (via the browser-module copy step), and the promises it memoizes for the life of a page - the theming registration, the catalog read - need the same handled mark the library's own promise handles use. Pulling that mark from `util.ts` would drag in `util.ts`'s Node-only dependency graph, which the browser cannot resolve. This module is the SSOT for the mark. It has zero runtime imports of any kind, so shipping it alongside the browser's other modules is safe in any runtime that can execute ES2024+ JavaScript. |
| [mdns/address](mdns/address.md) | The address arithmetic a resolved mDNS service's consumer needs, kept apart from [MdnsBrowser](mdns/browser.md#mdnsbrowser) itself: which advertised address to dial, and whether a held address is still among what a fresh advertisement carries. [MdnsService.addresses](mdns/browser.md#addresses) promises only arrival order and no duplicates - no family preference, and no stability across a record's lapse and return - so every consumer that wants a dialable address answers the same two questions this module answers, rather than each writing its own family and stability rules. |
| [mdns/browser](mdns/browser.md) | The multicast DNS querier a plugin browses one service type with: a socket per address family, one timeline, and one synchronous sink. |
| [mdns/browser-double](mdns/browser-double.md) | A socket-free [MdnsBrowser](mdns/browser.md#mdnsbrowser) test double. |
| [mdns/discovery](mdns/discovery.md) | Service discovery as a plugin wants it: a pure `classify` from a resolved service to the plugin's own device, an ordered stream of what changed, a live snapshot of what is out there, and a promise that says when a first look is over. |
| [mdns/message](mdns/message.md) | The DNS message vocabulary, parser, and encoder the mDNS browser composes over. |
| [mdns/message-builders](mdns/message-builders.md) | Shared DNS record and response builders. |
| [mqtt-client-double](mqtt-client-double.md) | A recording [MqttClient](mqttClient.md#mqttclient) test double. |
| [mqtt-publish](mqtt-publish.md) | The MQTT publish-outcome vocabulary, the graceful end and the MQTT-off rule the client and its shipped test double share: the error a publish is refused with while the client holds no broker session, the pure router that classifies a guarded publish's failure into the one line that reports it, the per-topic memory a change-gated publish is answered against, the sequence that states a plugin's final words before the client tears down, with its default grace and the warning a teardown logs when words go unsaid, the end's state with the admission a publish faces once the end has begun, the check that tells a callback the end or the abort cut short apart from one that failed, with the line each owner logs for a connect handler cut short, and the rule that answers whether MQTT is off before a client is built. |
| [mqtt-topics](mqtt-topics.md) | The MQTT topic vocabulary every other MQTT module and every consumer reads: the device-scoped composer both `unsubscribe` verbs spell the `(id, topic)` tuple through, the get and set children the client subscribes on, and the catalog a plugin declares its whole topic surface in. |
| [mqtt-topics-docs](mqtt-topics-docs.md) | A shared documentation renderer for the [MqttTopicCatalog](mqtt-topics.md#mqtttopiccatalog) a plugin declares its topic surface in. |
| [mqttClient](mqttClient.md) | AsyncDisposable MQTT client whose connection lifetime is a composed [AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal). |
| [owned-connector](owned-connector.md) | The connector a library hands undici, so the sockets a dispatcher dials are held by the library rather than only by the pool. |
| [polyfills](polyfills.md) | The explicit-resource-management floor bridge: a side-effect module that installs `AsyncDisposableStack`, `DisposableStack`, and `SuppressedError` as globals on any runtime that does not already ship them. |
| [rate-budget](rate-budget.md) | A sliding-window rate budget: at most `capacity` grants inside any trailing `window` milliseconds. |
| [service](service.md) | Homebridge service helper utilities. |
| [suppressed-error](suppressed-error.md) | A drop-in implementation of the TC39 Explicit Resource Management `SuppressedError`. |
| [testing](testing.md) | Every piece of shipped test-support surface the library offers, reachable at one entry point. |
| [testing/homebridge-double](testing/homebridge-double.md) | A Homebridge test double built on the real thing. |
| [testing/runtime-floor](testing/runtime-floor.md) | The shared machinery behind an engines-keyed conformance guard. |
| [testing/type-assertions](testing/type-assertions.md) | The type-level assertion helpers a suite states an exact-type claim with. |
| [timer-registry](timer-registry.md) | A lifetime-bounded registry of callback timers. |
| [token-lifecycle](token-lifecycle.md) | A holder for a plugin's OAuth access and refresh tokens that leaves every request and what a failure means to the plugin. |
| [transport-error](transport-error.md) | One kind-tagged reading of whatever a transport threw. |
| [util](util.md) | TypeScript Utilities. |
| [wakeable-wait](wakeable-wait.md) | A wait a second party can end early under a stated reason, while the lifetime signal stays terminal. |
| [webui-loader](webui-loader.md) | The webUI boot-region stamp. A plugin's `index.html` carries a marker-fenced region that homebridge-plugin-utils generates and every build re-stamps. The region reports its own boot failures on the page, injects an importmap mapping the bare package specifier to the hashed-versioned subdir the `prepare-ui` CLI mirrors into place, and, for a plugin that compiles settings-page modules, `./lib/webui/` to the content-hashed folder the `copy-webui` CLI places them in, and dynamically imports the plugin's entry module. It is identical across the family, so this module renders it from one template: the plugin declares its entry in a config comment, `prepare-ui` finds the page's own modules and cache-busts each one, and it stamps the rendered region into the marker-fenced block on every build. |
| [webui/address](webui/address.md) | The listed-address rule a settings page applies before it saves a controller address, so a controller is never listed again under another spelling. |
| [webui/commit](webui/commit.md) | The vocabulary of the feature-options page's coordinated configuration write: the call itself, the controller rename a call may declare, and what became of it. |
| [webui/saveflow](webui/saveflow.md) | The webUI's save flow: the one path from a press of a settings card's Save to the outcome the user is told, so the rules that make a Save trustworthy live in one place rather than in a copy composed by hand at every card. |
| [webui/status](webui/status.md) | The live device-status protocol shared by both sides of the Config UI X bridge. |
