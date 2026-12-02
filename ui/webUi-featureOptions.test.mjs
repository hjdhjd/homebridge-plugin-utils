/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * ui/webUi-featureOptions.test.mjs: Integration-level tests for the webUiFeatureOptions orchestrator. These exercise high-value end-to-end flows (show / hide /
 * cleanup, global-options render, device navigation, config round-trip, category-state persistence) against a Happy-DOM window with the full skeleton template and
 * a fake homebridge bridge. Per-component guarantees live in the per-component unit test files (state.test.mjs, selectors.test.mjs, rendering.test.mjs, and its
 * siblings); this file locks in the orchestration wiring.
 */
"use strict";

import { CONTROLLERS_EMPTY_NOTICE, controllerNoticeCopy } from "./webUi-featureOptions/state.mjs";
import { clickCategoryHeader, createFakeHomebridge, createSkeletonFeatureOptionsDom, createTestDom, installHomebridge, openTestSession, readActiveSerial,
  seedBootstrapProbeShim, waitFor } from "./ui.helpers.mjs";
import { describe, mock, test } from "node:test";
import { DeadlineExpiredError } from "./webUi-liveness.mjs";
import { FeatureOptionsStore } from "./webUi-featureOptions/store.mjs";
import assert from "node:assert/strict";
import { setImmediate as flushImmediate } from "node:timers/promises";
import { webUiFeatureOptions } from "./webUi-featureOptions.mjs";

// The homebridge config-ui returns cached accessories with a flat `constructorName` string on each service and characteristic. Tests construct this shape directly
// rather than instantiating real HAP types - the orchestrator reads the string, which is exactly what the real config-ui surface provides.
function makeCachedAccessory({ displayName, firmwareRevision, manufacturer, model, serialNumber }) {

  return {

    displayName,
    services: [{

      characteristics: [

        { constructorName: "FirmwareRevision", value: firmwareRevision },
        { constructorName: "Manufacturer", value: manufacturer },
        { constructorName: "Model", value: model },
        { constructorName: "SerialNumber", value: serialNumber }
      ],

      constructorName: "AccessoryInformation"
    }]
  };
}

// Canonical categories / options used by every orchestrator test. The /getOptions backend response shape matches what the orchestrator requests at show() time.
const FEATURES = {

  categories: [

    { description: "Motion Options", name: "Motion" },
    { description: "Audio Options", name: "Audio" }
  ],

  options: {

    Audio: [

      { default: false, defaultValue: 50, description: "Audio volume level.", name: "Volume" }
    ],

    Motion: [

      { default: true, description: "Enable motion detection.", name: "Detect" }
    ]
  }
};

// Default plugin config shape the orchestrator reads: first entry is the plugin block with name, platform, and options array. Used as the starting point for every
// test; individual tests override as needed.
function makePluginConfig({ options = [], platform = "TestPlugin" } = {}) {

  return [{ name: "TestPlugin", options, platform }];
}

// Drain pending async work without an arbitrary wall-clock wait. `setImmediate` from `node:timers/promises` queues a macrotask that runs after I/O callbacks and
// the microtask queue, so each await processes everything queued up to that point. We iterate a small fixed number of cycles to cover async chains where one
// settled task schedules more work (a store dispatch fires view subscribers that schedule follow-up renders, and show()'s devices fetch resolves into a further
// scope:changed dispatch). Quiescence is not directly observable from userland, so the iteration is bounded: a runaway scheduling loop fails fast in tests rather
// than hanging on a real-time timeout, while the fixed bound is comfortably larger than the deepest async chain the orchestrator produces in practice.
async function flush() {

  // Sequential awaits are intentional: each setImmediate cycle must complete before the next is scheduled, since they are draining a chained queue rather than
  // running independent work that could parallelize.
  for(let i = 0; i < 4; i++) {

    // eslint-disable-next-line no-await-in-loop
    await flushImmediate();
  }
}

// Wait long enough for the staging effect's 300ms debounce window to expire AND any subsequent staging call / rollback dispatch to settle. Used after any user
// action that should produce (or NOT produce) a staging call - a fixed wall-clock wait is the right primitive here because the test's interest is in the
// post-debounce settled state, not in observing the stage's individual lifecycle events. 400ms covers the debounce plus headroom for a synchronous staging
// resolve + reducer dispatch.
async function settleStaging() {

  await new Promise((resolve) => setTimeout(resolve, 400));
  await flush();
}

// Whether a promise is still unsettled once the work already queued has drained. A promise that has settled by then wins the race against the marker, because it
// is listed first, so a row can tell a call that is still waiting from one that has answered without awaiting it.
async function stillPending(promise) {

  const marker = Symbol("pending");

  await flush();

  return (await Promise.race([ promise, marker ])) === marker;
}

// The serials in the current list of the store that the latest controller-list arrival was dispatched into, read through a spy on the store's dispatch, or null
// when no arrival was dispatched. A page whose model never loaded paints no controller row in its sidebar, so this is where a row reads the list a refresh
// landed there.
function arrivedSerials(dispatches) {

  const arrival = dispatches.mock.calls.findLast((call) => call.arguments[0]?.type === "controllers:loaded");

  return arrival?.this.state.controllers.map((controller) => controller.serialNumber) ?? null;
}

describe("webUiFeatureOptions.constructor", () => {

  test("caches the skeleton DOM mount points for later show() invocations", () => {

    using dom = createTestDom();
    const skeleton = createSkeletonFeatureOptionsDom();

    // Install a minimal homebridge fake for the constructor to reference (it does not call anything on it, but downstream code might).
    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    const orchestrator = new webUiFeatureOptions();

    // The orchestrator exposes editedConfig (assignable) and keeps the cached elements internal. We verify indirectly: instantiation succeeds, editedConfig starts
    // empty, and the skeleton's mount points are the ones the orchestrator will later read from.
    assert.deepEqual(orchestrator.editedConfig, [], "fresh orchestrator starts with an empty editedConfig array");
    assert.ok(skeleton.configTable, "skeleton configTable was created by the fixture");
  });

  test("merges caller-supplied sidebar / ui options with the defaults", () => {

    // The constructor destructures the options and merges `sidebar` and `ui` over the defaults. We verify the merge behavior by passing a partial config and
    // asserting downstream consumers (the nav section header, the validator set) see the merged values.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    const isController = (device) => device.serialNumber?.startsWith("CTRL-") ?? false;

    const orchestrator = new webUiFeatureOptions({

      sidebar: { controllerLabel: "Network Controllers" },
      ui: { isController }
    });

    // Verify the orchestrator was constructed successfully. The merged values are stored privately; downstream tests (show + nav) verify the merge produced the
    // expected behavior.
    assert.ok(orchestrator, "constructor must produce an instance even when only sidebar / ui options are supplied");
    assert.deepEqual(orchestrator.editedConfig, []);
  });
});

describe("webUiFeatureOptions - sidebar hook threading", () => {

  /* The nav view's own tests prove what each plugin hook renders. These rows prove the orchestrator hands the hook over at all: the threading runs from the
   * constructor's merged config through the mount call into the view, and a line missing anywhere along it leaves the hook inert while every view-level test still
   * passes. Each row supplies one hook through the public constructor, drives a real show(), and reads the single observable that hook produces.
   */
  const ONE_DEVICE = [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }];

  // Stand the page up with one controller and the supplied sidebar config, then show it. show() auto-selects a lone controller and awaits that controller's device
  // fetch before it returns, so the sidebar every row reads is fully built once this settles and no row has to poll for its subject.
  const showWithSidebar = async ({ devices = ONE_DEVICE, sidebar }) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices, error: "" }),
      sidebar
    });

    await orchestrator.show(await openTestSession());
    await flush();

    return { homebridgeGuard, orchestrator, skeleton };
  };

  test("the groupOrder comparator reaches the view and orders the grouped sections", async () => {

    using dom = createTestDom();

    // The group names make the comparator and the plain sort disagree: "attic" is lowercase, which code-unit order places after both capitalized names, and "Scenes"
    // is held last against an alphabetical reading that would seat it in the middle. A sidebar that never receives the comparator renders
    // [ "Kitchen", "Scenes", "attic" ], so the ordering read below is what tells the two apart.
    const groupOrder = (a, b) => {

      if(a === "Scenes") {

        return (b === "Scenes") ? 0 : 1;
      }

      if(b === "Scenes") {

        return -1;
      }

      return a.toLowerCase().localeCompare(b.toLowerCase());
    };

    // Every device carries a sidebarGroup, so the ungrouped section is empty and the device-label header it would have carried is suppressed. That leaves the devices
    // container's h6 set as exactly the group headers, in section order, with no heading of another kind to filter out.
    const devices = [

      { firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device K", serialNumber: "dev-k", sidebarGroup: "Kitchen" },
      { firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device S", serialNumber: "dev-s", sidebarGroup: "Scenes" },
      { firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-at", sidebarGroup: "attic" }
    ];

    const { homebridgeGuard, orchestrator, skeleton } = await showWithSidebar({ devices, sidebar: { groupOrder } });

    using homebridgeInstall = homebridgeGuard;

    const headers = [...skeleton.devicesContainer.querySelectorAll("h6")].map((header) => header.textContent);

    assert.deepEqual(headers, [ "attic", "Kitchen", "Scenes" ], "the constructor's groupOrder is what ordered the rendered sections");

    orchestrator.cleanup();
  });

  test("the deviceContent hook reaches the view and composes a device link's content", async () => {

    using dom = createTestDom();

    // The hook adorns one device and declines the other, which puts both halves of the contract in one build: the adorned link proves the hook ran, and the declined
    // link's plain name proves a null return still falls through to the framework's own rendering.
    const deviceContent = (device) => {

      if(device.serialNumber !== "dev-a") {

        return null;
      }

      const content = document.createElement("span");

      content.className = "adorned";
      content.textContent = "custom " + device.name;

      return content;
    };

    const devices = [

      { firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" },
      { firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device B", serialNumber: "dev-b" }
    ];

    const { homebridgeGuard, orchestrator, skeleton } = await showWithSidebar({ devices, sidebar: { deviceContent } });

    using homebridgeInstall = homebridgeGuard;

    const links = [...skeleton.devicesContainer.querySelectorAll(".nav-link[data-navigation='device']")];

    assert.equal(links[0].querySelector(".adorned")?.textContent, "custom Device A", "the constructor's deviceContent is what composed the adorned link");
    assert.equal(links[1].textContent, "Device B", "and the device it declined carries the framework's plain name");

    orchestrator.cleanup();
  });

  test("the globalGlyph hook reaches the view and replaces the Global Options glyph", async () => {

    using dom = createTestDom();

    // A fresh node per call is the hook's contract, so a plugin writes it as a factory rather than handing over one stored node.
    const globalGlyph = () => {

      const glyph = document.createElement("i");

      glyph.className = "plugin-glyph";

      return glyph;
    };

    const { homebridgeGuard, orchestrator, skeleton } = await showWithSidebar({ sidebar: { globalGlyph } });

    using homebridgeInstall = homebridgeGuard;

    const globalRow = skeleton.controllersContainer.querySelector(".nav-link[data-navigation='global']");

    assert.ok(globalRow.querySelector("i.plugin-glyph"), "the constructor's globalGlyph is what the row leads with");
    assert.ok(globalRow.querySelector("svg") === null,
      "and the framework's own globe gave way entirely, which is the half a row reading only for the plugin's node would miss");

    orchestrator.cleanup();
  });

  test("the refresh action reaches the view and docks on the controllers heading", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, orchestrator, skeleton } = await showWithSidebar({ sidebar: { refresh: { label: "Refresh controllers", onRefresh: () => {} } } });

    using homebridgeInstall = homebridgeGuard;

    const action = skeleton.controllersContainer.querySelector("h6.nav-header button.fo-action");

    // The label is the part of the refresh object only the plugin can have supplied, so reading it off the rendered button is what proves the object itself crossed
    // rather than a default the framework could have produced on its own.
    assert.ok(action, "the constructor's refresh action is docked on the controllers heading");
    assert.equal(action.getAttribute("aria-label"), "Refresh controllers", "carrying the plugin's own label as its accessible name");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.editedConfig", () => {

  test("a session held whose store has not loaded its model reports the session's SAVED options, not the store's placeholder", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    // A config carrying real saved options plus a controllers hook that rejects: show() creates the store and then bails into the connection-error view without ever
    // dispatching model:loaded. That is the entire pre-load phase in one construction - a session is held, a store exists, and it holds nothing but placeholder state.
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: [ "Enable.Audio.Volume.50", "Disable.Motion.Detect" ] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => Promise.reject(new Error("the controller hook blew up")),
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    const edited = orchestrator.editedConfig;

    // The saved options are what the persisted config holds while there are no edits to overlay. An empty array here would tell a consumer - ratgdo's warm recompute
    // resolving encryption keys, for one - that a configured plugin is unconfigured, which is why the fixture's options are non-empty and the content is asserted.
    assert.deepEqual(edited[0].options, [ "Enable.Audio.Volume.50", "Disable.Motion.Detect" ],
      "an unloaded store must not shadow the session's saved options");
    assert.equal(edited[0].platform, "TestPlugin", "the rest of the primary entry is the session's own platform entry");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.show - global options render", () => {

  test("show() sets up the page, reads the config, and renders every category's options at global scope", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Post-show: the feature options page is visible, the support page is hidden.
    assert.equal(skeleton.pageFeatureOptions.style.display, "block", "feature options page must be visible after show()");
    assert.equal(skeleton.pageSupport.style.display, "none", "support page must be hidden");

    // The config table carries a `<details>` per category. Under the global view (no controllers configured), every category renders. Per the lazy-rendering
    // contract, only the headers + empty rows containers are present after show() - rows materialize on category expand or on bulk activation (search / filter
    // / toggle-all).
    const categoryDetails = skeleton.configTable.querySelectorAll("details[data-category]");

    assert.equal(categoryDetails.length, FEATURES.categories.length, "one details element per category when rendering global options");

    // Before any expand, the rows containers are empty - the row materialization is deferred.
    for(const details of categoryDetails) {

      assert.equal(details.querySelector(".fo-category-rows").children.length, 0, "lazy contract: rows are not materialized until a category is expanded");
    }

    // Every category disclosure must be visible. The search component's projection-driven visibility derives "is this category visible right now?" from the
    // model walk, not from the count of materialized rows. Asserting `display !== "none"` here proves that visibility is a projection of the model, robust to any
    // future change in the row-materialization timing: an empty rows container under lazy rendering must never cause a category to be hidden.
    for(const details of categoryDetails) {

      assert.notEqual(details.style.display, "none",
        "category must be visible under lazy rendering - visibility is a projection of the model, not a count of materialized rows");
    }

    // Expand each category to drive the lazy-materialization path. The native `<summary>` click triggers Happy-DOM's built-in details-toggle behavior, which
    // fires the `toggle` event the options view's capture-phase handler listens for; that handler materializes the expanded category's rows synchronously, so the
    // rows appear before the assertions below.
    for(const details of categoryDetails) {

      clickCategoryHeader(details);
    }

    assert.ok(skeleton.configTable.querySelector("[id='row-Motion.Detect']"), "Motion.Detect row must be rendered after expanding the Motion category");
    assert.ok(skeleton.configTable.querySelector("[id='row-Audio.Volume']"), "Audio.Volume row must be rendered after expanding the Audio category");

    orchestrator.cleanup();
  });

  test("show() reveals every region container as part of the coordinated end-of-load reveal", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // After a successful show(), revealRegions() is the sole gate that reveals every region container it lists - content is built and scoped first, then revealed
    // in one coordinated pass. This proves the orchestrator-owns-reveal contract end-to-end: dropping any region from revealRegions (or leaving one hidden) fails
    // here, and it complements the per-view "does not self-reveal" tests that guard the other direction (a view revealing prematurely).
    for(const id of [ "deviceStatsContainer", "headerInfo", "optionsContainer", "search", "sidebar" ]) {

      assert.equal(document.getElementById(id).style.display, "", id + " must be revealed after a successful show()");
    }

    orchestrator.cleanup();
  });

  test("show() requests the /getOptions endpoint from homebridge to discover the option catalog", async () => {

    // The orchestrator pulls the categories/options from homebridge.request("/getOptions"). We seed the response and verify the rendered DOM reflects it - the
    // request was consulted, not some other source.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const customFeatures = {

      categories: [{ description: "Solo", name: "Solo" }],
      options: { Solo: [{ default: true, description: "Solo option.", name: "Knob" }] }
    };

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", customFeatures ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // The rendered UI reflects the custom features, not the default FEATURES fixture - proof the /getOptions response was honored.
    const tables = skeleton.configTable.querySelectorAll("details[data-category]");

    assert.equal(tables.length, 1, "exactly one category from the custom /getOptions response");
    assert.equal(tables[0].getAttribute("data-category"), "Solo");

    // Expand the category so the lazy row materialization runs and the option row appears in the DOM.
    clickCategoryHeader(tables[0]);

    assert.ok(skeleton.configTable.querySelector("[id='row-Solo.Knob']"));

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.show - config re-sync on entry (Settings -> FO reconciliation)", () => {

  // show() runs the boot every entry runs, so it re-reads the host config through the session before rendering. These tests prove the "every show is fresh"
  // guarantee: an edit made in the Settings tab while the page was hidden is reflected on the next show() rather than rendering against a frozen open()-time snapshot.

  test("re-reads the host config on every show() so getControllers and the options render reflect an external edit made while hidden", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    // Start with a controller-mode plugin holding one option. getControllers captures the config it is handed on each show() so we can prove it saw the re-read
    // platform rather than the open()-time snapshot.
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const seenPlatforms = [];
    const orchestrator = new webUiFeatureOptions({

      getControllers: ({ config }) => {

        seenPlatforms.push(config);

        return { controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" };
      }
    });

    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    assert.deepEqual(seenPlatforms.at(-1).options, ["Enable.Audio.Volume.50"], "the first show() must hand getControllers the open()-time config");

    // Simulate a Settings-tab edit landing in the host's in-memory config while the page is hidden: reassign to a NEW array (an in-place mutation would be vacuous,
    // since session.platform aliases the previously-read reference). Then re-enter via show() against the SAME session - exactly the menu's re-entry path.
    fake.config = makePluginConfig({ options: ["Disable.Motion.Detect"] });

    await orchestrator.show(session);
    await flush();

    // The re-read landed before getControllers ran: the platform it saw on the second show() carries the externally edited options.
    assert.deepEqual(seenPlatforms.at(-1).options, ["Disable.Motion.Detect"], "the second show() must re-sync and hand getControllers the externally edited config");

    // And the ordering is observable on the host call log: each show() reads the config (getPluginConfig) before any render-side work. Two shows means at least two
    // reads (one at open(), one per show()), and the most recent read precedes the second render's getControllers capture.
    assert.ok(fake.observed.calls.filter((c) => c === "getPluginConfig").length >= 2, "each show() must re-read the host config via getPluginConfig");

    orchestrator.cleanup();
  });

  test("a getPluginConfig failure during the show() re-sync renders the connection-error view rather than a toast over a blank frame", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    const toastsBefore = fake.observed.toasts.length;

    // The next config read fails (the host dropped the connection between visits). Make the re-sync reject on the upcoming show().
    fake.getPluginConfig = async () => { throw new Error("host read failed"); };

    await orchestrator.show(session);
    await flush();

    // The failure routes into the connection-error view: the store and views are mounted before the sync await, so a rejected sync renders the config-read copy,
    // the raw error, and the retry affordance inline rather than surfacing a bare toast over a stranded blank frame.
    const codeElement = skeleton.headerInfo.querySelector("code");

    assert.equal(codeElement?.textContent, "host read failed", "the connection-error view must render the config-read failure message");
    assert.match(skeleton.headerInfo.textContent, /Unable to read the plugin configuration/, "the config-read headline must render");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "the connection-error retry button must render");
    assert.equal(fake.observed.toasts.length, toastsBefore, "the sync failure surfaces inline in the connection-error view, not as a toast");

    orchestrator.cleanup();
  });

  test("the connection-error retry re-enters the page and recovers once the config read succeeds", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // A short retry-enable delay so the test does not wait the 5s production default before the retry button arms.
    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    // Fail the next config read so the re-show routes into the connection-error view.
    fake.getPluginConfig = async () => { throw new Error("host read failed"); };

    await orchestrator.show(session);
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "the connection-error view must render after the failed sync");

    // Restore the config read, wait for the retry button to arm, then click it. The retry re-enters the page through the boot, which re-syncs successfully and
    // renders the normal UI.
    fake.getPluginConfig = async () => fake.config;

    const retryButton = await waitFor(() => {

      const btn = skeleton.headerInfo.querySelector("button.btn-warning");

      return (btn && !btn.disabled) ? btn : null;
    }, { message: "the retry button to arm", timeout: 500 });

    retryButton.click();

    await waitFor(() => skeleton.configTable.querySelector("details[data-category]"),
      { message: "the recovered show() to render the config table" });

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "the connection-error view must clear once the retry recovers");

    orchestrator.cleanup();
  });

  test("a sync failure records zero config writes - the staging effect never fires on the failure path", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    const writesBefore = fake.observed.updatedConfigs.length;

    // Fail the re-sync, then let the whole failure path settle well past the staging debounce window. The staging effect is registered only after the sync succeeds, so
    // on the failure path it is never even registered - the write path (updatePluginConfig, recorded in observed.updatedConfigs) must stay untouched.
    fake.getPluginConfig = async () => { throw new Error("host read failed"); };

    await orchestrator.show(session);
    await settleStaging();

    assert.equal(fake.observed.updatedConfigs.length, writesBefore, "the sync-failure path must record zero config writes");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.show - a controller click racing the initial device fetch", () => {

  // The staleness contract end-to-end: the reducer's fetch sequence is the fetch identity, so a controller click made while show()'s own initial fetch is still in
  // flight owns the store, and show()'s superseded outcome writes no scope over the click's while the boot still reveals the page into the click's state. The
  // initial controller's fetch is gated so it stays parked while the click's (ungated) fetch resolves and applies; releasing the initial fetch afterward exercises
  // the reducer dropping the stale outcome and show() gating its selection completion on `devicesAppliedSeq`.
  test("a controller click during the initial fetch wins - show()'s superseded outcome keeps the click's scope and reveals the page into it", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let releaseInitial;
    const initialGate = new Promise((resolve) => { releaseInitial = resolve; });
    const deviceA = { firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Device A", serialNumber: "DEV-A" };
    const deviceB = { firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Device B", serialNumber: "DEV-B" };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: async (controller) => {

        // CTRL-A is the initial controller: park its fetch on the gate so it is still in flight when the CTRL-B click lands. CTRL-B resolves immediately.
        if(controller?.serialNumber === "CTRL-A") {

          await initialGate;

          return { devices: [deviceA], error: "" };
        }

        return { devices: [deviceB], error: "" };
      }
    });

    // Start show() without awaiting it to completion: it mounts the nav (model:loaded + mountViews) and then parks awaiting the gated CTRL-A fetch. The nav renders the
    // controller links even while the regions stay hidden, so CTRL-B is clickable.
    const showPromise = orchestrator.show(await openTestSession());
    const ctrlBLink = await waitFor(() => skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']"),
      { message: "the nav must mount the CTRL-B link while the initial fetch is gated" });

    ctrlBLink.click();
    await flush();

    // The click's outcome applied: the sidebar shows CTRL-B's device, and the selection rests on CTRL-B's own view. Neither controller's list names a controller row,
    // so neither click has a row to select, and the outlined and active controller is what says whose outcome owns the store.
    assert.ok(skeleton.devicesContainer.querySelector("[data-device-serial='DEV-B']"), "the click's device (DEV-B) must render in the sidebar");
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").classList.contains("active"), true,
      "the click's controller scope must be the active selection");
    assert.ok(skeleton.devicesContainer.querySelector(".nav-link.active") === null, "and no device link is active, since the click's list named no controller row");

    // Release the initial CTRL-A fetch. Its outcome carries the superseded sequence, so the reducer drops it and show() skips the selection completion its
    // `devicesAppliedSeq` verdict gates.
    releaseInitial();
    await showPromise;
    await flush();

    // show()'s stale outcome never landed: DEV-A did not render, and DEV-B still owns the sidebar and the selection.
    assert.ok(skeleton.devicesContainer.querySelector("[data-device-serial='DEV-A']") === null, "show()'s superseded outcome must not render its device (DEV-A)");
    assert.ok(skeleton.devicesContainer.querySelector("[data-device-serial='DEV-B']"), "the click's device must remain after the stale outcome dropped");
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").classList.contains("active"), true,
      "show()'s initial scope dispatch must not overwrite the click's selection");
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']").classList.contains("active"), false,
      "and the superseded controller is not the selection");
    assert.equal(skeleton.sidebar.style.display, "", "the boot still reveals the page, into the state the click's outcome left");

    // The reveal is recorded as well as shown: the takeover view restores a released card's regions only once the store records the reveal.
    const handle = orchestrator.takeover(document.createElement("section"));

    assert.equal(skeleton.optionsContainer.style.display, "none", "precondition: the card holds the content area");

    handle.release();

    assert.equal(skeleton.optionsContainer.style.display, "", "and its release restores the regions, because the boot recorded its reveal");

    orchestrator.cleanup();
  });

  test("a click whose list names its controller row keeps that selection when show()'s superseded continuation lands", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Each list leads with its controller's own row, which isController names, so a fetch that applies carries its selection onto that row. That is what gives a
    // stale continuation something to write: the row the store holds is CTRL-B's, and completing CTRL-A's selection over it would name CTRL-A as its controller.
    const initialGate = Promise.withResolvers();
    const listOf = (serialNumber) => [

      { firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: serialNumber, serialNumber },
      { firmwareRevision: "1.0", manufacturer: "Acme", model: "Cam", name: "Camera", serialNumber: serialNumber + "-CAM" }
    ];
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: async (controller) => {

        if(controller.serialNumber === "CTRL-A") {

          await initialGate.promise;
        }

        return { devices: listOf(controller.serialNumber), error: "" };
      },
      ui: { isController: (device) => !device.serialNumber.endsWith("-CAM") }
    });

    const showPromise = orchestrator.show(await openTestSession());
    const controllerLink = (serial) => skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='" + serial + "']");

    (await waitFor(() => controllerLink("CTRL-B"), { message: "the nav must mount the CTRL-B link while the initial fetch is gated" })).click();
    await flush();

    assert.equal(readActiveSerial(skeleton.devicesContainer), "CTRL-B", "precondition: the click carried its selection onto CTRL-B's own row");

    initialGate.resolve();
    await showPromise;
    await flush();

    assert.equal(controllerLink("CTRL-B").classList.contains("active"), true, "the click's controller keeps the selection");
    assert.equal(controllerLink("CTRL-A").classList.contains("active"), false, "and show()'s superseded continuation writes no selection of its own over it");
    assert.equal(readActiveSerial(skeleton.devicesContainer), "CTRL-B", "so the selection still rests on CTRL-B's own row");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.show - progressive disclosure (no overlay spinner)", () => {

  // The orchestrator does not raise a global spinner overlay during show(). The synchronous page-shell transition (revealing `pageFeatureOptions`, hiding
  // `pageSupport`) is the user feedback for "your click was registered"; the async work that follows populates each region against the visible shell so the user
  // perceives the UI filling in progressively rather than "spinner, then everything at once." The spinner-count assertion is the operational proof for this contract.
  test("show() does not raise the global homebridge spinner overlay - each region populates against the visible page-shell", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(fake.observed.state.spinnerCount, 0,
      "show() must not raise or leave the spinner up - the page-shell transition is the user feedback, regions populate against the visible shell");

    orchestrator.cleanup();
  });
});

// The boot affordance as the page carries it: the element the orchestrator prepends to #pageFeatureOptions for the length of a load, or null when no boot window is
// open. Found structurally rather than by an id, because the affordance is markup the orchestrator owns outright - the indeterminate striped bar is what tells it apart
// from anything else that could sit at the top of the page.
function bootAffordanceIn() {

  const affordance = document.getElementById("pageFeatureOptions").firstElementChild;

  return affordance?.querySelector(".progress-bar-striped.progress-bar-animated") ? affordance : null;
}

// Attach a plugin-declared region carrying a control the plugin owns - the shape HBUP's sidebar wrapper takes, and the reason plugin chrome sits outside the managed
// region ids. Returns both the region and the control so a test can assert the content survived by identity, not just by markup comparison.
function attachPluginRegion() {

  const region = document.createElement("div");
  const button = document.createElement("button");

  button.id = "pluginAddController";
  button.textContent = "Add Controller";
  region.setAttribute("data-fo-region", "");
  region.appendChild(button);
  document.getElementById("pageFeatureOptions").appendChild(region);

  return { button, region };
}

describe("webUiFeatureOptions - the boot window", () => {

  // Stand up the page skeleton, the fake bridge, and the Bootstrap probe shim: everything a boot needs before show() is called. Kept separate from starting the boot so
  // a test can put its own markup on the page first, which is exactly what a plugin's chrome is - it is there before the framework ever runs.
  const arrangePage = () => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    return { fake, homebridgeGuard, skeleton };
  };

  // Start a boot and park it on its controllers fetch, resolving once the affordance has taken the frame - so every mid-boot assertion is made while show() is genuinely
  // still waiting on plugin I/O. Releasing the returned gate sends the boot down the success path: one controller carrying one device, which reveals the full page.
  const startHeldBoot = async ({ ui = {} } = {}) => {

    const gate = Promise.withResolvers();
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => {

        await gate.promise;

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      },

      getDevices: async () => ({ devices: [{ name: "Front Door", serialNumber: "DEV-1" }], error: "" }),
      ui
    });

    const showPromise = orchestrator.show(await openTestSession());

    await waitFor(() => bootAffordanceIn(), { message: "the boot affordance to take the frame while the controllers fetch is held" });

    return { gate, orchestrator, showPromise };
  };

  test("the affordance holds the frame while the boot waits on plugin I/O, and the success reveal takes it back", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const { gate, orchestrator, showPromise } = await startHeldBoot();
    const affordance = bootAffordanceIn();

    assert.equal(affordance.textContent, "Loading...", "an unconfigured plugin shows the framework's own neutral copy");
    assert.ok(affordance.querySelector(".progress.mx-auto"), "the affordance borrows the connection-error view's progress wrapper, centered on the page");
    assert.ok(affordance.querySelector(".progress-bar-striped.progress-bar-animated"),
      "in its indeterminate form, because a boot has no known duration to animate toward");
    assert.equal(skeleton.sidebar.style.display, "none", "precondition: every managed region is hidden for the whole boot window, which is what the affordance covers");

    gate.resolve();

    await showPromise;
    await flush();

    assert.ok(bootAffordanceIn() === null, "the success reveal takes the frame back from the affordance");
    assert.equal(skeleton.sidebar.style.display, "", "and the revealed page is what stands in its place");

    orchestrator.cleanup();
  });

  test("a configured ui.connectingMessage renders verbatim", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const copy = "Connecting to your controller. A first connection can take up to twenty seconds.";
    const { gate, orchestrator, showPromise } = await startHeldBoot({ ui: { connectingMessage: copy } });

    assert.equal(bootAffordanceIn().textContent, copy, "the plugin's own copy is what the boot window says, since only the plugin knows what the wait is");

    gate.resolve();

    await showPromise;
    await flush();

    orchestrator.cleanup();
  });

  test("a controllers fetch that reports a failure lands on the connection-error view with the affordance gone", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [], error: "Connection refused: 192.0.2.1:443" }),
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "precondition: the reported failure rendered the connection-error view");
    assert.ok(bootAffordanceIn() === null, "the error view owns the frame it took, so no progress treatment keeps running underneath it");

    orchestrator.cleanup();
  });

  test("an empty controller list reveals the loaded page with the affordance gone and every region shown, a plugin's own among them", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    // Attached before show(), the way a plugin's own chrome is - the column carrying its Add Controller control, which an empty list is the very reason to reach.
    const { region } = attachPluginRegion();
    const orchestrator = new webUiFeatureOptions({ getControllers: async () => ({ controllers: [], error: "" }) });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector(".fo-controllers-notice"), "precondition: the empty list rendered its notice in the sidebar");
    assert.ok(bootAffordanceIn() === null, "the loaded page takes the frame back - a page that is waiting for nothing must not say it is loading");

    for(const id of [ "deviceStatsContainer", "headerInfo", "optionsContainer", "search", "sidebar" ]) {

      assert.ok(isRegionVisible(id), "the region " + id + " is revealed with the page");
    }

    assert.equal(region.style.display, "", "and so is the plugin's own region, where its control to add a controller lives");

    orchestrator.cleanup();
  });

  test("global-only mode: the affordance holds the frame while the catalog request is held, and the reduced reveal takes it back", async () => {

    using dom = createTestDom();

    const { fake, homebridgeGuard } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    // Park the catalog request itself. Global-only mode fetches no devices and takes no controllers hook, so the catalog is the one await that can hold its boot open.
    const catalog = Promise.withResolvers();

    fake.request = (path) => (path === "/getOptions") ? catalog.promise : Promise.resolve(null);

    const orchestrator = new webUiFeatureOptions({ globalOnly: true });
    const showPromise = orchestrator.show(await openTestSession());

    await waitFor(() => bootAffordanceIn(), { message: "the boot affordance to take the frame while the catalog request is held" });

    catalog.resolve(FEATURES);

    await showPromise;
    await flush();

    assert.ok(bootAffordanceIn() === null, "the reduced reveal takes the frame back from the affordance");
    assert.ok(isRegionVisible("optionsContainer"), "and the reduced region set is what stands in its place");

    orchestrator.cleanup();
  });

  test("teardown mid-boot retires the affordance through the cycle's signal", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const { gate, orchestrator, showPromise } = await startHeldBoot();

    assert.ok(bootAffordanceIn(), "precondition: the affordance holds the frame while the fetch is held");

    orchestrator.cleanup();

    assert.ok(bootAffordanceIn() === null, "the abort retires the affordance with everything else the cycle owns, with no terminal state ever reached");

    // Release the held fetch so the abandoned boot settles rather than leaving a pending promise behind.
    gate.resolve();

    await showPromise;
    await flush();

    assert.ok(bootAffordanceIn() === null, "and the settled boot puts nothing back on the page it no longer owns");
  });

  test("a plugin-declared region hides for the boot window, returns with the page, and is never cleared", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    // Attached before show(), the way a plugin's own chrome is: markup the framework never built and must never destroy.
    const { button, region } = attachPluginRegion();
    const content = region.innerHTML;
    const { gate, orchestrator, showPromise } = await startHeldBoot();

    assert.equal(region.style.display, "none",
      "the plugin region leaves the frame with the managed regions rather than floating alone over an emptied page");
    assert.equal(region.innerHTML, content, "and being hidden costs it nothing of its content");

    gate.resolve();

    await showPromise;
    await flush();

    assert.equal(region.style.display, "", "the reveal restores the plugin region alongside the framework's own");
    assert.equal(region.innerHTML, content, "with its content identical across the whole cycle - the clear cycle never reaches a plugin region");
    assert.ok(region.querySelector("#pluginAddController") === button, "and the plugin's own element survives by identity, so its listeners survive with it");

    orchestrator.cleanup();
  });

  test("global-only mode reveals a plugin-declared region with its reduced region set", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const { region } = attachPluginRegion();
    const orchestrator = new webUiFeatureOptions({ globalOnly: true });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.sidebar.style.display, "none", "precondition: the reduced set left the sidebar and header hidden");
    assert.equal(region.style.display, "", "a reduced reveal is still a page reveal, so the plugin's chrome returns with it in this mode too");

    orchestrator.cleanup();
  });

  test("a re-entry mid-boot leaves the successor's own affordance standing", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    /* One instance, two overlapping cycles, which is what a menu re-entry during a slow boot produces. The gate the hook reads is swapped between them so each cycle
     * parks on a gate of its own, while both share the instance's affordance field - the shape that puts a dead cycle's late failure in reach of the live cycle's state.
     * The superseded cycle's await rejects with the abort reason and lands in the failure path, which owns nothing on this page any more.
     */
    let gate = Promise.withResolvers();
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => {

        await gate.promise;

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      },

      getDevices: async () => ({ devices: [{ name: "Front Door", serialNumber: "DEV-1" }], error: "" })
    });

    const session = await openTestSession();
    const superseded = orchestrator.show(session);
    const firstAffordance = await waitFor(() => bootAffordanceIn(), { message: "the first cycle's affordance to take the frame" });
    const supersededGate = gate;

    gate = Promise.withResolvers();

    const live = orchestrator.show(session);

    // The identity comparison is what makes this a wait for the SUCCESSOR's affordance rather than
    // one satisfied by the element still on screen from the cycle it replaced.
    await waitFor(() => {

      const affordance = bootAffordanceIn();

      return affordance && (affordance !== firstAffordance);
    }, { message: "the re-entry's own affordance to take the frame" });

    supersededGate.resolve();

    await superseded;
    await flush();

    assert.ok(bootAffordanceIn(), "a dead cycle's late failure must not clear the live cycle's affordance");

    gate.resolve();

    await live;
    await flush();

    assert.ok(bootAffordanceIn() === null, "and the live cycle's own reveal is what finally takes the frame");

    orchestrator.cleanup();
  });

  // A controller-based page whose hooks count what they are asked for: the two rows below are about how MANY boots a gesture produces, so the counters are the
  // whole observation. Every hook answers synchronously, which keeps the entries' overlap to the teardown window the page opens for itself.
  const countingPage = ({ controllerRetryEnableDelayMs } = {}) => {

    const counts = { controllers: 0, loaded: 0 };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        counts.controllers += 1;

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      },

      getDevices: () => ({ devices: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Front Door", serialNumber: "DEV-1" } ], error: "" }),
      onLoaded: () => { counts.loaded += 1; },
      ui: { controllerRetryEnableDelayMs, isController: (device) => device?.serialNumber === "CTRL-A" }
    });

    return { counts, orchestrator };
  };

  /* Two entries into one instance, close enough together that the second arrives while the first is still inside the teardown its own entry started. That is one
   * user gesture landing twice - a double click on the menu - and it must produce one page. What makes the window real is that hide() is awaited: without an entry
   * generation both entries come out of the same teardown and both mint a cycle, leaving the first cycle's store, effects, and listeners standing unaborted behind
   * the second's. The counters are the observation, and the edit at the end is what proves the cycle that stood is the live
   * one rather than a torn-down winner: an aborted cycle's staging effect drops the edit and nothing reaches the host at all.
   */
  test("two show() entries inside one teardown window mint one cycle between them", async () => {

    using dom = createTestDom();

    const { fake, homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const { counts, orchestrator } = countingPage();
    const session = await openTestSession();

    await Promise.all([ orchestrator.show(session), orchestrator.show(session) ]);
    await flush();

    assert.equal(counts.controllers, 1, "one boot fetched the controllers - a second fetch would mean a second cycle was minted");
    assert.equal(counts.loaded, 1, "and one boot announced itself to the plugin");

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    await settleStaging();

    assert.equal(fake.observed.updatedConfigs.length, 1, "the standing cycle's staging effect is live, and its one write is the only one the host saw");

    orchestrator.cleanup();
  });

  /* The same window opened by two different affordances rather than by one clicked twice: the connection-error view's retry re-enters through the page's own
   * re-show while a menu entry is already inside its teardown. The retry is the later entry, so the page is the retry's and the menu entry mints nothing. The toast
   * assertion is what makes the losing entry's silence part of the contract - the re-show routes a rejection into a toast, and an entry that returns before minting
   * has nothing to reject with. The zero retry-enable delay arms the button at once, since a click on a button not yet armed reaches nothing and would leave the
   * row asserting against a gesture that never happened.
   */
  test("the connection-error retry racing a menu entry boots once and raises no toast", async () => {

    using dom = createTestDom();

    const { fake, homebridgeGuard, skeleton } = arrangePage();

    using homebridgeInstall = homebridgeGuard;

    const { counts, orchestrator } = countingPage({ controllerRetryEnableDelayMs: 0 });
    const session = await openTestSession();
    const read = fake.getPluginConfig;

    // A failed config read is what puts the page on the connection-error frame the retry belongs to.
    fake.getPluginConfig = async () => {

      throw new Error("host read failed");
    };

    await orchestrator.show(session);
    await flush();

    const retryButton = await waitFor(() => {

      const button = skeleton.headerInfo.querySelector("button.btn-warning");

      return (button && !button.disabled) ? button : null;
    }, { message: "the retry button to arm" });

    fake.getPluginConfig = read;

    const menuEntry = orchestrator.show(session);

    retryButton.click();

    await menuEntry;
    await waitFor(() => counts.loaded > 0, { message: "a boot to announce itself" });
    await flush();

    assert.equal(counts.controllers, 1, "one boot fetched the controllers, though two affordances asked for one");
    assert.equal(counts.loaded, 1, "and one boot announced itself");
    assert.equal(fake.observed.toasts.length, 0, "the entry that lost the window returned quietly: it had nothing to fail at and nothing to say");

    orchestrator.cleanup();
  });

});

describe("webUiFeatureOptions.hide", () => {

  test("hide() removes the feature-options page from view without destroying the orchestrator state", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Sanity: we are on the feature-options page.
    assert.equal(skeleton.pageFeatureOptions.style.display, "block");

    // hide() is async (it flushes any pending edit before tearing down), so we await it - a fire-and-forget call would let its post-await continuation run after the
    // test ends and the Happy-DOM document is torn down.
    await orchestrator.hide();

    // hide() leaves the orchestrator instance itself intact - only the rendered view is torn down.
    assert.ok(orchestrator, "the orchestrator instance must survive a hide() call");
    assert.deepEqual(orchestrator.editedConfig, makePluginConfig(), "hide() does not clear the cached editedConfig");

    orchestrator.cleanup();
  });

  test("hide() resolves within the teardown cap even when the host write never settles (no-hang guarantee)", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    // The host's updatePluginConfig never settles - the exact stall the bounded flush guards against (updatePluginConfig takes no AbortSignal, so a hung write cannot
    // be cancelled). hide() must still resolve via the FLUSH_TEARDOWN_TIMEOUT_MS race rather than hanging on the stalled write forever.
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    fake.updatePluginConfig = () => new Promise(() => {});

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Stage a pending edit so hide()'s flush has something to drain (and thus something to block on if the cap did not exist). Expand Motion, toggle Detect off.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const checkbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    // hide() now flushes; the flush drain commits via the never-settling updatePluginConfig. Time the awaited hide(): it must resolve near the teardown cap (2000ms),
    // NOT hang indefinitely. We allow generous headroom over the 2000ms cap for the debounce + scheduling, while staying well under the 15s test timeout that a true
    // hang would hit.
    const startedAt = performance.now();

    await orchestrator.hide();

    const elapsed = performance.now() - startedAt;

    assert.ok(elapsed < 5000, "hide() must resolve via the teardown cap rather than hanging on the stalled host write");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.cleanup", () => {

  test("cleanup() is safe before show() is called (no prior render to tear down)", () => {

    // Defensive: orchestrator teardown may run before any render has happened, for example when the first-run flow aborts. cleanup must not throw.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    const orchestrator = new webUiFeatureOptions();

    assert.doesNotThrow(() => orchestrator.cleanup());
  });

  test("cleanup() is a no-op on repeat - repeated calls are safe", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    assert.doesNotThrow(() => orchestrator.cleanup());
    assert.doesNotThrow(() => orchestrator.cleanup(), "second cleanup must not throw on already-torn-down state");
  });
});

describe("webUiFeatureOptions disposal (Symbol.dispose / Symbol.asyncDispose)", () => {

  test("[Symbol.asyncDispose] flushes a debounced-but-unwritten edit before tearing down", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Stage a pending edit: expand Motion, toggle Detect off. The edit enters the staging effect's 300ms debounce and is NOT yet committed. We deliberately do NOT
    // settle the debounce, so the only path by which the edit can reach the host is the async disposer's flush.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const checkbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    // The async disposer (the `await using` scope-exit path) must drain the pending edit to the host before aborting the page signal.
    await orchestrator[Symbol.asyncDispose]();

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(lastUpdate, "[Symbol.asyncDispose] must flush the pending edit to homebridge.updatePluginConfig");
    assert.ok(lastUpdate[0]?.options?.includes("Disable.Motion.Detect"),
      "the flushed config must carry the Disable.Motion.Detect entry the pending edit produced");
  });

  test("[Symbol.dispose] forfeits the flush - a debounced-but-unwritten edit is dropped (forced-teardown trade)", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Same pending edit as above, still inside the debounce window.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const checkbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    const committedBefore = fake.observed.updatedConfigs.length;

    // Synchronous disposal aborts the page signal WITHOUT flushing. The staging debounce is bound to that signal, so the abort cancels it and the drain bails before
    // committing. This is the documented forced-teardown trade the async disposer above exists to avoid.
    orchestrator[Symbol.dispose]();

    // Give any (incorrectly) surviving debounce a full window to fire; the edit must NOT reach the host.
    await settleStaging();

    assert.equal(fake.observed.updatedConfigs.length, committedBefore,
      "[Symbol.dispose] must not flush - the debounced edit is dropped when the page signal aborts");
  });
});

describe("webUiFeatureOptions.getHomebridgeDevices", () => {

  test("reads the cached accessories from homebridge and normalizes each into the device shape", async () => {

    // The default device source is `homebridge.getCachedAccessories()`. This test seeds the fake with a representative accessory shape and verifies the orchestrator's
    // default reader normalizes it into the { firmwareRevision, manufacturer, model, name, serialNumber } shape the sidebar consumes.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const cachedAccessory = makeCachedAccessory({

      displayName: "Kitchen Cam",
      firmwareRevision: "1.2.3",
      manufacturer: "Acme Corp",
      model: "K100",
      serialNumber: "SN-001"
    });

    using homebridgeInstall = installHomebridge(createFakeHomebridge({ cachedAccessories: [cachedAccessory] }));

    const orchestrator = new webUiFeatureOptions();
    const { devices, error } = await orchestrator.getHomebridgeDevices();

    assert.equal(error, "", "the device-only default resolves a rich shape carrying an empty error");
    assert.equal(devices.length, 1, "one accessory must produce one device");
    assert.equal(devices[0].name, "Kitchen Cam", "displayName maps to the device name");
    assert.equal(devices[0].serialNumber, "SN-001", "the serial-number characteristic value propagates to the device");
    assert.equal(devices[0].manufacturer, "Acme Corp");
    assert.equal(devices[0].model, "K100");
    assert.equal(devices[0].firmwareRevision, "1.2.3");
  });

  test("sorts accessories alphabetically by display name (case-insensitive)", async () => {

    // The orchestrator applies a case-insensitive localeCompare sort before returning the device list. This provides a consistent sidebar ordering even when the
    // cache returns accessories in insertion or discovery order.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const accessories = [

      makeCachedAccessory({ displayName: "zebra", serialNumber: "SN-Z" }),
      makeCachedAccessory({ displayName: "Apple", serialNumber: "SN-A" }),
      makeCachedAccessory({ displayName: "banana", serialNumber: "SN-B" })
    ];

    using homebridgeInstall = installHomebridge(createFakeHomebridge({ cachedAccessories: accessories }));

    const orchestrator = new webUiFeatureOptions();
    const { devices } = await orchestrator.getHomebridgeDevices();

    assert.deepEqual(devices.map((d) => d.name), [ "Apple", "banana", "zebra" ],
      "devices must be sorted case-insensitively by display name");
  });

  test("returns an empty array when no accessories are cached", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({ cachedAccessories: [] }));

    const orchestrator = new webUiFeatureOptions();
    const { devices, error } = await orchestrator.getHomebridgeDevices();

    assert.deepEqual(devices, [], "empty cache produces an empty device list");
    assert.equal(error, "", "the device-only default resolves a rich shape carrying an empty error");
  });
});

describe("webUiFeatureOptions - an empty controller list", () => {

  test("show() loads the page on its global options, says so under the controllers heading, asks for no devices, and announces the load", async () => {

    // A plugin that discovers its controllers starts here, and so does one whose user removed the last controller: the page is a loaded one with no controller
    // yet, editable at global scope, and every region is up so the plugin's own control to add a controller is reachable.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const deviceCalls = [];
    let loaded = 0;
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [], error: "" }),
      getDevices: async (controller) => {

        deviceCalls.push(controller);

        return { devices: [], error: "" };
      },
      onLoaded: () => { loaded += 1; }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    const categories = [...skeleton.configTable.querySelectorAll("details[data-category]")].map((entry) => entry.getAttribute("data-category"));

    assert.deepEqual(categories, [ "Motion", "Audio" ], "the model loaded, so the global options render in the catalog's order");
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true, "and the page rests on global");
    assert.equal(skeleton.controllersContainer.querySelector("h6.nav-header")?.textContent, "Controllers", "the controllers heading renders over the empty list");
    assert.equal(skeleton.controllersContainer.querySelector(".fo-controllers-notice")?.textContent, CONTROLLERS_EMPTY_NOTICE, "with the page's own sentence beneath it");
    assert.doesNotMatch(skeleton.headerInfo.textContent, /Controller options/, "the header names no controller level while there is no controller");
    assert.deepEqual(deviceCalls, [], "the plugin's device hook is never asked about a controller that does not exist");
    assert.equal(loaded, 1, "and the load is announced like any other");

    orchestrator.cleanup();
  });

  test("a string emptyMessage on the result is the sentence the sidebar shows", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const sentence = "Gateways appear here once discovery finishes.";
    const orchestrator = new webUiFeatureOptions({ getControllers: async () => ({ controllers: [], emptyMessage: sentence, error: "" }) });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.controllersContainer.querySelector(".fo-controllers-notice")?.textContent, sentence, "the plugin's words replace the page's own");

    orchestrator.cleanup();
  });

  test("a non-string emptyMessage lands the contract's own message on the retry view", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({ getControllers: async () => ({ controllers: [], emptyMessage: 42, error: "" }) });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent,
      "getControllers must resolve to { controllers, error } with optional string emptyMessage, guidance, and headline.",
      "the sentence reaches the sidebar's DOM construction, so a value that is not text is refused at the boundary and named");
    assert.ok(skeleton.controllersContainer.querySelector(".fo-controllers-notice") === null, "and no notice renders from it");

    orchestrator.cleanup();
  });

  test("a result reporting a failure beside a list of controllers lands on the connection-error view, with no sidebar built from that list", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const deviceCalls = [];
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "Hub B did not answer." }),
      getDevices: async (controller) => {

        deviceCalls.push(controller);

        return { devices: [], error: "" };
      }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent, "Hub B did not answer.", "the reported failure is what the retry view names");
    assert.equal(skeleton.controllersContainer.querySelectorAll(".nav-link").length, 0, "the list that came with it builds no sidebar");
    assert.deepEqual(deviceCalls, [], "and no controller is selected out of it");

    orchestrator.cleanup();
  });

  test("a getControllers hook that reports a connection failure lands on the connection-error view, never the empty-list notice", async () => {

    // The two outcomes share an empty controller list, and they are the whole reason the hook carries an error alongside its list: an unreachable controller told
    // that no controller is configured yet sends the user to a settings page that is already correct. The reported failure must therefore reach the retry
    // affordance the thrown-hook path already lands on.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const toastsBefore = fake.observed.toasts.length;
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [], error: "Connection refused: 192.0.2.1:443" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "the reported failure must render the connection-error view's retry affordance");
    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent, "Connection refused: 192.0.2.1:443",
      "the message the hook reported must render as the failure detail");
    assert.match(skeleton.headerInfo.textContent, /Unable to retrieve the controller list\./, "the controllers site's failure headline must render");
    assert.ok(skeleton.controllersContainer.querySelector(".fo-controllers-notice") === null,
      "the empty-list notice must be unreachable when the hook reported a connection failure");
    assert.equal(skeleton.configTable.querySelectorAll("details[data-category]").length, 0, "a reported controller failure must not render any category tables");
    assert.equal(fake.observed.toasts.length, toastsBefore, "the failure surfaces inline in the connection-error view, not as a toast");

    orchestrator.cleanup();
  });

  test("a getControllers hook that reports no failure still renders its controllers", async () => {

    // The success half of the same contract: an empty error is the ordinary case, and the list travelling beside it reaches the sidebar exactly as before.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']"),
      "a successful result must render its controller in the sidebar");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "a successful result must leave no connection-error view behind");

    orchestrator.cleanup();
  });

  test("a controller whose devices come back empty still carries the in-scope outline through a full show()", async () => {

    // The end-to-end half of the sidebar's in-scope outline: the nav view paints it off devices:loaded, and this proves that a whole boot arrives at the same place a
    // click on that controller does - the outline on the controller whose list came back empty, and the selection resting on that controller rather than on Global.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    const entry = skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']");

    assert.ok(entry, "precondition: the controller rendered");
    assert.equal(entry.classList.contains("context"), true, "the controller the empty device list belongs to must carry the outline");
    assert.equal(entry.classList.contains("active"), true, "and it is the resting selection, the same place its own click would leave the page");

    orchestrator.cleanup();
  });

  test("device-only mode: a full show() renders every view at global scope off model:loaded and devices:loaded", async () => {

    /* Device-only mode lands on global, which is where the store's initial scope already points, so a boot in this shape dispatches nothing on the scope channel.
     * Each view therefore has to reach its rendered global content off model:loaded and devices:loaded alone, and the assertions below name that content rather
     * than settling for an absence of errors - a view that quietly stayed on its loading placeholder would pass the weaker check.
     */
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getDevices: async () => ({ devices: [{ name: "Front Door", serialNumber: "DEV-1" }], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // The options view built its category shells from the projection - the render that has to land with no scope dispatch anywhere in the boot to drive it.
    const categories = [...skeleton.configTable.querySelectorAll("details[data-category]")].map((entry) => entry.getAttribute("data-category"));

    assert.deepEqual(categories, [ "Motion", "Audio" ], "the config table carries the catalog's categories in order");

    // The nav view built both containers and highlighted global.
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true, "Global Options is the active entry");
    assert.ok(skeleton.devicesContainer.querySelector("[data-navigation='device'][data-device-serial='DEV-1']"), "the device list rendered its device");

    // The search view built its panel, and the header rendered the precedence chain in its device-only form.
    assert.ok(skeleton.search.querySelector("#searchInput"), "the search panel rendered its input");
    assert.match(skeleton.headerInfo.textContent, /Feature options are applied in prioritized order/, "the header rendered the precedence chain");
    assert.doesNotMatch(skeleton.headerInfo.textContent, /Controller options/, "and device-only mode omits the controller hop");

    orchestrator.cleanup();
  });

  test("refreshControllers: a hook that reports a connection failure resolves false and leaves the sidebar standing", async () => {

    // The divergence from show(): an explicit, plugin-initiated refresh reports its failure to the caller that asked for it rather than replacing a working page
    // with the retry frame. The caller authored the hook that produced the failure and can surface it however it likes.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let result = { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => result,
      getDevices: async () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "precondition: the sidebar carries the controller");

    /* The hook reports a failure AND hands back a list - the partial result a multi-controller plugin produces when it reaches some controllers and not others. The
     * list is deliberately non-empty and longer than the rendered one, because that is the only shape where the error channel is observable: an error arriving with
     * an empty list would leave the view standing anyway, through the rule that a refresh answering an empty list changes nothing. A reported failure is
     * authoritative over whatever list came back alongside it, so nothing here reaches the store.
     */
    result = { controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "the controller went away" };

    assert.equal(await orchestrator.refreshControllers(), false, "a refresh whose hook reports a failure must report that it changed nothing");
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the sidebar the refresh could not improve on must stand untouched");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']") === null,
      "the list that came back with the failure must never reach the sidebar");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "a refresh failure must never raise the connection-error view over a working page");

    orchestrator.cleanup();
  });

  test("a hook still on the bare-array contract lands show() on the connection-error view, naming the contract", async () => {

    // The case of a plugin still on the bare-array contract. Such an array carries no error and no controllers, so without the guard it could read as a plugin
    // with no controller configured yet - the one message this whole channel exists to keep off a failure it does not describe. show() has no plugin code on its
    // call stack to hand the TypeError to, so it lands where every other boot failure lands.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => [{ name: "Hub A", serialNumber: "CTRL-A" }]
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "a wrong-shaped result must render the connection-error view's retry affordance");
    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent,
      "getControllers must resolve to { controllers, error } with optional string emptyMessage, guidance, and headline.",
      "the failure detail must name the contract the hook broke");
    assert.ok(skeleton.controllersContainer.querySelector(".fo-controllers-notice") === null,
      "the empty-list notice must be unreachable for a hook that never answered the question");

    orchestrator.cleanup();
  });

  test("the same bare-array hook rejects out of refreshControllers rather than reporting no change", async () => {

    // The divergence from show(): a refresh is plugin-initiated, so the plugin that wrote the broken hook is on the call stack and gets told. Absorbing this into
    // the false return every transport failure gets would hide the bug behind a silent no-op for as long as the plugin ships it.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    let result = { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => result,
      getDevices: async () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "precondition: the sidebar carries the controller");

    // The plugin regresses its hook to the bare-array shape between the render and the refresh.
    result = [{ name: "Hub A", serialNumber: "CTRL-A" }];

    await assert.rejects(() => orchestrator.refreshControllers(), TypeError);
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the rejected refresh leaves the rendered sidebar as it was");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "a plugin-side contract bug must never raise the retry view over a working page");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - config staging", () => {

  test("changing an option value and staging the config reflects the new option entry in the homebridge updatePluginConfig record", async () => {

    // End-to-end: user toggles an option, the options view dispatches an option mutation (option:set / option:cleared); the reducer recomputes configuredOptions and
    // the staging effect drains it to homebridge.updatePluginConfig. We seed a clean config, render, simulate a checkbox toggle + change event, and assert the
    // captured update contains the new option.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Expand the Motion category to materialize its rows under the lazy-rendering contract, then simulate the user toggling Motion.Detect to unchecked at global
    // scope. First verify the row exists, then fire the change event the orchestrator's delegation is listening for.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.ok(motionCheckbox, "Motion.Detect checkbox must be rendered");
    assert.equal(motionCheckbox.checked, true, "default-on checkbox starts checked");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    await settleStaging();

    // The orchestrator should have staged the change. `observed.updatedConfigs` collects every updatePluginConfig call on the fake bridge.
    assert.ok(fake.observed.updatedConfigs.length > 0, "toggling a checkbox must produce at least one updatePluginConfig call");

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(Array.isArray(lastUpdate));
    assert.ok(lastUpdate[0]?.options?.includes("Disable.Motion.Detect"),
      "disabling the default-on Motion.Detect must emit a Disable.Motion.Detect entry in the staged options");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - reset and revert flows", () => {

  // Two destructive user actions live on the status bar: "Reset to Defaults" wipes every configured option, returning the model to its declared defaults; "Revert
  // to Saved" rolls back any in-session edits to the configuredOptions snapshot taken at show() time. Both run as event-delegated clicks on the reset button group
  // and must stage via homebridge.updatePluginConfig, refresh the rendered view, and surface a toast acknowledging the action.

  test("clicking the reset-defaults button wipes every configured option and stages the empty list", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: [ "Disable.Motion.Detect", "Enable.Audio.Volume.75" ] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // The reset button group lives in the search status bar. The primary "Reset..." button is data-action="reset-toggle" and reveals "Reset to Defaults" / "Revert
    // to Saved" when clicked. We invoke the user flow as the orchestrator's event delegation sees it.
    const resetToggle = document.querySelector("button[data-action='reset-toggle']");

    assert.ok(resetToggle, "the reset-toggle button must be rendered into the status bar");

    resetToggle.click();
    await flush();

    const resetDefaults = document.querySelector("button[data-action='reset-defaults']");

    assert.ok(resetDefaults, "the reset-defaults button must reveal after the toggle click");

    resetDefaults.click();
    await settleStaging();

    // The flow mutates the model, re-renders, and schedules a stage of the empty options array via the drain. Reset/revert emit no separate success toast: a
    // toast could claim "done" before the stage confirms under coalescing, so the visible UI change (configTable cleared) is the user's sole confirmation.
    // Failure surfaces via the drain's runDetached toast.
    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(lastUpdate, "reset-defaults must produce at least one updatePluginConfig call");
    assert.deepEqual(lastUpdate[0].options, [], "reset-defaults must stage an empty options array");

    orchestrator.cleanup();
  });

  test("clicking the reset-revert button restores the at-show() snapshot, discarding in-session edits", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Expand the Motion category to materialize its rows under the lazy-rendering contract, then perform the in-session edit: toggle Motion.Detect off, which adds
    // Disable.Motion.Detect to the staged options.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await settleStaging();

    // Sanity check: the edit landed in a staged update.
    assert.ok(fake.observed.updatedConfigs.some((cfg) => cfg[0].options.includes("Disable.Motion.Detect")),
      "the in-session toggle must have produced an intermediate staged update");

    // Open the reset group, then click "Revert to Saved".
    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-revert']").click();
    await settleStaging();

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.deepEqual(lastUpdate[0].options, ["Enable.Audio.Volume.50"],
      "revert must restore the configuredOptions snapshot captured at the initial show()");

    // No success toast on revert (or reset) - the visible UI change (Motion.Detect's row snapping back to its default-checked state) IS the user's confirmation,
    // and removing the toast eliminates the "toast claims done before the stage confirms" honesty hole that an awaited-gating approach would re-introduce.

    orchestrator.cleanup();
  });

  test("reset-toggle alone (without choosing a destructive action) does not stage any change", async () => {

    // The reveal-and-cancel ergonomic. Clicking the toggle, then clicking it again (collapsing back), should leave the staged config untouched. We use the
    // observed.updatedConfigs count as the witness.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const updatesBefore = fake.observed.updatedConfigs.length;
    const resetToggle = document.querySelector("button[data-action='reset-toggle']");

    resetToggle.click();
    await flush();

    // Click the same toggle again to collapse the reveal.
    resetToggle.click();
    await flush();

    assert.equal(fake.observed.updatedConfigs.length, updatesBefore,
      "no destructive action chosen; the staged config must be untouched");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - device info panel", () => {

  test("the default device-info renderer populates the panel for a specific device view", async () => {

    // The default info-panel handler reads firmware/manufacturer/model/serial off the device and renders a stats grid. We exercise it by setting up a controller-mode
    // orchestrator whose device list carries the controller's own row - the row its `ui.isController` names, which is where the boot's selection lands - then
    // asserting the panel is populated for that view.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [{ firmwareRevision: "1.2.3", manufacturer: "Acme", model: "C100", name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      ui: { isController: (device) => device.serialNumber === "CTRL-1" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // The orchestrator landed on the controller's own row by default - the panel should carry that device's metadata.
    const panelText = skeleton.deviceStatsContainer.textContent;

    assert.match(panelText, /1\.2\.3/, "panel must include the firmware revision");
    assert.match(panelText, /Acme/, "panel must include the manufacturer");
    assert.match(panelText, /C100/, "panel must include the model");
    assert.match(panelText, /CTRL-1/, "panel must include the serial number");

    orchestrator.cleanup();
  });

  test("the default device-info renderer clears the panel when navigated to Global Options", async () => {

    // After populating the panel with a device, navigating to Global Options must clear it. Clicking the Global link dispatches scope:changed with kind "global" - the
    // typed sentinel for "no device, global scope" - and the device-info view's scope subscription re-renders with selectedDevice undefined (no device matches a
    // global scope), driving the clear-panel branch of the default handler.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "C100", name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      ui: { isController: (device) => device.serialNumber === "CTRL-1" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.deviceStatsContainer.textContent.length > 0, "panel starts populated for the controller view");

    skeleton.controllersContainer.querySelector("[data-navigation='global']").click();
    await flush();

    assert.equal(skeleton.deviceStatsContainer.textContent, "", "global-options view must clear the device-stats panel");

    orchestrator.cleanup();
  });

  test("a plugin hook receives one bag per render, carrying the live selection and the mount's own signal", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // The hook shape the contract documents: it renders from the bag, and it registers a mount-scoped listener exactly once by keying its own once-ness on the
    // signal it was handed - the pattern a re-invoked-per-render hook needs, and the one the JSDoc tells a plugin author to write.
    const bags = [];
    const abortsSeen = [];
    let registeredFor = null;

    const infoPanel = ({ device, panel, signal }) => {

      bags.push({ device, panel, signal });

      panel.textContent = device?.serialNumber ?? "";

      if(registeredFor === signal) {

        return;
      }

      registeredFor = signal;

      signal.addEventListener("abort", () => abortsSeen.push(1), { once: true });
    };

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [{ firmwareRevision: "1.2.3", manufacturer: "Acme", model: "C100", name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      infoPanel,
      ui: { isController: (device) => device.serialNumber === "CTRL-1" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(bags.length > 0, "the hook rendered the device view");
    assert.equal(bags.at(-1).device?.serialNumber, "CTRL-1", "the bag's device is the current selection");
    assert.ok(bags.at(-1).panel === skeleton.deviceStatsContainer, "the bag's panel is the device-stats root");

    const rendersBefore = bags.length;

    // Drive a real scope change so the same mount renders again. The device moves between the two renders; the signal must not.
    skeleton.controllersContainer.querySelector("[data-navigation='global']").click();
    await flush();

    assert.ok(bags.length > rendersBefore, "the scope change drove another render of the same mount");
    assert.equal(bags.at(-1).device, undefined, "the bag's device followed the selection to global scope");
    assert.ok(bags.at(-1).signal === bags[0].signal, "the signal is one identity for the mount's life, which is what a once-per-mount registration can key on");
    assert.equal(abortsSeen.length, 0, "the mount is live, so nothing the hook scoped to that signal has been released yet");

    // Navigate away through the real path: hide() drains any pending edit and then tears the cycle down.
    await orchestrator.hide();

    assert.equal(abortsSeen.length, 1, "a subscription the hook scoped to the bag's signal dies when the page navigates away");
  });
});

describe("webUiFeatureOptions - connection-error plugin panel", () => {

  test("a configured connectionErrorPanel receives its slot docked after the error block, carrying the mount's signal", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const bags = [];
    const connectionErrorPanel = (bag) => {

      bags.push(bag);
      bag.panel.replaceChildren(document.createElement("form"));
    };

    // A reported controller-list failure is the page's shortest route to the connection-error view, and it is one of the cases whose bag carries a null controller:
    // the fetch that would have named one is the fetch that failed.
    const orchestrator = new webUiFeatureOptions({

      connectionErrorPanel,
      getControllers: async () => ({ controllers: [], error: "Connection refused: 192.0.2.1:443" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(bags.length, 1, "the error render invoked the plugin's hook");

    const [bag] = bags;

    assert.deepEqual(Object.keys(bag).toSorted(), [ "controller", "panel", "signal" ], "the bag carries exactly controller, panel, and signal");
    assert.equal(bag.controller, null, "a controller-list failure leaves no controller in scope");
    assert.ok(bag.panel === skeleton.headerInfo.lastElementChild, "the plugin's slot is docked after the framework's error block");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "the framework's own retry affordance renders alongside it, unsuppressed");
    assert.ok(skeleton.headerInfo.querySelector("form"), "the plugin's own content reached the page");
    assert.ok(bag.signal instanceof AbortSignal, "the bag carries the mount's lifecycle signal");
    assert.equal(bag.signal.aborted, false, "which is live while the mount is");

    orchestrator.cleanup();

    assert.equal(bag.signal.aborted, true, "the bag's signal aborts with the mount, so a hook that scoped anything to it is released");
  });
});

describe("webUiFeatureOptions - the boot selects its initial controller", () => {

  /* The boot takes the sidebar click's choreography: it selects the first controller before fetching that controller's devices. These tests prove what the shared shape
   * buys - a failed boot keeps the controller, so the plugin's repair surface reaches the user - and what it costs nowhere: device-only mode, which has no controller
   * to select, still rests on global. Scope itself is private to the store, so each test reads it where the page shows it, through the sidebar highlight the nav view
   * derives from the scope's kind and controllerId.
   */
  test("a boot whose device fetch reports a failure hands the connection-error panel the selected controller", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    // The identity the assertion turns on: the hook's own controller entry, which is what a plugin's repair editor needs in order to know which controller to repair.
    const hubA = { name: "Hub A", serialNumber: "CTRL-A" };
    const bags = [];
    const orchestrator = new webUiFeatureOptions({

      connectionErrorPanel: (bag) => bags.push(bag),
      getControllers: async () => ({ controllers: [hubA], error: "" }),
      getDevices: async () => ({ devices: [], error: "Controller unreachable." })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(bags.length, 1, "the boot failure rendered the connection-error view and invoked the plugin's hook");
    assert.ok(bags[0].controller === hubA, "the bag carries the getControllers-produced entry itself, so the plugin can act on the controller that failed");

    orchestrator.cleanup();
  });

  test("a zero-device boot rests on the controller's own view, where a click on that controller would rest", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    const entry = skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']");

    assert.equal(entry.classList.contains("active"), true, "the controller is the resting selection, which is where its own click leaves the page");
    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), false, "so Global is not the selection");
    assert.ok(skeleton.devicesContainer.querySelector(".nav-link.active") === null, "and no device is selected, since the controller returned none");

    orchestrator.cleanup();
  });

  test("a boot whose device list carries the controller row behind a managed device still selects that row", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    // The controller's own row sits between two managed devices, the arrangement that would defeat a selection reading position rather than the declaration. The
    // plugin's `isController` names the row, and the boot reads the same derivation a click on that controller reads, so the page opens on the row the
    // controller's own scope resolves from.
    const controllerEntry = { address: "10.0.0.1", name: "Main Controller", serialNumber: "CTRL-A" };
    const controllerAsDevice = { firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Main Controller", serialNumber: "CTRL-A" };
    const deviceA = { firmwareRevision: "2.0", manufacturer: "Acme", model: "Cam", name: "Front Door", serialNumber: "DEV-A" };
    const deviceB = { firmwareRevision: "2.0", manufacturer: "Acme", model: "Cam", name: "Side Door", serialNumber: "DEV-B" };
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [controllerEntry], error: "" }),
      getDevices: async () => ({ devices: [ deviceA, controllerAsDevice, deviceB ], error: "" }),
      ui: { isController: (device) => device?.serialNumber === controllerEntry.serialNumber }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(readActiveSerial(skeleton.devicesContainer), "CTRL-A",
      "the boot's active selection is the controller-as-device row the plugin names, not the list's first row");

    orchestrator.cleanup();
  });

  test("device-only mode has no controller to select, so the whole cycle rests on global", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getDevices: async () => ({ devices: [{ name: "Front Door", serialNumber: "DEV-1" }], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true,
      "global stays the selection through a device-only boot");
    assert.ok(skeleton.devicesContainer.querySelector(".nav-link.active") === null, "and the boot selects no device either");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - detached-operation error contract", () => {

  // Option staging is fire-and-forget: a checkbox change dispatches an option mutation that the staging effect's coalescing drain stages through
  // session.commit (homebridge.updatePluginConfig). A final failure with no superseding mutation dispatches staging:failed - the reducer rolls configuredOptions
  // back to the staged anchor - and the effect surfaces the error through the webUI's shared error toast. When the page signal has aborted (lifecycle teardown),
  // the drain bails before dispatching or toasting, so a teardown-shaped failure stays silent. These tests cover both branches by rejecting the fake's
  // updatePluginConfig.

  test("a regular Error rejected by updatePluginConfig surfaces as the shared error toast carrying the error's message", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });
    const failure = new Error("simulated plugin-config-store fault");

    fake.updatePluginConfig = async () => {

      throw failure;
    };

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Snapshot the toast log AFTER show() so the assertion only sees the rejection we induce, not anything the boot path may have toasted.
    const toastsBefore = fake.observed.toasts.length;

    // Expand the Motion category, then toggle the Motion.Detect checkbox to dispatch an option mutation, which the staging effect's drain writes via updatePluginConfig.
    document.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = document.querySelector("[id='Motion.Detect']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    await settleStaging();

    const induced = fake.observed.toasts.slice(toastsBefore);

    assert.equal(induced.length, 1, "exactly one toast must surface the rejection");
    assert.equal(induced[0].variant, "error", "the toast must be an error variant - users distinguish error toasts from informational ones");
    assert.equal(induced[0].message, failure.message, "the toast message must carry the original error.message for the user");
    assert.equal(induced[0].title, "Error", "the toast title is the shared error toast's title, the same heading every other webUI failure shows");

    orchestrator.cleanup();
  });

  test("an AbortError rejected by updatePluginConfig is absorbed silently (lifecycle teardown is expected)", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    // The write is held at the host until the page has torn down, and only then rejects. The gate is what lets the teardown land while the write is out, which is
    // the moment the drain's page-signal check exists for.
    const gate = Promise.withResolvers();
    let writes = 0;

    fake.updatePluginConfig = async () => {

      writes++;

      await gate.promise;

      // DOMException with name "AbortError" is the canonical shape thrown by signal-aware browser primitives.
      throw new DOMException("operation aborted", "AbortError");
    };

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const toastsBefore = fake.observed.toasts.length;

    document.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = document.querySelector("[id='Motion.Detect']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    await waitFor(() => writes === 1, { message: "the stage did not reach the host write past the debounce" });

    // Tear the page down with the write still out, then let the write reject. The drain finds the page signal aborted when the rejection reaches it, and
    // returns before the rollback and the toast.
    orchestrator.cleanup();
    gate.resolve();
    await flush();

    assert.equal(writes, 1, "the stage reached the host exactly once, so the rejection this row covers is a real write's");
    assert.equal(fake.observed.toasts.length, toastsBefore, "an AbortError rejection must be absorbed silently - no toast emitted");
  });
});

describe("webUiFeatureOptions - optimistic-apply + rollback-on-failure for staging", () => {

  // Every mutation path (checkbox toggle, reset-to-defaults, revert-to-saved) applies optimistically by dispatching an option mutation, and the staging effect awaits
  // the host write through the session's commit method. On a final-attempt failure the effect dispatches staging:failed, which the reducer rolls back by restoring
  // configuredOptions to the last-staged anchor; the editedConfig view (derived from the session) follows it, and the failure surfaces via the host's toast channel.

  test("a failed checkbox-change stage rolls back the model to the pre-mutation snapshot", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    fake.updatePluginConfig = async () => {

      throw new Error("simulated staging failure");
    };

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Pre-condition: the at-show() configuredOptions snapshot. We toggle a checkbox; the stage will fail; the rollback should restore this exact array.
    const preMutationOptions = [...orchestrator.editedConfig[0].options];

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    await settleStaging();

    assert.deepEqual(orchestrator.editedConfig[0].options, preMutationOptions,
      "rollback must restore editedConfig.options to the pre-mutation snapshot after staging fails");

    orchestrator.cleanup();
  });

  test("a failed reset-to-defaults stage rolls back the model to the pre-reset snapshot", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: [ "Disable.Motion.Detect", "Enable.Audio.Volume.75" ] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const preMutationOptions = [...orchestrator.editedConfig[0].options];

    // Now make staging fail. The next reset will hit the rollback path.
    fake.updatePluginConfig = async () => {

      throw new Error("simulated staging failure during reset");
    };

    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-defaults']").click();
    await settleStaging();

    assert.deepEqual(orchestrator.editedConfig[0].options, preMutationOptions,
      "rollback must restore the pre-reset configuredOptions after staging fails - the destructive action is fully reversed");

    orchestrator.cleanup();
  });

  test("a failed revert-to-saved stage rolls back the model to the in-session edited state", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // In-session edit: toggle Motion.Detect off via the orchestrator's event delegation so the stage completes and the in-session state is committed in memory.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await settleStaging();

    const inSessionOptions = [...orchestrator.editedConfig[0].options];

    assert.ok(inSessionOptions.includes("Disable.Motion.Detect"),
      "pre-condition: the in-session edit was staged to editedConfig before the revert attempt");

    // Make the revert's stage fail. The rollback should restore inSessionOptions (the user's mid-session state).
    fake.updatePluginConfig = async () => {

      throw new Error("simulated staging failure during revert");
    };

    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-revert']").click();
    await settleStaging();

    assert.deepEqual(orchestrator.editedConfig[0].options, inSessionOptions,
      "rollback must restore the in-session edits when revert-to-saved fails - the user's pre-revert state is preserved");

    orchestrator.cleanup();
  });

  // Proving the masterclass property of the drain: concurrent mutations cannot cause memory/host divergence. The drain serializes stages and coalesces in-flight
  // dirty state, so if an earlier stage fails but a subsequent one succeeds, the user's intent reaches the host and no rollback fires - the drain swallows the
  // intermediate failure because a superseding iteration is pending. This is the property the per-mutation rollback pattern could NOT provide.
  test("concurrent mutations preserve both intents at the host when the earlier stage fails but the later succeeds", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();
    skeleton.configTable.querySelector("details[data-category='Audio'] summary").click();

    // Install a controllable staging call: the first call awaits a gate (so we can interleave a second mutation), then fails. The second call resolves normally.
    // Each call records its payload to `observed.updatedConfigs` BEFORE the await so the test can assert what each iteration tried to stage.
    let resolveFirst;
    const firstStage = new Promise((resolve) => { resolveFirst = resolve; });
    let callCount = 0;

    fake.updatePluginConfig = async (next) => {

      callCount += 1;
      fake.observed.updatedConfigs.push(structuredClone(next));

      if(callCount === 1) {

        await firstStage;

        throw new Error("simulated transient staging failure");
      }
    };

    // Mutation A: toggle Motion.Detect off. This fires the drain; the first staging call hangs on `firstStage` (we wait past the debounce window so the call
    // actually fires, then proceed with the second mutation).
    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    // Wait past the debounce so the first updatePluginConfig call actually fires (and hangs on firstStage).
    await new Promise((resolve) => setTimeout(resolve, 350));

    // Mutation B: while the first stage is still hanging, toggle Audio.Volume on. The drain's dirty flag is now set; the in-flight iteration will fail, but
    // the drain will iterate again with the combined state instead of rolling back.
    const audioCheckbox = skeleton.configTable.querySelector("[id='row-Audio.Volume'] input[type='checkbox']");

    audioCheckbox.checked = true;
    audioCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Toast surface BEFORE we release the failing stage - we want to confirm at the end that NO toast fired despite the intermediate failure.
    const toastsBeforeRelease = fake.observed.toasts.length;

    // Release the first stage (which fails). The drain catches, sees dirty=true, swallows the error, and iterates again with the combined state. The second
    // iteration debounces again before issuing its stage, so we wait past that window plus the resolve.
    resolveFirst();
    await new Promise((resolve) => setTimeout(resolve, 500));

    // Assert: both mutations reached the host, no rollback, no toast. The drain's superseding iteration carried Audio.Volume forward. The Audio.Volume entry carries
    // its defaultValue suffix ("Enable.Audio.Volume.50") so the assertion uses a prefix match.
    const lastStaged = fake.observed.updatedConfigs.at(-1)?.[0]?.options ?? [];

    assert.ok(lastStaged.includes("Disable.Motion.Detect"),
      "the final stage must include the Motion.Detect toggle - the drain carried it forward through the failed first iteration");
    assert.ok(lastStaged.some((entry) => entry.startsWith("Enable.Audio.Volume")),
      "the final stage must include the Audio.Volume toggle - the drain coalesced both mutations into the superseding iteration");

    assert.deepEqual(orchestrator.editedConfig[0].options, lastStaged,
      "memory must match the host - the drain's anchor update on success keeps memory and the host in lockstep");

    assert.equal(fake.observed.toasts.length, toastsBeforeRelease,
      "no toast must fire for the intermediate failure - a later successful stage supersedes it and the user's intent was preserved");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - signal-aware fire-and-forget tails", () => {

  // Fire-and-forget staging runs through the staging effect's coalescing drain, which holds the page-level abort signal (#pageAbort.signal) and re-checks it after
  // each await. A cleanup() that races with the async drain aborts that signal, so the post-await work bails rather than dispatching against a torn-down view. These
  // tests prove that contract by interleaving cleanup() between a destructive action and the underlying I/O's resolution.

  test("cleanup() during a reset whose stage fails suppresses the rollback's re-render", async () => {

    // The signal-aware guard lives in the drain's failure path: when a stage fails AND no superseding mutation is pending, the drain re-checks the page signal
    // before dispatching staging:failed (the action the reducer turns into a rollback of configuredOptions to stagedAnchor, which the options view re-renders). A
    // cleanup() during the in-flight stage marks the page aborted, so the drain returns without dispatching - the orchestrator does not touch a torn-down DOM. This
    // test proves that contract by pausing the stage, cleanup()ing while it's in flight, then releasing it as a rejection. The observable: no re-render happens after
    // cleanup, so configTable stays cleared.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Disable.Motion.Detect"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    // Pause-then-fail updatePluginConfig. The pause lets us interleave cleanup() between the stage starting and its failure.
    let releaseUpdate;
    const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });

    fake.updatePluginConfig = async () => {

      await updateGate;

      throw new Error("simulated staging failure mid-cleanup");
    };

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // Open the reset group, then click reset-defaults. The drain starts, the stage hangs on the gate.
    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();
    document.querySelector("button[data-action='reset-defaults']").click();
    await flush();

    // Cleanup mid-flight. The page signal aborts. The drain's stage is still hanging.
    orchestrator.cleanup();

    // Capture the configTable state right after cleanup. cleanup() routes through hide() which leaves the configTable empty.
    const childCountAfterCleanup = skeleton.configTable.children.length;

    // Release the paused stage as a failure. The drain catches, sees no superseding mutation, then re-checks the aborted page signal and returns before dispatching
    // staging:failed - so no rollback re-render fires. The configTable must stay exactly as cleanup() left it.
    releaseUpdate();
    await flush();

    assert.equal(skeleton.configTable.children.length, childCountAfterCleanup,
      "rollback's signal-aborted guard must prevent re-rendering after cleanup - the configTable stays exactly as cleanup left it");
  });

  test("cleanup() mid-controller-nav prevents devices:loaded from landing after the page tears down", async () => {

    // The nav-click path optimistically dispatches scope:changed before calling getDevices, then dispatches devices:loaded once the fetch resolves. The async tail
    // (devices:loaded) must NOT fire after cleanup: that would mutate state on a torn-down store and could re-trigger view subscriptions against detached DOM.
    // Pause getDevices via the fake, run cleanup, release the fetch, verify no devices landed.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let pauseNextDevicesFetch = false;
    let releaseDevices;
    const devicesGate = new Promise((resolve) => {

      releaseDevices = resolve;
    });
    const controllers = [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ];
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers, error: "" }),
      getDevices: async (controller) => {

        if(pauseNextDevicesFetch) {

          await devicesGate;
        }

        return {

          devices: [{

            firmwareRevision: "1.0",
            manufacturer: "X",
            model: "Y",
            name: controller?.name ?? "Device",
            serialNumber: controller?.serialNumber ?? ""
          }],
          error: ""
        };
      }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // Arm the pause AFTER show() has fully resolved so only the click-triggered fetch is gated.
    pauseNextDevicesFetch = true;

    const ctrlBLink = skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']");

    ctrlBLink.click();
    await flush();

    // Cleanup mid-flight. The page signal aborts; the in-flight getDevices fetch's post-await signal-check will bail.
    orchestrator.cleanup();

    // Snapshot devicesContainer's child count before releasing. Any post-cleanup devices:loaded would dispatch through the (now torn-down) store's listeners and
    // could attempt to update the devices container.
    const devicesChildCountBeforeRelease = skeleton.devicesContainer.children.length;

    releaseDevices();
    await flush();

    assert.equal(skeleton.devicesContainer.children.length, devicesChildCountBeforeRelease,
      "post-cleanup devices fetch must not mutate the devices container - the signal-aborted check stopped devices:loaded from dispatching");
  });

  test("cleanup() during a revert whose stage fails suppresses the rollback's re-render", async () => {

    // Same shape as the cleanup-during-reset test - revert routes through the same drain + rollback path, so the same signal-aware guard applies.
    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    let releaseUpdate;
    const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });

    fake.updatePluginConfig = async () => {

      await updateGate;

      throw new Error("simulated staging failure mid-cleanup");
    };

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();
    document.querySelector("button[data-action='reset-revert']").click();
    await flush();

    orchestrator.cleanup();

    const childCountAfterCleanup = skeleton.configTable.children.length;

    releaseUpdate();
    await flush();

    assert.equal(skeleton.configTable.children.length, childCountAfterCleanup,
      "rollback's signal-aborted guard must prevent re-rendering after cleanup - the configTable stays exactly as cleanup left it");
  });
});

describe("webUiFeatureOptions - revert snapshot survives a re-show with set-equal options", () => {

  // The orchestrator's module-level sameOptionsSet helper compares the current snapshot against the freshly-loaded options at show() time. When the two arrays carry
  // the same set of entries (even reordered), the snapshot is preserved - reordering doesn't represent a "save," so a subsequent revert should still restore the
  // original shape. The observable: after a re-show with re-ordered options, a revert writes the SNAPSHOT order (from the first show), not the loaded order (from the
  // second show).

  test("re-show with set-equal-but-reordered options keeps the original snapshot for revert", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    // Initial config: two configured options in a specific order. Keep a reference to the wrapping array so the test can mutate options between shows - the fake
    // stores it as a closure variable and returns it by reference from getPluginConfig().
    const initialOrder = [ "Enable.Audio.Volume.50", "Disable.Motion.Detect" ];
    const configArray = [{ name: "TestPlugin", options: [...initialOrder], platform: "TestPlugin" }];
    const fake = createFakeHomebridge({

      config: configArray,
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // First show captures the snapshot in initialOrder. Cleanup, then re-show with the SAME set but reversed order.
    orchestrator.cleanup();

    configArray[0].options = [ "Disable.Motion.Detect", "Enable.Audio.Volume.50" ];

    await orchestrator.show(await openTestSession());
    await flush();

    // Trigger a revert. The staged options after revert reveal which snapshot the orchestrator carried into the second show: initial order (snapshot preserved)
    // or reversed order (snapshot was overwritten).
    const toggleBtn = document.querySelector("button[data-action='reset-toggle']");

    assert.ok(toggleBtn, "reset-toggle button must be present after the second show");

    toggleBtn.click();
    await flush();

    const revertBtn = document.querySelector("button[data-action='reset-revert']");

    assert.ok(revertBtn, "reset-revert button must be visible after the toggle click");

    revertBtn.click();
    await settleStaging();

    assert.ok(fake.observed.updatedConfigs.length > 0,
      "revert must have invoked updatePluginConfig at least once - if this fails the chain broke before the model write");

    const staged = fake.observed.updatedConfigs.at(-1)[0].options;

    assert.deepEqual(staged, initialOrder,
      "re-show with set-equal-but-reordered options must preserve the original snapshot - revert restores the first show's order, not the reload's");

    orchestrator.cleanup();
  });

  /* The other half of what the snapshot is: not just which options it carries, but which array. The orchestrator holds the loaded options array itself as the
   * revert target, and the store seeds both configuredOptions and stagedAnchor from that same array, so a revert taken before anything has been staged returns
   * the store to the reference its anchor already holds. The drain's clean-store check reads exactly that agreement and writes nothing. Were the target a copy,
   * the check would compare two arrays that can never match by reference and every such revert would write the host the configuration it already has.
   */
  test("an edit reverted inside the debounce window leaves the store on its anchor, so the drain writes nothing", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Motion.Detect"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    // The edit and the revert land in the same tick, well inside the 300ms debounce window: the user clicking an option and taking it back a moment later.
    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    document.querySelector("button[data-action='reset-revert']").click();

    // hide() is what makes the assertion honest rather than a race against the debounce: its flush drives the drain to completion instead of letting the window
    // quietly expire, so a write this edit still owed the host would have to happen here.
    await orchestrator.hide();
    await flush();

    assert.equal(fake.observed.updatedConfigs.length, 0,
      "an edit taken back before it was ever written owes the host nothing, so the drain sent it no configuration at all");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - boundary coercion of malformed config", () => {

  test("show() coerces a non-array options field to an empty list without crashing the model", async () => {

    // The Homebridge plugin config store is user-editable JSON. A malformed options field (any non-array value) is treated as "no options configured" at the
    // orchestrator boundary, so every downstream consumer (the snapshot, the model, the revert path) can trust the shape.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: [{ name: "TestPlugin", options: { not: "an array" }, platform: "TestPlugin" }],
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await assert.doesNotReject(async () => orchestrator.show(await openTestSession()),
      "show() must tolerate a non-array options field rather than handing it through to the model unchecked");

    orchestrator.cleanup();
  });

  test("show() keeps the text entries of an options list holding anything else, without crashing the model", async () => {

    // A hand-edited options list can hold a number or an object beside its option strings. The page reads the setting through the same rule the feature options
    // engine does, so the model holds the text entries in order and the parser never meets an entry it cannot read.
    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: [{ name: "TestPlugin", options: [ "Enable.Audio.Volume.50", 42, "Disable.Motion.Detect" ], platform: "TestPlugin" }],
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await assert.doesNotReject(async () => orchestrator.show(await openTestSession()),
      "show() must tolerate a non-text entry in the options list rather than handing it through to the parser");

    assert.deepEqual(orchestrator.editedConfig[0].options, [ "Enable.Audio.Volume.50", "Disable.Motion.Detect" ],
      "the model must hold the list's text entries in order, the non-text entry dropped");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - controller-mode multi-tier inheritance (end-to-end)", () => {

  // End-to-end tests proving the global -> controller -> device inheritance contract holds across the orchestrator's full navigation surface. Each test seeds
  // a multi-tier configuration, walks real user actions (clicks on nav links and checkboxes), and asserts both the rendered DOM and the staged-config state
  // at each step. These are the integration-level proof for the contract; the unit-level versions live in `webUi-featureOptions/rendering.test.mjs`, which exercises
  // the pure rendering factories (initial render and tri-state transitions) in isolation.

  // Fixture serials. The harness builds its controller and device objects from these constants, tests construct configuredOptions strings that reference them,
  // and assertions read them back when checking the staged state. Hoisting to describe scope makes them the single source of truth for the fixture's
  // identity - changing a serial here propagates everywhere consistently, so a future refactor cannot leave half the suite pointing at the old value.
  const CONTROLLER_SERIAL = "CTRL-001";
  const DEVICE_A_SERIAL = "DEV-001";
  const DEVICE_B_SERIAL = "DEV-002";

  // Build a controller-mode harness around the orchestrator. This fixture's `getDevices(controller)` leads with the controller's own row and follows it with the
  // managed devices, so controller-scope options can be edited from that row, and `isController` is what marks that row for the nav, which labels controllers
  // apart from devices by it. The arrangement is this fixture's, not a contract: a list may carry its controller row anywhere. The harness owns the homebridge
  // install and the orchestrator's cleanup, exposing them via the Disposable interface so tests bind it with `using` for automatic teardown at scope exit.
  function makeControllerHarness({ options = [] } = {}) {

    const controllerEntry = { address: "10.0.0.1", name: "Main Controller", serialNumber: CONTROLLER_SERIAL };
    const controllerAsDevice = { firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Main Controller", serialNumber: CONTROLLER_SERIAL };
    const deviceA = { firmwareRevision: "2.0", manufacturer: "Acme", model: "Cam", name: "Front Door", serialNumber: DEVICE_A_SERIAL };
    const deviceB = { firmwareRevision: "2.0", manufacturer: "Acme", model: "Cam", name: "Side Door", serialNumber: DEVICE_B_SERIAL };

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: [{ name: "TestPlugin", options, platform: "TestPlugin" }],
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      // Predicates reference the fixture's own controllerEntry rather than re-stating the serial literal - the controller object is the SSOT for "what is this
      // fixture's controller," so any change to its identity propagates everywhere consistently.
      getControllers: async () => ({ controllers: [controllerEntry], error: "" }),
      getDevices: async (controller) => (controller?.serialNumber === controllerEntry.serialNumber) ?
        { devices: [ controllerAsDevice, deviceA, deviceB ], error: "" } :
        { devices: [], error: "" },
      ui: { isController: (device) => device?.serialNumber === controllerEntry.serialNumber }
    });

    return {

      controllerEntry,
      deviceA,
      deviceB,
      fake,
      orchestrator,
      skeleton,

      // Canonical disposal protocol per test-conventions.md §5: LIFO drain with smart-throw - zero errors silent, one error thrown directly so the runner's
      // output points at the actual cause, multiple errors wrapped in AggregateError so no failure is silently lost. The LIFO order is orchestrator-first
      // (it may interact with homebridge during cleanup), then homebridge-uninstall (releases the global). Without this accumulation, a throw in
      // orchestrator.cleanup() would leave the homebridge global installed and pollute subsequent tests.
      [Symbol.dispose]() {

        const errors = [];

        try { orchestrator.cleanup(); } catch(error) { errors.push(error); }
        try { homebridgeGuard[Symbol.dispose](); } catch(error) { errors.push(error); }

        if(errors.length === 1) {

          throw errors[0];
        }

        if(errors.length > 1) {

          throw new AggregateError(errors, "controller-mode harness disposal failed");
        }
      }
    };
  }

  // Click a sidebar nav link by CSS selector. The nav module uses `data-device-serial` as the SSOT identifier for both controller and device links, and
  // `data-navigation` to distinguish link kind, so attribute selectors like `.nav-link[data-device-serial='CTRL-001']` or `.nav-link[data-navigation='global']`
  // identify the target precisely. The click itself is synchronous; callers follow with `waitFor` on the specific post-navigation UI state they care about - the
  // predicate captures the test's intent ("wait until the device row renders") rather than coupling to the orchestrator's internal async-chain depth, and a
  // hung navigation surfaces as a clearly-named timeout failure instead of an inscrutable assertion mismatch on stale DOM.
  function clickNav(selector) {

    const link = document.querySelector(selector);

    assert.ok(link, "expected to find a nav link matching selector: " + selector);

    link.click();
  }

  // Read the latest options array staged via homebridge.updatePluginConfig. Returns null when nothing has been staged yet, which is itself a useful
  // assertion target for "the operation should not have triggered a staging call."
  function latestStagedOptions(fake) {

    return fake.observed.updatedConfigs.at(-1)?.[0]?.options ?? null;
  }

  test("show() defaults to the controller view; a global entry surfaces there as indeterminate (inherits from global)", async () => {

    // The most basic multi-tier contract: an option set globally must appear as inherited when viewed from any sub-scope, including the controller. This is
    // the canary case for the orchestrator's controller-mode initialization: the controller is set, the devices are loaded, and the renderer is wired with the
    // right controller context before the initial render.
    using dom = createTestDom();
    using harness = makeControllerHarness({ options: ["Disable.Motion.Detect"] });

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Expand the Motion category to materialize its rows under the lazy-rendering contract.
    harness.skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const checkbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.ok(checkbox, "Motion.Detect row must render in the controller view");
    assert.equal(checkbox.indeterminate, true, "the controller view must surface the global Disable as inherited");
    assert.equal(checkbox.readOnly, true, "inherited rows are readOnly to mark the indeterminate state");
  });

  test("from the controller view, clicking an indeterminate checkbox stages a controller-scope override and preserves the global entry", async () => {

    // The override-at-controller path. The user is looking at the controller, sees the inherited global state, and clicks to override at the controller scope.
    // The model must write the controller-scoped Disable AND preserve `Enable.Motion.Detect` (the global) untouched - only the controller scope is being
    // mutated. This proves both the transition logic and the scope-targeted model write.
    using dom = createTestDom();
    using harness = makeControllerHarness({ options: ["Enable.Motion.Detect"] });

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Expand the Motion category to materialize its rows under the lazy-rendering contract.
    harness.skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const checkbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.equal(checkbox.indeterminate, true, "starting state: inherited from global Enable");

    // Mimic the browser's response to a click on an indeterminate checkbox: toggle checked to true, clear indeterminate, leave readOnly alone. Our handler
    // then routes through transition 1 (indeterminate -> explicit unchecked at the current scope).
    checkbox.checked = true;
    checkbox.indeterminate = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    // Wait until the staging pipeline has flushed the controller-scope Disable into the homebridge config. The staging effect's coalescing drain writes
    // fire-and-forget, so waiting on the specific entry's presence is what the test actually cares about and surfaces a clearly-named failure if the stage
    // never lands.
    const expectedEntry = "Disable.Motion.Detect." + CONTROLLER_SERIAL;

    await waitFor(() => latestStagedOptions(harness.fake)?.includes(expectedEntry),
      { message: "controller-scope override must reach the staged config" });

    const staged = latestStagedOptions(harness.fake);

    assert.ok(staged.includes(expectedEntry),
      "the controller-scope override must be staged - the click at the controller view writes to that scope");
    assert.ok(staged.includes("Enable.Motion.Detect"),
      "the original global entry must survive - only the controller scope was the target of the mutation");
  });

  test("controller-scope override navigates correctly to a device under that controller: device row inherits from controller (indeterminate)", async () => {

    // The mid-tier inheritance case end-to-end. A controller-scope entry exists; we navigate from the controller view to a device under that controller; the
    // device row must surface as indeterminate, identifying the controller as the inheritance source. The label coloring further confirms which scope is the
    // delivery point - text-success means "inherited from controller" (vs. text-warning for "inherited from global").
    using dom = createTestDom();
    using harness = makeControllerHarness({ options: ["Disable.Motion.Detect." + CONTROLLER_SERIAL] });

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Expand the Motion category to materialize its rows under the lazy-rendering contract.
    harness.skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    // Sanity-check the initial state: at the controller view, the controller-scope entry is the EXPLICIT state (not indeterminate) because the controller IS
    // the current scope. Asserting this here catches a regression where the renderer would conflate "set at this scope" with "inherited from this scope."
    const controllerViewCheckbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.equal(controllerViewCheckbox.indeterminate, false, "controller view of a controller-scope entry: explicit, not indeterminate");
    assert.equal(controllerViewCheckbox.checked, false, "explicit Disable renders as unchecked at the controller's own scope");

    // Navigate to a device under the controller via the sidebar's device link, identified by its `data-device-serial` (the SSOT identifier the nav module
    // exposes for both controller and device links). The click is synchronous; the resulting render lands on the next event-loop turn, so we wait for the
    // Motion category table to appear, then expand it to materialize rows under the lazy-rendering contract. The post-expand assertion waits for the
    // controller-inheritance marker (`label.text-success`) to appear on the row - the predicate captures the destination state explicitly.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");

    const motionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "device view's Motion category table must render" }
    );

    clickCategoryHeader(motionTable);

    const deviceViewLabel = await waitFor(
      () => harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] label.text-success"),
      { message: "device view's row must render with controller-inheritance coloring" }
    );

    const deviceViewRow = deviceViewLabel.closest("[id='row-Motion.Detect']");
    const deviceViewCheckbox = deviceViewRow.querySelector("input[type='checkbox']");

    assert.equal(deviceViewCheckbox.indeterminate, true, "device view of a controller-scope entry: inherited, indeterminate");
    assert.equal(deviceViewCheckbox.readOnly, true);
    assert.ok(deviceViewLabel.classList.contains("text-success"),
      "label coloring must identify the controller as the inheritance source (text-success), not global (text-warning)");
  });

  test("device-level override survives a Device -> Global -> Controller -> Device navigation round-trip", async () => {

    // The state-preservation contract. Setting an override at the device scope is a write to the model; subsequent navigation must read fresh from the model
    // rather than carrying stale UI state. A regression where the orchestrator caches per-view state without re-reading the model would silently lose
    // overrides on navigation. The round-trip walks Device -> Global -> Controller -> Device (the controller hop is required because navigating to Global
    // intentionally clears the device list - the user must re-enter a controller's scope to see devices again, matching the production UX).
    using dom = createTestDom();
    using harness = makeControllerHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Step 1: navigate to the device, then expand the Motion category to materialize its rows under the lazy-rendering contract. The orchestrator's saved
    // category-state persistence will remember the expand for this device's context, so step 5's revisit auto-restores it.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");

    const step1MotionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "device view must render the Motion category" }
    );

    clickCategoryHeader(step1MotionTable);

    await waitFor(() => harness.skeleton.configTable.querySelector("[id='row-Motion.Detect']"),
      { message: "device view must render the Motion.Detect row after expanding the Motion category" });

    let checkbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.equal(checkbox.checked, true, "starting state at the device: catalog default is true");

    // Step 2: override Motion.Detect to disabled at the device scope. Browser toggle: checked=false, indeterminate=false. Wait until the staging pipeline
    // has flushed the device-scope Disable into the homebridge config - the staging runs fire-and-forget via the staging effect's coalescing drain.
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    const expectedDeviceEntry = "Disable.Motion.Detect." + DEVICE_A_SERIAL;

    await waitFor(() => latestStagedOptions(harness.fake)?.includes(expectedDeviceEntry),
      { message: "device-scope Disable must reach the staged config" });

    // Step 3: navigate to Global Options. The orchestrator re-renders the global view AND clears the devices sidebar (matching the production UX where global
    // is a top-of-hierarchy view with no device context). The device-scope entry stays in the model regardless. We expand the Motion category to materialize
    // its rows in the global context (lazy-rendering contract - the global context is a separate saved-state key, so it doesn't inherit step 1's expand). Then
    // we wait until the global render has settled by observing the unique post-render state - the row's checkbox is in its catalog default with no inherited markers.
    clickNav(".nav-link[data-navigation='global']");

    const step3MotionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "global view must render the Motion category" }
    );

    clickCategoryHeader(step3MotionTable);

    await waitFor(
      () => {

        const cb = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

        return cb && cb.checked && !cb.indeterminate;
      },
      { message: "global view must render Motion.Detect as the catalog default (checked, not indeterminate)" }
    );

    // Step 4: navigate back via the controller link to re-populate the device list. Both controller and device links share `data-device-serial` (the controller
    // is rendered as a device too, per the index-0 convention), so the selector pairs serial with `data-navigation='controller'` to single out the controller-kind
    // link unambiguously. The wait predicate is the device link reappearing in the sidebar - that's the precondition step 5 needs to click against.
    clickNav(".nav-link[data-navigation='controller'][data-device-serial='" + CONTROLLER_SERIAL + "']");
    await waitFor(() => document.querySelector(".nav-link[data-navigation='device'][data-device-serial='" + DEVICE_A_SERIAL + "']"),
      { message: "device list must repopulate after navigating back through the controller" });
    await flush();

    // Step 5: navigate back to the device and verify the device-level Disable is still reflected. This is the assertion that matters: the model write from
    // step 2 must survive all the navigations, and the renderer must read it fresh on re-render rather than carry any stale DOM state from the original render.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");
    await waitFor(
      () => {

        const cb = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

        return cb && (cb.checked === false) && (cb.indeterminate === false);
      },
      { message: "device view after round-trip must render the staged device-scope Disable (unchecked, not indeterminate)" }
    );

    checkbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    assert.equal(checkbox.checked, false, "device view after round-trip: the device-scope Disable from step 2 still drives the rendered state");
    assert.equal(checkbox.indeterminate, false, "the entry is explicit at this scope, not inherited");

    // Step 6: belt-and-suspenders. The staged options must still carry the device-scope entry; no navigation-side cleanup should have silently dropped it.
    const staged = latestStagedOptions(harness.fake);

    assert.ok(staged.includes(expectedDeviceEntry),
      "the device-scope entry must remain in the staged options array across navigations");
  });

  // Scope-aware cache invalidation: the orchestrator drops cache entries only for views whose inherited state could have changed. A device-scope mutation only
  // touches the current view; other devices' detached DOM remains identity-stable across the mutation. A controller-scope mutation invalidates all devices under
  // that controller. A global mutation invalidates everything. This scoping preserves device-to-device navigation warmth when the user is editing at the device
  // scope.
  test("a device-scope mutation preserves other devices' cached DOM (cache stays identity-stable across the mutation)", async () => {

    using dom = createTestDom();
    using harness = makeControllerHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Step 1: visit device A, expand Motion, and snapshot its category-table DOM node. The orchestrator's renderer caches this DOM on the next navigation.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");

    const aMotionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "device A's Motion category must render" }
    );

    clickCategoryHeader(aMotionTable);

    const aMotionTableSnapshot = aMotionTable;

    // Step 2: navigate to device B. Device A's DOM detaches into the cache, keyed by DEVICE_A_SERIAL. Expand Motion on B so the row exists for the mutation.
    clickNav(".nav-link[data-device-serial='" + DEVICE_B_SERIAL + "']");

    const bMotionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "device B's Motion category must render" }
    );

    assert.ok(bMotionTable !== aMotionTableSnapshot, "pre-condition: device B's table is a distinct DOM node from device A's (they are different views)");

    clickCategoryHeader(bMotionTable);

    // Step 3: toggle Motion.Detect at device B (a device-scope mutation). Under the new policy, this preserves DEV-A's cache entry because nothing about A's
    // inherited state changed.
    const bCheckbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    bCheckbox.checked = false;
    bCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Step 4: navigate back to device A. The cached DOM must re-attach (identity-stable) - if the renderer had auto-invalidated, we'd get a freshly-built table
    // here instead of the snapshot from step 1.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");
    await flush();

    const aMotionTableRevisit = harness.skeleton.configTable.querySelector("details[data-category='Motion']");

    assert.ok(aMotionTableRevisit === aMotionTableSnapshot,
      "scope-aware invalidation: a device-scope mutation on device B preserves device A's cache entry - revisiting A re-attaches the same DOM node");
  });

  test("a controller-scope mutation invalidates devices' cached DOM under that controller (their inherited state could have changed)", async () => {

    using dom = createTestDom();
    using harness = makeControllerHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Step 1: visit device A, expand Motion, capture the table DOM node.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");

    const aMotionTable = await waitFor(
      () => harness.skeleton.configTable.querySelector("details[data-category='Motion']"),
      { message: "device A's Motion category must render" }
    );

    clickCategoryHeader(aMotionTable);

    const aMotionTableSnapshot = aMotionTable;

    // Step 2: navigate to the controller view (controller-as-device, index 0 by convention). The controller-navigation flow is async - the view-nav handler
    // dispatches a transient `scope:changed -> kind: "controller"` immediately, then `await`s the plugin's `getDevices`, then dispatches `devices:loaded`
    // followed by the final `scope:changed -> kind: "device", deviceId: controllerSerial` (the controller-as-device view).
    //
    // We must wait for the FINAL settlement, not the transient state. The right signal is the device list repopulating: that proves `devices:loaded` has
    // dispatched, which is in the same continuation as the final `scope:changed`, so by the time the device link appears the configTable holds the
    // controller-as-device view. Waiting on "Motion table changed" would land us in the transient `kind: "controller"` state with a DOM reference that goes
    // stale the moment the next microtask fires.
    clickNav(".nav-link[data-navigation='controller'][data-device-serial='" + CONTROLLER_SERIAL + "']");
    await waitFor(() => document.querySelector(".nav-link[data-navigation='device'][data-device-serial='" + DEVICE_A_SERIAL + "']"),
      { message: "controller-link click must repopulate the device list (signals navigation settled)" });

    const ctrlMotionTable = harness.skeleton.configTable.querySelector("details[data-category='Motion']");

    clickCategoryHeader(ctrlMotionTable);

    // Step 3: toggle Motion.Detect at the controller view. The orchestrator recognizes this as a controller-scope mutation (the current view's device passes the
    // `isController` predicate) and drops the cache entries for every non-controller device under this controller - device A's entry is among them.
    const ctrlCheckbox = harness.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    ctrlCheckbox.checked = false;
    ctrlCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Step 4: navigate back to device A. The cache entry must be gone - a fresh build is required because the inheritance state changed.
    clickNav(".nav-link[data-device-serial='" + DEVICE_A_SERIAL + "']");
    await flush();

    const aMotionTableRevisit = harness.skeleton.configTable.querySelector("details[data-category='Motion']");

    assert.ok(aMotionTableRevisit !== aMotionTableSnapshot,
      "scope-aware invalidation: a controller-scope mutation drops cache entries for devices under that controller - revisiting A gets a fresh DOM");
  });
});

describe("webUiFeatureOptions - the getDevices contract guard", () => {

  // Build a controller-mode orchestrator whose device fetch result is a mutable closure variable. The initial show resolves a valid rich shape so the sidebar
  // renders a clickable controller link; a test then swaps in an invalid shape and clicks the controller so the fetch routes through the real #devicesFor call, where
  // the contract guard runs. The guard's TypeError surfaces through the nav handler's catch as the connection-error message, so the rendered <code> element is the
  // observable proof that the named guard tripped.
  function makeGuardHarness() {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    const state = { devicesResult: { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub", serialNumber: "CTRL-1" }], error: "" } };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => state.devicesResult
    });

    return {

      orchestrator,
      skeleton,
      state,

      [Symbol.dispose]() {

        orchestrator.cleanup();
        homebridgeGuard[Symbol.dispose]();
      }
    };
  }

  test("trips the named TypeError when the resolved value has no devices array (error-only object and the legacy bare array)", async () => {

    using dom = createTestDom();
    using harness = makeGuardHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Two devices-half-invalid shapes: an object carrying only the error, and the bare-array payload the rich contract rejects.
    for(const invalid of [ { error: "boom" }, [{ serialNumber: "CTRL-1" }] ]) {

      harness.state.devicesResult = invalid;
      harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-1']").click();

      // eslint-disable-next-line no-await-in-loop
      await flush();

      const codeElement = harness.skeleton.headerInfo.querySelector("code");

      assert.equal(codeElement?.textContent, "getDevices must resolve to { devices, error } with optional string emptyMessage, guidance, and headline.",
        "a resolved value without a devices array must trip the named contract TypeError, surfaced as the connection-error message");
    }
  });

  test("trips the named TypeError when the resolved error is missing or not a string", async () => {

    using dom = createTestDom();
    using harness = makeGuardHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Two error-half-invalid shapes: the error property missing entirely, and a non-string error.
    for(const invalid of [ { devices: [] }, { devices: [], error: 123 } ]) {

      harness.state.devicesResult = invalid;
      harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-1']").click();

      // eslint-disable-next-line no-await-in-loop
      await flush();

      const codeElement = harness.skeleton.headerInfo.querySelector("code");

      assert.equal(codeElement?.textContent, "getDevices must resolve to { devices, error } with optional string emptyMessage, guidance, and headline.",
        "a resolved value whose error is missing or non-string must trip the named contract TypeError, surfaced as the connection-error message");
    }
  });

  test("trips the named TypeError when any optional copy field is present but not a string", async () => {

    using dom = createTestDom();
    using harness = makeGuardHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // Every optional field the rich contract admits, each spelled with a non-string value. A number here would reach the connection-error view's child loop or the
    // notice block's, both of which hand a non-string straight to appendChild, so the guard is where each has to stop.
    for(const invalid of [ { devices: [], emptyMessage: 7, error: "" }, { devices: [], error: "", guidance: {} }, { devices: [], error: "", headline: true } ]) {

      harness.state.devicesResult = invalid;
      harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-1']").click();

      // eslint-disable-next-line no-await-in-loop
      await flush();

      const codeElement = harness.skeleton.headerInfo.querySelector("code");

      assert.equal(codeElement?.textContent, "getDevices must resolve to { devices, error } with optional string emptyMessage, guidance, and headline.",
        "a non-string optional field must trip the named contract TypeError, surfaced as the connection-error message");
    }
  });

  test("admits a resolved value carrying every optional field as a string, and one carrying none of them", async () => {

    using dom = createTestDom();
    using harness = makeGuardHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    // The guard's permissive half: an outcome decorated with all three fields passes, and so does the bare two-field shape every plugin wrote before the copy
    // existed. Absence and presence are both legal, which is what "optional" has to mean for the older shape to keep working.
    for(const valid of [ { devices: [], emptyMessage: "Nothing to list.", error: "", guidance: "g", headline: "h" }, { devices: [], error: "" } ]) {

      harness.state.devicesResult = valid;
      harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-1']").click();

      // eslint-disable-next-line no-await-in-loop
      await flush();

      assert.ok(harness.skeleton.headerInfo.querySelector("code") === null, "a well-formed rich outcome must not trip the contract guard");
    }
  });
});

describe("webUiFeatureOptions - per-failure display copy on the device outcome", () => {

  // A plugin that can tell one controller failure from another says so on the outcome itself, and those words are what the error view renders. These tests drive both
  // routes a reported failure takes - the boot's initial fetch and a sidebar click - since the whole point of carrying the copy on the outcome is that the two read
  // identically.
  const FAILURE = {

    devices: [],
    error: "The controller rejected the supplied credentials.",
    guidance: "Correct the controller's API token in the plugin settings, then retry.",
    headline: "The controller refused the connection."
  };

  test("a boot fetch that reports a failure with copy renders that headline, guidance, and message", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => FAILURE,
      ui: { controllerFailureGuidance: "The configured guidance that the outcome's own must displace." }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.match(skeleton.headerInfo.textContent, /The controller refused the connection\./, "the outcome's headline displaces the framework's");
    assert.match(skeleton.headerInfo.textContent, /Correct the controller's API token in the plugin settings, then retry\./,
      "the outcome's guidance displaces the plugin's configured guidance, which speaks for every failure rather than this one");
    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent, FAILURE.error, "the per-fetch message is still carried along as it always did");

    orchestrator.cleanup();
  });

  test("a sidebar click that reports a failure with copy renders the same three slots", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Controller A answers so the boot lands on a healthy page; controller B reports the decorated failure, so the click path is what renders it.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: (controller) => (controller?.serialNumber === "CTRL-A") ?
        { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub A", serialNumber: "CTRL-A" }], error: "" } : FAILURE
    });

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").click();
    await flush();

    assert.match(skeleton.headerInfo.textContent, /The controller refused the connection\./, "the click path renders the outcome's headline");
    assert.match(skeleton.headerInfo.textContent, /Correct the controller's API token in the plugin settings, then retry\./, "and the outcome's guidance with it");
    assert.equal(skeleton.headerInfo.querySelector("code")?.textContent, FAILURE.error, "and the per-fetch message");

    orchestrator.cleanup();
  });

  test("a failure reporting no copy keeps the framework's headline and the plugin's configured guidance", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // An undecorated reported failure reads the copy table's reported device-list row with the plugin's configured guidance beneath it, the row a hook reaches by
    // returning a controller it could not reach rather than throwing.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [], error: "Controller unreachable." }),
      ui: { controllerFailureGuidance: "Open the controller editor on this page." }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.match(skeleton.headerInfo.textContent, /Unable to retrieve the device list\./, "the framework's device-list headline stands where the outcome named none");
    assert.match(skeleton.headerInfo.textContent, /Open the controller editor on this page\./,
      "and the plugin's configured guidance stands where the outcome named none");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - a click failure and the healthy click that recovers it", () => {

  // Build a two-controller page where the first controller answers (so the boot lands healthy) and the second's answer is a mutable closure variable, so one test can
  // click into a failure and then click back out of it.
  function makeRecoveryHarness() {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    const healthy = { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub B", serialNumber: "CTRL-B" }], error: "" };
    const state = { bResult: { devices: [], error: "Controller unreachable." } };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: (controller) => (controller?.serialNumber === "CTRL-A") ?
        { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub A", serialNumber: "CTRL-A" }], error: "" } : state.bResult,
      ui: { controllerRetryEnableDelayMs: 20, isController: (device) => device.serialNumber?.startsWith("CTRL-") ?? false }
    });

    return {

      healthy,
      orchestrator,
      skeleton,
      state,

      [Symbol.dispose]() {

        orchestrator.cleanup();
        homebridgeGuard[Symbol.dispose]();
      }
    };
  }

  test("a failed controller click renders the error view and takes the option table down with it", async () => {

    using dom = createTestDom();
    using harness = makeRecoveryHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    assert.notEqual(harness.skeleton.configTable.children.length, 0, "precondition: the healthy boot rendered a table");

    harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").click();
    await flush();

    assert.ok(harness.skeleton.headerInfo.querySelector("button.btn-warning"), "the retry affordance renders");
    assert.equal(harness.skeleton.configTable.children.length, 0,
      "the failed controller's options are not offered beneath the error - it never confirmed it could be reached");
  });

  test("a healthy click after the failure reclaims the header, restores the table, and brings the search bars back", async () => {

    using dom = createTestDom();
    using harness = makeRecoveryHarness();

    await harness.orchestrator.show(await openTestSession());
    await flush();

    harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").click();
    await flush();

    assert.ok(harness.skeleton.headerInfo.querySelector("button.btn-warning"), "precondition: the error view owns the header");

    // The same controller now answers. Its clean outcome is the evidence that ends the error, so the header, the table, and the search panel all come back together.
    harness.state.bResult = harness.healthy;
    harness.skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").click();
    await flush();

    assert.ok(harness.skeleton.headerInfo.querySelector("button.btn-warning") === null, "the retry affordance is gone");
    assert.match(harness.skeleton.headerInfo.textContent, /Feature options are applied in prioritized order/,
      "the header view reclaimed #headerInfo with the precedence chain");
    assert.notEqual(harness.skeleton.configTable.children.length, 0, "the option table is back");
    assert.equal([...harness.skeleton.search.children].some((child) => child.classList.contains("d-none")), false, "and the search panel's bars are shown again");
  });
});

describe("webUiFeatureOptions - the nothing-to-list outcome", () => {

  const NOTICE = "This controller has no cameras adopted.";

  const barsHidden = (search) => [...search.children].every((child) => child.classList.contains("d-none"));

  test("a boot whose controller has nothing to list reveals the page with the notice in place of the table", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [], emptyMessage: NOTICE, error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // The reveal is what separates this from a failure: an empty outcome is a success, so the page appears rather than resting on the retry view.
    assert.equal(skeleton.sidebar.style.display, "", "the page is revealed - an empty outcome is a success, not a connection error");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "and never renders the connection-error view");
    assert.equal(skeleton.configTable.querySelector(".fo-devices-notice")?.textContent, NOTICE, "the notice holds the config-table surface");
    assert.ok(skeleton.configTable.querySelector("details[data-category]") === null, "no option row is offered beside it");
    assert.equal(barsHidden(skeleton.search), true, "and the search panel's content is hidden - there is nothing to search");

    orchestrator.cleanup();
  });

  test("a sidebar click onto a controller with nothing to list renders the notice, and clicking back restores the table", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Controller A has a device so the boot lands on a normal page; controller B is reachable with nothing to list.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: (controller) => (controller?.serialNumber === "CTRL-A") ?
        { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub A", serialNumber: "CTRL-A" }], error: "" } :
        { devices: [], emptyMessage: NOTICE, error: "" },
      ui: { isController: (device) => device.serialNumber === "CTRL-A" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.notEqual(skeleton.configTable.children.length, 0, "precondition: the boot rendered a table");

    const ctrlB = skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']");

    ctrlB.click();
    await flush();

    assert.equal(skeleton.configTable.querySelector(".fo-devices-notice")?.textContent, NOTICE, "the notice replaced the table");
    assert.equal(ctrlB.classList.contains("active"), true, "the optimistic controller scope stands, which is the view the notice describes");
    assert.equal(barsHidden(skeleton.search), true, "the search panel's content is hidden with it");

    skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']").click();
    await flush();

    assert.ok(skeleton.configTable.querySelector(".fo-devices-notice") === null, "clicking back to a populated controller clears the notice");
    assert.notEqual(skeleton.configTable.querySelectorAll("details[data-category]").length, 0, "and its table renders");
    assert.equal(barsHidden(skeleton.search), false, "and the search panel returns");

    orchestrator.cleanup();
  });

  test("an empty outcome with no message presents the framework's notice end to end", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // A plugin that says nothing about its empty list gets the framework's own sentence, which is the same surface the row above reaches through the plugin's copy.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.configTable.querySelector(".fo-devices-notice")?.textContent, controllerNoticeCopy({ devicesListed: false }),
      "the framework's no-devices sentence holds the config-table surface");
    assert.ok(skeleton.configTable.querySelector("details[data-category]") === null, "no option row is offered beside it");
    assert.equal(barsHidden(skeleton.search), true, "and the search panel's bars hide with it - there is nothing to search");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - empty-success semantics", () => {

  test("empty-success on the initial show renders the normal empty UI and never shows connection-error", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // A selected controller that legitimately has no devices resolves an empty-success result (empty error). The orchestrator must fall through to the reveal, resting
    // on the controller's own view, never the connection-error short-circuit that a non-empty error would trigger.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [], error: "" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "an empty-success result must never render the connection-error view");
    assert.equal(skeleton.sidebar.style.display, "", "the success path must reveal the regions rather than returning early on the connection-error branch");

    orchestrator.cleanup();
  });

  test("empty-success on a nav controller-click stands the optimistic controller scope and never shows connection-error", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Controller A carries a device so the initial show lands on it; controller B legitimately has none - an empty-success result whose empty error must render the
    // normal empty UI, leaving the optimistic controller scope in place, rather than the connection-error view.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: (controller) => (controller?.serialNumber === "CTRL-A") ?
        { devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub A", serialNumber: "CTRL-A" }], error: "" } :
        { devices: [], error: "" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    const ctrlBLink = skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']");

    ctrlBLink.click();
    await flush();

    assert.equal(ctrlBLink.classList.contains("active"), true, "the optimistic controller scope must stand over an empty-success result");
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "an empty-success result must never render the connection-error view");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - plugin-suppliable controller-failure guidance", () => {

  // Where a user repairs an unreachable controller is plugin topology, so the guidance is the plugin's to write and the framework's default names no place. These
  // tests cover the default, the override reaching every route a hook reports a controller failure on, and its absence from the copy for a plugin that stopped
  // answering at all. The rows for the deadline-bounded awaits below cover a hook that fails on its own, which the override never reaches.
  const PLUGIN_GUIDANCE = "Open the controller editor on this page to correct its address or credentials.";

  const arrange = () => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    return { fake, homebridgeGuard, skeleton };
  };

  test("the framework's neutral default renders when a plugin supplies none, naming no host tab", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [], error: "Connection refused: 192.0.2.1:443" })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.match(skeleton.headerInfo.textContent, /Verify the controller's connection details are correct, then retry\./,
      "the neutral default is what an unconfigured plugin shows");
    assert.doesNotMatch(skeleton.headerInfo.textContent, /Settings tab/, "and it names no host tab, which a consumer may not have");

    orchestrator.cleanup();
  });

  test("a configured guidance renders verbatim on a boot-path device failure", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices: [], error: "Controller unreachable." }),
      ui: { controllerFailureGuidance: PLUGIN_GUIDANCE }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "precondition: the boot failure rendered the connection-error view");
    assert.match(skeleton.headerInfo.textContent, /Open the controller editor on this page/, "the plugin's own guidance is what the boot failure shows");

    orchestrator.cleanup();
  });

  test("a configured guidance renders verbatim on a sidebar click's device failure", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    // Controller A answers so the page renders and its sidebar is clickable; controller B is the unreachable one the click meets.
    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ], error: "" }),
      getDevices: async (controller) => (controller?.serialNumber === "CTRL-A") ?
        { devices: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" } : { devices: [], error: "Controller unreachable." },
      ui: { controllerFailureGuidance: PLUGIN_GUIDANCE }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-B']").click();
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "precondition: the click's failure rendered the connection-error view");
    assert.match(skeleton.headerInfo.textContent, /Open the controller editor on this page/, "a click's failure reads exactly as the boot's does");

    orchestrator.cleanup();
  });

  test("a configured guidance renders verbatim on a reported controller-list failure", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: async () => ({ controllers: [], error: "Connection refused: 192.0.2.1:443" }),
      ui: { controllerFailureGuidance: PLUGIN_GUIDANCE }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.match(skeleton.headerInfo.textContent, /Open the controller editor on this page/, "the controller-list failure takes the plugin's guidance too");
    assert.doesNotMatch(skeleton.headerInfo.textContent, /Verify the controller's connection details/, "and the framework's default gives way to it entirely");

    orchestrator.cleanup();
  });

  test("a deadline expiry keeps the plugin-stopped-responding guidance, which is not controller trouble", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getDevices: () => new Promise(() => {}),
      ui: { controllerFailureGuidance: PLUGIN_GUIDANCE }
    });

    const showPromise = orchestrator.show(await openTestSession());

    await flush();
    t.mock.timers.tick(30001);

    await showPromise;
    await flush();

    assert.match(skeleton.headerInfo.textContent, /Retry once the plugin is responding again\./,
      "a hook that never answered is the plugin's silence, not the controller's");
    assert.doesNotMatch(skeleton.headerInfo.textContent, /Open the controller editor on this page/, "so the plugin's controller guidance stays out of it");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - onOptionsEdited edit hook", () => {

  // The optional onOptionsEdited hook fires after any option mutation has transitioned the store, giving a plugin's own webUI code the moment an edit lands. These
  // tests drive real mutations through the DOM (the only external entry point the harness exposes) and assert the hook's timing and post-transition editedConfig view.

  test("onOptionsEdited fires after an option set and an option cleared, exposing the post-transition editedConfig from inside the callback", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // The hook records the primary entry's options as editedConfig reports them each time it fires. The store applies the reducer before firing the mutation event, so
    // every capture below reflects the post-transition state - the guarantee the hook exists to provide.
    const seenOptions = [];
    const orchestrator = new webUiFeatureOptions({

      onOptionsEdited: () => seenOptions.push([...(orchestrator.editedConfig[0]?.options ?? [])])
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // No mutation has occurred yet, so the hook has not fired - in particular the effect()'s registration-time immediate-run pass (which precedes model:loaded) must
    // not invoke it.
    assert.equal(seenOptions.length, 0, "onOptionsEdited must not fire before the user edits an option");

    // Expand Motion, then toggle Motion.Detect off. At global scope with no upstream entry, disabling a default-on option is an option:set (Disable.Motion.Detect).
    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(seenOptions.length, 1, "onOptionsEdited must fire once after the option:set mutation");
    assert.deepEqual(seenOptions[0], ["Disable.Motion.Detect"], "the callback must see the post-set editedConfig carrying the disable entry");

    // Toggle it back on. Returning to the catalog default clears the override (an option:cleared mutation), so editedConfig loses the entry.
    const recheck = skeleton.configTable.querySelector("[id='Motion.Detect']");

    recheck.checked = true;
    recheck.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(seenOptions.length, 2, "onOptionsEdited must fire again after the option:cleared mutation");
    assert.deepEqual(seenOptions[1], [], "the callback must see the post-clear editedConfig with the disable entry gone");

    orchestrator.cleanup();
  });

  test("onOptionsEdited does not fire before the model loads, nor after the lifecycle signal aborts", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let fireCount = 0;
    const orchestrator = new webUiFeatureOptions({

      onOptionsEdited: () => fireCount++
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // Across the whole show() lifecycle - the effect's immediate-run pass, model:loaded, scope:changed, and the devices dispatches - none is one of the four subscribed
    // mutation events, so the hook has not fired before the model loaded.
    assert.equal(fireCount, 0, "onOptionsEdited must not fire during show() before any option mutation");

    // A live mutation fires it, confirming the wiring works before we tear down.
    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(fireCount, 1, "onOptionsEdited must fire while the page is live");

    // cleanup() aborts the page signal. The hook was registered on that signal (the same one the staging and keyboard effects use), so its store subscription tears
    // down along with the rest of the edit path. Re-driving the same toggle after the abort must not reach it.
    orchestrator.cleanup();

    const afterAbort = skeleton.configTable.querySelector("[id='Motion.Detect']");

    afterAbort.checked = true;
    afterAbort.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(fireCount, 1, "onOptionsEdited must not fire after the lifecycle signal aborts");
  });

  test("a config without onOptionsEdited edits without throwing and still stages", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // No onOptionsEdited supplied: the optional-chained invocation must be a silent no-op, so the edit-and-stage path works exactly as it does for any consumer that
    // omits the hook.
    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;

    assert.doesNotThrow(() => checkbox.dispatchEvent(new Event("change", { bubbles: true })), "a mutation with no hook configured must not throw");

    await settleStaging();

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(lastUpdate?.[0]?.options?.includes("Disable.Motion.Detect"),
      "the edit must still stage to homebridge exactly as before, with no hook configured");

    orchestrator.cleanup();
  });

  test("a mutation a coordinated write holds announces nothing, because it changed no configured option", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let fireCount = 0;
    const orchestrator = new webUiFeatureOptions({

      onOptionsEdited: () => fireCount++
    });

    await orchestrator.show(await openTestSession());
    await flush();

    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    // The composer runs inside the hold, which is the one window where an option mutation reaches the reducer and comes back as the state reference it was
    // handed. Driving the row's own gesture from in here is the page's only synchronous way into that window, since the store is a true private field with no
    // accessor anywhere. The dispatch happens; what does not happen is a change to the configured options, and that is what the hook is about.
    const result = await orchestrator.commitConfig(() => {

      const held = skeleton.configTable.querySelector("[id='Motion.Detect']");

      held.checked = false;
      held.dispatchEvent(new Event("change", { bubbles: true }));

      return { controllers: [] };
    });

    await flush();

    assert.equal(result.kind, "committed", "precondition: the coordinated write ran to completion, so the hold was genuinely taken");
    assert.deepEqual(orchestrator.editedConfig[0]?.options ?? [], [], "precondition: the held gesture wrote nothing, which is what makes it the no-op case");
    assert.equal(fireCount, 0, "a mutation the hold refused changed no configured options, so the edit hook announced nothing");

    orchestrator.cleanup();
  });

  test("a clear against an option nothing is configured under announces nothing, though the dispatch itself is unheld", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Disable.Motion.Detect"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let fireCount = 0;
    let removalCount = 0;
    const orchestrator = new webUiFeatureOptions({

      onListEntriesRemoved: () => removalCount++,
      onOptionsEdited: () => fireCount++
    });

    await orchestrator.show(await openTestSession());
    await flush();

    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    // Checking a row back to its catalog default clears the override, which is a real edit: the disable entry leaves the configuration.
    const restore = skeleton.configTable.querySelector("[id='Motion.Detect']");

    restore.checked = true;
    restore.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(fireCount, 1, "precondition: the clear that actually removed the entry announced itself");
    assert.deepEqual(orchestrator.editedConfig[0]?.options ?? [], [], "precondition: nothing is configured now");

    /* The same gesture on the same row again composes the same clear, and this time it matches nothing: the engine's clear hands back the configured-options
     * array it was given. The reducer still allocates a fresh state object around it, which is exactly what tells this row apart from the held one above - a
     * gate comparing whole states would announce here, where the gate comparing the configured options alone correctly stays quiet.
     */
    const again = skeleton.configTable.querySelector("[id='Motion.Detect']");

    again.checked = true;
    again.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(fireCount, 1, "a clear that matched nothing left the configured options where they were, so the hook announced nothing");
    assert.equal(removalCount, 0, "and the removal hook, computed and fired from inside the same gate, announced nothing either");

    orchestrator.cleanup();
  });

  test("resetting a configuration that is already empty announces nothing", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let fireCount = 0;
    const orchestrator = new webUiFeatureOptions({

      onOptionsEdited: () => fireCount++
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.deepEqual(orchestrator.editedConfig[0]?.options ?? [], [], "precondition: the page starts with nothing configured");

    // The reset gesture as the user performs it: the status bar's reset group opens, then "Reset to Defaults" wipes the configuration. There is nothing to wipe
    // here, so the configured options come out of the reducer as the array they went in as and the hook has nothing to announce.
    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-defaults']").click();
    await settleStaging();

    assert.equal(fireCount, 0, "a reset with nothing configured changed nothing, so the edit hook announced nothing");
    assert.equal(fake.observed.updatedConfigs.length, 0, "and no write reached the host either");

    orchestrator.cleanup();
  });

  test("onOptionsEdited is handed the cycle's signal, the one onLoaded received, live during the call and aborted once cleanup() ends the cycle", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Each call records what it was handed and whether its signal was live at that moment, so the row reads the bag as the hook saw it rather than afterwards.
    const edits = [];
    const loaded = [];
    const orchestrator = new webUiFeatureOptions({

      onLoaded: (...args) => loaded.push(args),
      onOptionsEdited: (...args) => edits.push({ args, live: args[0]?.signal?.aborted === false })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    assert.equal(edits.length, 1, "precondition: the edit was announced once");
    assert.equal(edits[0].args.length, 1, "the hook is handed one options bag");
    assert.equal(edits[0].live, true, "carrying a signal that is live while the hook runs");
    assert.equal(edits[0].args[0].signal, loaded[0]?.[0]?.signal, "and it is the cycle's signal, the very one this cycle's onLoaded was handed");

    orchestrator.cleanup();

    assert.equal(edits[0].args[0].signal.aborted, true, "cleanup() ends the cycle, so the signal the hook kept has aborted");
  });
});

describe("webUiFeatureOptions - onListEntriesRemoved removal hook", () => {

  /* The removal hook answers a question the edit hook cannot: which entries left a list-valued option. It is computed and fired from the SAME handler the edit
   * hook fires from, inside the same changed-reference gate, which is what lets these rows assert both hooks' relative order from one shared array. The catalog
   * below declares two list options so a single reset can produce two records and prove the call is per mutation rather than per option.
   */
  const LIST_FEATURES = {

    categories: [{ description: "Motion Options", name: "Motion" }],

    options: {

      Motion: [

        { default: true, defaultValue: "a,b", description: "Licence plates.", multiple: true, name: "Plates" },
        { default: true, defaultValue: "x,y", description: "Watched zones.", multiple: true, name: "Zones" }
      ]
    }
  };

  // Stand up the page over the list catalog with the supplied configuration, with the Motion category already disclosed so its rows exist. Every row below needs
  // the same five steps, and the hooks each row wants are whatever it passes through.
  const openListPage = async ({ config, ...hooks }) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: config }),
      requestResponses: new Map([[ "/getOptions", LIST_FEATURES ]])
    });

    const homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions(hooks);

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();
    await flush();

    return { fake, homebridgeInstall, orchestrator, skeleton };
  };

  /** The row's list editor, and the click that takes one entry out of it - the same gesture the options view's own rows drive.
   *
   * @returns {Element | null} The named option's value-editor cell, or null when the option carries no row in the table.
   */
  const listEditor = (skeleton, option) => skeleton.configTable.querySelector("[id='row-Motion." + option + "'] .fo-option-value");

  test("a chip removal announces the one entry that left, ahead of the edit notification", async () => {

    using dom = createTestDom();

    const order = [];
    const removals = [];
    const { homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a,b"],
      onListEntriesRemoved: (received) => {

        order.push("removed");
        removals.push(received);
      },
      onOptionsEdited: () => order.push("edited")
    });

    using install = homebridgeInstall;

    listEditor(skeleton, "Plates").querySelectorAll(".fo-list-remove")[0].click();
    await flush();

    assert.deepEqual(order, [ "removed", "edited" ], "the removal hook runs first, so a consumer sees what left before it is told the edit landed");
    assert.equal(removals.length, 1, "one call for the one mutation");
    assert.deepEqual([...removals[0]], [{ entries: ["a"], id: "", option: "Motion.Plates" }], "carrying the entry the chip stood for, at the global scope");

    orchestrator.cleanup();
  });

  test("a reset that empties two lists announces once, carrying both records", async () => {

    using dom = createTestDom();

    const removals = [];
    const { homebridgeInstall, orchestrator } = await openListPage({

      config: [ "Enable.Motion.Plates=a,b", "Enable.Motion.Zones=x,y" ],
      onListEntriesRemoved: (received) => removals.push(received)
    });

    using install = homebridgeInstall;

    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-defaults']").click();
    await flush();

    assert.equal(removals.length, 1, "one call for the one mutation, never one per option and never one per entry");
    assert.deepEqual([...removals[0]], [

      { entries: [ "a", "b" ], id: "", option: "Motion.Plates" },
      { entries: [ "x", "y" ], id: "", option: "Motion.Zones" }
    ], "both options' whole lists, in the catalog's own declaration order");

    orchestrator.cleanup();
  });

  test("a revert announces exactly the entries this session added, then the edit notification", async () => {

    using dom = createTestDom();

    const order = [];
    const removals = [];
    const { homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a"],
      onListEntriesRemoved: (received) => {

        order.push("removed");
        removals.push(received);
      },
      onOptionsEdited: () => order.push("edited")
    });

    using install = homebridgeInstall;

    // Add an entry this session, which is what a revert then has to take back. The added entry is the whole of the revert's removal set: `a` was saved before
    // the session began and survives it.
    const field = listEditor(skeleton, "Plates").querySelector(".fo-list-entry");

    field.value = "z";
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await flush();

    assert.deepEqual(order, ["edited"], "precondition: the addition announced an edit and no removal");

    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();

    document.querySelector("button[data-action='reset-revert']").click();
    await flush();

    assert.deepEqual(order, [ "edited", "removed", "edited" ], "the revert announces the removal first, then its own edit");
    assert.equal(removals.length, 1, "one call for the revert");
    assert.deepEqual([...removals[0]], [{ entries: ["z"], id: "", option: "Motion.Plates" }], "naming the entry this session added and nothing the save held");

    orchestrator.cleanup();
  });

  test("an addition announces an edit and no removal", async () => {

    using dom = createTestDom();

    let fireCount = 0;
    let removalCount = 0;
    const { homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a"],
      onListEntriesRemoved: () => removalCount++,
      onOptionsEdited: () => fireCount++
    });

    using install = homebridgeInstall;

    const field = listEditor(skeleton, "Plates").querySelector(".fo-list-entry");

    field.value = "z";
    field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await flush();

    assert.equal(fireCount, 1, "the addition is an edit");
    assert.equal(removalCount, 0, "and nothing left the list, so the removal hook has nothing to announce");

    orchestrator.cleanup();
  });

  test("a page that never adopted the removal hook still gets its edit notification, exactly once, from the same handler", async () => {

    using dom = createTestDom();

    let fireCount = 0;
    const { homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a,b"],
      onOptionsEdited: () => fireCount++
    });

    using install = homebridgeInstall;

    assert.doesNotThrow(() => listEditor(skeleton, "Plates").querySelectorAll(".fo-list-remove")[0].click(),
      "a removal with no removal hook configured must not throw");

    await flush();

    assert.equal(fireCount, 1, "the edit notification arrives from the same handler that would have computed the removals");
    assert.deepEqual(orchestrator.editedConfig[0]?.options ?? [], ["Enable.Motion.Plates=b"], "and the edit itself landed");

    orchestrator.cleanup();
  });

  test("a commitConfig call made from inside the hook settles without the hook firing again, behind the edit that triggered it", async () => {

    using dom = createTestDom();

    let removalCount = 0;
    let pending = null;
    const { fake, homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a,b"],
      onListEntriesRemoved: () => {

        removalCount++;

        // The plugin's own write, asked for from inside the hook. commitConfig queues its body behind the dispatch that is running, and its own drain waits on
        // the pending stage of this very edit, so the entry just reported removed reaches the host before this patch composes against it.
        pending ??= orchestrator.commitConfig(() => ({ controllers: [{ name: "Hub" }] }));
      }
    });

    using install = homebridgeInstall;

    listEditor(skeleton, "Plates").querySelectorAll(".fo-list-remove")[0].click();
    await flush();

    const result = await pending;

    await settleStaging();

    assert.equal(result.kind, "committed", "the plugin's own write ran to completion");
    assert.equal(removalCount, 1, "and the establishment that followed it dispatched model:loaded, which neither hook subscribes to");

    const writes = fake.observed.updatedConfigs;

    assert.ok(writes.length >= 2, "the edit's own stage and the plugin's write are two separate host calls");
    assert.deepEqual(writes[0][0].options, ["Enable.Motion.Plates=b"], "the edit that triggered the hook reached the host first");
    assert.ok(writes.some((payload) => payload[0].controllers?.length === 1), "and the plugin's patch composed against it afterwards");

    orchestrator.cleanup();
  });

  test("a removal hands the hook its removals first and the cycle's signal second, live during the call and aborted once hide() ends the cycle", async () => {

    using dom = createTestDom();

    const calls = [];
    const { homebridgeInstall, orchestrator, skeleton } = await openListPage({

      config: ["Enable.Motion.Plates=a,b"],
      onListEntriesRemoved: (...args) => calls.push({ args, live: args[1]?.signal?.aborted === false })
    });

    using install = homebridgeInstall;

    listEditor(skeleton, "Plates").querySelectorAll(".fo-list-remove")[0].click();
    await flush();

    assert.equal(calls.length, 1, "precondition: the removal was announced once");
    assert.deepEqual([...calls[0].args[0]], [{ entries: ["a"], id: "", option: "Motion.Plates" }], "the removals keep their place as the first argument");
    assert.equal(calls[0].live, true, "and the second is the bag whose signal is live while the hook runs");

    await orchestrator.hide();

    assert.equal(calls[0].args[1].signal.aborted, true, "hide() ends the cycle once its flush is done, so the signal the hook kept has aborted");
  });
});

describe("webUiFeatureOptions - onOptionsRolledBack rollback hook", () => {

  /* The rollback hook gives a plugin the moment a staged write that failed has put the configured options back to what the host accepted, which no edit hook announces.
   * Each row holds the host write on a gate until the row releases it, so the row can tell a call made while the write is out from one made once its failure
   * has landed, and can tear the page down or revert in between.
   */

  // Open the canonical page with the given hooks over a saved configuration, with every host write held until the row releases it and then refused. The count
  // of writes that reached the host is read through `writes()`, which is how a row knows the stage is past its debounce and out at the host.
  const openRefusingPage = async (hooks = {}) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.75"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });
    const gate = Promise.withResolvers();
    let writes = 0;

    fake.updatePluginConfig = async () => {

      writes++;

      await gate.promise;

      throw new Error("simulated staging refusal");
    };

    const homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions(hooks);

    await orchestrator.show(await openTestSession());
    await flush();

    return { fake, homebridgeInstall, orchestrator, refuse: () => gate.resolve(), saved: [...orchestrator.editedConfig[0].options], skeleton, writes: () => writes };
  };

  // Turn Motion.Detect off, an edit away from the saved configuration, and wait until its stage is out at the host.
  const editAndStage = async ({ skeleton, writes }) => {

    clickCategoryHeader(skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    await waitFor(() => writes() === 1, { message: "the stage did not reach the host write past the debounce" });
  };

  test("a refused staged write calls onOptionsRolledBack once after the rollback, while onOptionsEdited heard the edit alone", async () => {

    using dom = createTestDom();

    let editCount = 0;
    const rollbacks = [];
    const toastsInHook = [];
    const page = await openRefusingPage({

      onOptionsEdited: () => editCount++,
      onOptionsRolledBack: () => {

        rollbacks.push([...(page.orchestrator.editedConfig[0]?.options ?? [])]);
        toastsInHook.push(page.fake.observed.toasts.length);
      }
    });

    using homebridgeInstall = page.homebridgeInstall;

    await editAndStage(page);

    assert.equal(editCount, 1, "precondition: the edit was announced once");
    assert.notDeepEqual(page.orchestrator.editedConfig[0].options, page.saved, "precondition: the edit moved the configuration off the saved one");
    assert.equal(rollbacks.length, 0, "the hook is not called while the write is out, before its failure lands");

    const toastsBefore = page.fake.observed.toasts.length;

    page.refuse();
    await flush();

    assert.equal(rollbacks.length, 1, "the rollback is announced once");
    assert.deepEqual(rollbacks[0], page.saved, "editedConfig read inside the hook answers the restored configuration, so the rollback landed before the call");
    assert.deepEqual(page.orchestrator.editedConfig[0].options, page.saved, "and the configuration rests at the one the host accepted");
    assert.equal(editCount, 1, "the rollback is not an edit, so onOptionsEdited did not fire again");
    assert.deepEqual(toastsInHook, [toastsBefore], "the hook ran inside the failure dispatch, ahead of the drain's toast");
    assert.equal(page.fake.observed.toasts.length, toastsBefore + 1, "the failure is surfaced as it is without the hook");

    page.orchestrator.cleanup();
  });

  test("a Revert to Saved made while the write is out, before any write succeeded, leaves the hook uncalled when that write fails", async (t) => {

    using dom = createTestDom();

    // The failure's dispatch is read through a spy on the store's dispatch, which is how this row knows the refused write reached the rollback rather than being
    // swallowed by the drain.
    const dispatches = t.mock.method(FeatureOptionsStore.prototype, "dispatch");
    let rollbackCount = 0;
    const page = await openRefusingPage({ onOptionsRolledBack: () => rollbackCount++ });

    using homebridgeInstall = page.homebridgeInstall;

    await editAndStage(page);

    // Revert to Saved with the write still out. Nothing has been staged yet, so the revert lands on the staged anchor by reference and the staging effect has
    // nothing new to write.
    document.querySelector("button[data-action='reset-toggle']").click();
    await flush();
    document.querySelector("button[data-action='reset-revert']").click();
    await flush();

    assert.deepEqual(page.orchestrator.editedConfig[0].options, page.saved, "precondition: the revert put the options back at the saved configuration");

    page.refuse();
    await flush();

    const failure = dispatches.mock.calls.find((call) => call.arguments[0]?.type === "staging:failed");

    assert.ok(failure, "precondition: the refused write reached the rollback, since the revert left the drain no newer edit to retry with");
    assert.equal(rollbackCount, 0, "the rollback found the options already at the anchor, so it restored nothing and announced nothing");
    assert.deepEqual(page.orchestrator.editedConfig[0].options, page.saved, "and the configuration rests at the saved one");

    page.orchestrator.cleanup();
  });

  test("a page torn down while its write is out never calls onOptionsRolledBack", async () => {

    using dom = createTestDom();

    let rollbackCount = 0;
    const page = await openRefusingPage({ onOptionsRolledBack: () => rollbackCount++ });

    using homebridgeInstall = page.homebridgeInstall;

    await editAndStage(page);

    page.orchestrator.cleanup();
    page.refuse();
    await flush();

    assert.equal(rollbackCount, 0, "the page signal had aborted when the refusal arrived, so the torn-down page heard nothing");
  });

  test("an option change made inside onOptionsRolledBack is written by the next flush, not by the drain whose failure it heard", async () => {

    using dom = createTestDom();

    let rollbackCount = 0;
    const page = await openRefusingPage({

      onOptionsRolledBack: () => {

        rollbackCount++;

        // The plugin makes its own edit through the page, turning Motion.Detect off again while the drain whose failure this call reports is still finishing. Only
        // the first call edits, so the flush's own refused write rolls back without leaving another edit behind.
        if(rollbackCount === 1) {

          const checkbox = page.skeleton.configTable.querySelector("[id='Motion.Detect']");

          checkbox.checked = false;
          checkbox.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
    });

    using homebridgeInstall = page.homebridgeInstall;

    await editAndStage(page);

    page.refuse();
    await flush();

    assert.equal(rollbackCount, 1, "precondition: the refused write rolled back and called the hook once");
    assert.notDeepEqual(page.orchestrator.editedConfig[0].options, page.saved, "precondition: the hook's edit moved the configuration off the saved one");

    await settleStaging();

    assert.equal(page.writes(), 1, "past the debounce the host has seen only the refused write, so the failed drain ended without staging the hook's edit");

    window.dispatchEvent(new Event("blur"));
    await settleStaging();

    assert.equal(page.writes(), 2, "the window blur's flush wrote the hook's edit, the one write after the refusal");

    page.orchestrator.cleanup();
  });

  test("a config without onOptionsRolledBack rolls back without throwing", async () => {

    using dom = createTestDom();

    const page = await openRefusingPage();

    using homebridgeInstall = page.homebridgeInstall;

    await editAndStage(page);

    const toastsBefore = page.fake.observed.toasts.length;

    page.refuse();
    await flush();

    assert.deepEqual(page.orchestrator.editedConfig[0].options, page.saved, "the rollback restored the configuration the host accepted");
    assert.equal(page.fake.observed.toasts.length, toastsBefore + 1, "and the failure surfaced, with no hook to call");

    page.orchestrator.cleanup();
  });

  test("a rollback during hide()'s flush hands onOptionsRolledBack a live signal, which aborts at the cleanup() hide() ends with", async () => {

    using dom = createTestDom();

    const calls = [];
    const page = await openRefusingPage({ onOptionsRolledBack: (...args) => calls.push({ args, live: args[0]?.signal?.aborted === false }) });

    using homebridgeInstall = page.homebridgeInstall;

    // The edit is left inside the staging debounce, so the write that fails is the one hide()'s own flush drains.
    clickCategoryHeader(page.skeleton.configTable.querySelector("details[data-category='Motion']"));

    const checkbox = page.skeleton.configTable.querySelector("[id='Motion.Detect']");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));

    const hiding = page.orchestrator.hide();

    await waitFor(() => page.writes() === 1, { message: "hide()'s flush did not reach the host write" });

    assert.equal(calls.length, 0, "precondition: nothing has rolled back while the flush's write is out");

    page.refuse();
    await hiding;

    assert.equal(calls.length, 1, "the refused write the flush drained rolled back and called the hook once");
    assert.equal(calls[0].live, true, "handing it a signal that was live while it ran, inside the flush");
    assert.equal(calls[0].args[0].signal.aborted, true, "which has aborted since, at the cleanup() hide() ends with");
  });
});

describe("webUiFeatureOptions.refreshControllers", () => {

  // refreshControllers is the public controller-list refresh entry point: a consumer calls it after an explicit user action that could have changed the controller
  // set, and it re-syncs the session then re-invokes getControllers, dispatching controllers:loaded so the nav sidebar repaints and every fact naming a controller is
  // reconciled against the new list. These tests prove its contract - the re-synced config reaches the hook and a non-empty list transitions the sidebar (resolves
  // true) and reconciles the selection; a null, empty, sync-failure, device-only, or pre-show() call each leaves the store untouched and resolves false; a malformed
  // rename rejects. A list that brings the first controller to a loaded page with none moves the page onto it, a populated page is reconciled and never moved, and
  // a sync failure never tears the working view down as show() does.

  test("re-syncs the config, re-invokes getControllers, and repaints the sidebar with the new list (resolves true)", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig({ options: ["Enable.Audio.Volume.50"] }),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // getControllers captures the config it is handed on each call and returns the current controllersToReturn, so the test can prove the refresh saw the re-synced
    // platform and can grow the list between the initial show() and the refresh.
    const seenPlatforms = [];
    let controllersToReturn = [{ name: "Hub A", serialNumber: "CTRL-A" }];
    const orchestrator = new webUiFeatureOptions({

      getControllers: ({ config }) => {

        seenPlatforms.push(config);

        return { controllers: controllersToReturn, error: "" };
      }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // The initial sidebar carries the single controller from show().
    assert.ok(skeleton.controllersContainer.querySelector("[data-navigation='controller'][data-device-serial='CTRL-A']"),
      "show() must render the initial controller");
    assert.equal(skeleton.controllersContainer.querySelectorAll("[data-navigation='controller']").length, 1,
      "the initial sidebar carries exactly one controller");

    // Simulate a Settings-tab edit landing while the page is live, and grow the controller list. Reassign fake.config to a NEW array (an in-place mutation would be
    // vacuous, since session.platform aliases the previously-read reference).
    fake.config = makePluginConfig({ options: ["Disable.Motion.Detect"] });
    controllersToReturn = [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ];

    const result = await orchestrator.refreshControllers();

    await flush();

    // The refresh re-synced before reading controllers: the platform the hook saw on its refresh call carries the externally edited options.
    assert.deepEqual(seenPlatforms.at(-1).options, ["Disable.Motion.Detect"], "refreshControllers must re-sync so getControllers sees the current config");

    // The sidebar repainted to the new two-controller list, and the call reported success.
    assert.equal(result, true, "a non-empty refreshed list must resolve true");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "the newly added controller must render after the refresh");
    assert.equal(skeleton.controllersContainer.querySelectorAll("[data-navigation='controller']").length, 2,
      "the sidebar must reflect the refreshed two-controller list");

    orchestrator.cleanup();
  });

  test("a null controllers field is off-contract and rejects rather than passing as an empty result", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let controllersToReturn = [{ name: "Hub A", serialNumber: "CTRL-A" }];
    const orchestrator = new webUiFeatureOptions({ getControllers: () => ({ controllers: controllersToReturn, error: "" }) });

    await orchestrator.show(await openTestSession());
    await flush();

    // The contract says `controllers` is an array, so null is a wrong-shaped result and not a spelling of "none". The way a hook reports no controllers is an empty
    // array, which the sibling test below covers; conflating the two would let a hook that failed to build its list read as a plugin with nothing configured.
    controllersToReturn = null;

    await assert.rejects(() => orchestrator.refreshControllers(), TypeError);

    await flush();

    assert.equal(skeleton.controllersContainer.querySelectorAll("[data-navigation='controller']").length, 1,
      "the store is untouched: the original controller still renders");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the rejected refresh leaves the original controller standing");

    orchestrator.cleanup();
  });

  test("an empty resolved list leaves the sidebar untouched and resolves false", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let controllersToReturn = [{ name: "Hub A", serialNumber: "CTRL-A" }];
    const orchestrator = new webUiFeatureOptions({ getControllers: () => ({ controllers: controllersToReturn, error: "" }) });

    await orchestrator.show(await openTestSession());
    await flush();

    // An empty answer over a populated page is the one a discovering plugin gives for a moment, so it bypasses the store rather than repainting an empty sidebar.
    controllersToReturn = [];

    const result = await orchestrator.refreshControllers();

    await flush();

    assert.equal(result, false, "an empty refreshed list must resolve false");
    assert.equal(skeleton.controllersContainer.querySelectorAll("[data-navigation='controller']").length, 1,
      "the store is untouched: the original controller still renders after an empty refresh");

    orchestrator.cleanup();
  });

  test("a config re-sync failure leaves the view untouched and resolves false with no connection-error dispatch", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const seenPlatforms = [];
    const orchestrator = new webUiFeatureOptions({

      getControllers: ({ config }) => {

        seenPlatforms.push(config);

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    const seenBefore = seenPlatforms.length;

    // Fail the next config read: the host dropped the connection between the render and the refresh.
    fake.getPluginConfig = async () => { throw new Error("host read failed"); };

    const result = await orchestrator.refreshControllers();

    await flush();

    assert.equal(result, false, "a re-sync failure must resolve false");

    // The sync threw before getControllers ran, so the hook was not re-invoked - the failure short-circuits at the sync boundary.
    assert.equal(seenPlatforms.length, seenBefore, "a re-sync failure short-circuits before getControllers is invoked");

    // The working view was left intact: no connection-error frame (the deliberate divergence from show()), and the sidebar still carries the controller.
    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null,
      "a refresh re-sync failure must not tear the view down into the connection-error frame");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the sidebar controller must survive a failed refresh sync");

    orchestrator.cleanup();
  });

  test("a device-only plugin (no getControllers hook) resolves false as a no-op", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // No getControllers supplied: device-only mode has no controllers to refresh.
    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const result = await orchestrator.refreshControllers();

    assert.equal(result, false, "a device-only refresh has no controllers to load and must resolve false");

    orchestrator.cleanup();
  });

  test("a call before the first show() resolves false without throwing (the pre-store window)", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    }));

    // The guard covers a refresh dispatched before the first show() established the session and store. getControllers must never be reached on this path.
    let invoked = false;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        invoked = true;

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      }
    });

    // A throw here would fail the test outright, so a plain await proves the "without throwing" half alongside the false-resolution half.
    const result = await orchestrator.refreshControllers();

    assert.equal(result, false, "the pre-store window must resolve false");
    assert.equal(invoked, false, "the guard must short-circuit before invoking getControllers");

    orchestrator.cleanup();
  });

  test("a list that no longer holds the selected controller returns the selection to global and takes its devices off the sidebar (resolves true)", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let controllersToReturn = [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ];
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: controllersToReturn, error: "" }),
      getDevices: (controller) => ({

        devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Cam", name: "Front Door", serialNumber: controller.serialNumber + "-CAM" }],
        error: ""
      })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(readActiveSerial(skeleton.controllersContainer), "CTRL-A", "precondition: the boot selected controller A");
    assert.ok(skeleton.devicesContainer.querySelector("[data-device-serial='CTRL-A-CAM']"), "precondition: and its devices are listed");

    // The plugin removed controller A through its own affordance and declares no rename, so the refreshed list reads as exactly that: a departure.
    controllersToReturn = [{ name: "Hub B", serialNumber: "CTRL-B" }];

    assert.equal(await orchestrator.refreshControllers(), true, "a non-empty list still transitions the sidebar");

    await flush();

    assert.equal(skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true,
      "the selection fell back to global rather than naming a controller no row carries");
    assert.ok(skeleton.devicesContainer.querySelector("[data-device-serial='CTRL-A-CAM']") === null, "and the departed controller's devices left the sidebar with it");

    orchestrator.cleanup();
  });

  test("a malformed rename rejects with a TypeError before anything else happens, the pre-store window included", async (t) => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let calls = 0;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        calls += 1;

        return { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      }
    });

    // A page that has never been shown answers a well-formed refresh with false, so a rejection here can only be the shape check.
    await assert.rejects(() => orchestrator.refreshControllers({ rename: null }), TypeError);

    await orchestrator.show(await openTestSession());
    await flush();

    const callsBefore = calls;

    for(const rename of [ null, "CTRL-B", [], { to: "CTRL-B" }, { from: 1, to: "CTRL-B" } ]) {

      // A subtest per shape names the shape in a failure's report, and the sequential await keeps each rejection attributable to the shape that caused it.
      // eslint-disable-next-line no-await-in-loop
      await t.test("a rename shaped " + JSON.stringify(rename) + " is a bug in the call itself", async () => {

        await assert.rejects(() => orchestrator.refreshControllers({ rename }), TypeError);
      });
    }

    assert.equal(calls, callsBefore, "the refusal comes before the hook is asked for anything");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.refreshControllers - a list that brings the first controller", () => {

  const HUB_A = { name: "Hub A", serialNumber: "CTRL-A" };
  const HUB_B = { name: "Hub B", serialNumber: "CTRL-B" };

  const noticeIn = (skeleton) => skeleton.controllersContainer.querySelector(".fo-controllers-notice");

  // The host's configuration reads so far, counted from the fake's ordered call log.
  const configReads = (page) => page.fake.observed.calls.filter((call) => call === "getPluginConfig").length;

  /* A controller-based page whose plugin answers with whatever `listing` holds, so a row changes what the next controller fetch answers by assigning to it. Its
   * controller hook counts its calls and defers to `hooks.onControllers`, and its device hook answers a controller with the controller's own row and a camera
   * beneath it, records every controller it is asked about, and defers to `hooks.onDevices`. A deferral is where a row holds that call open or answers it
   * another way. `plugin` adds options of the plugin's own on top.
   */
  const arrangeEmptyPage = ({ options = [], plugin = {} } = {}) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig({ options }), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    const hooks = { controllerCalls: 0, deviceCalls: [], onControllers: null, onDevices: null };
    const listing = { controllers: [], emptyMessage: undefined };
    const state = { loaded: 0 };
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        hooks.controllerCalls += 1;

        const answer = { controllers: listing.controllers, emptyMessage: listing.emptyMessage, error: "" };

        return hooks.onControllers ? hooks.onControllers({ answer, call: hooks.controllerCalls }) : answer;
      },
      getDevices: (controller) => {

        hooks.deviceCalls.push(controller?.serialNumber ?? null);

        const answer = { devices: controller ? [ { name: controller.name, serialNumber: controller.serialNumber },
          { name: "Front Door", serialNumber: controller.serialNumber + "-CAM" } ] : [], error: "" };

        return hooks.onDevices ? hooks.onDevices({ answer, controller }) : answer;
      },
      onLoaded: () => { state.loaded += 1; },
      ui: { isController: (device) => !device.serialNumber.endsWith("-CAM") },
      ...plugin
    });

    return { fake, homebridgeGuard, hooks, listing, orchestrator, skeleton, state };
  };

  /* Start the page's first boot and hold it at its catalog read, the last await before its model load. By the time this resolves the boot has answered its own
   * list, begun the device fetch for the controller it chose, and waits with no model loaded. The catalog is read once per page, so only a first boot can be
   * held here, and the catalog's own deadline fails a read held past it, so a row answers `catalog` promptly.
   */
  const holdBootAtCatalog = async (page) => {

    const catalog = Promise.withResolvers();
    let catalogAsked = false;

    page.fake.request = (path) => {

      if(path !== "/getOptions") {

        return Promise.resolve(null);
      }

      catalogAsked = true;

      return catalog.promise;
    };

    const showPromise = page.orchestrator.show(await openTestSession());

    await waitFor(() => catalogAsked && bootAffordanceIn(), { message: "the boot must be waiting on its catalog read" });
    await flush();

    return { catalog, showPromise };
  };

  test("moves a loaded page onto the first arriving controller, loads its devices, and gains the header's controller step (resolves true)", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    await page.orchestrator.show(await openTestSession());
    await flush();

    assert.ok(noticeIn(page.skeleton), "precondition: the page loaded on an empty list");
    assert.doesNotMatch(page.skeleton.headerInfo.textContent, /Controller options/, "precondition: and its header names no controller level");

    page.listing.controllers = [ HUB_A, HUB_B ];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");

    await flush();

    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "the first arriving controller's devices are fetched, and no fetch ever named a null controller");
    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "the selection moved onto the first controller");
    assert.equal(readActiveSerial(page.skeleton.devicesContainer), "CTRL-A", "and continued onto the controller's own row once its devices landed");
    assert.ok(noticeIn(page.skeleton) === null, "the notice left with the empty list");
    assert.match(page.skeleton.headerInfo.textContent, /Controller options/, "and the header gained its controller step");

    page.orchestrator.cleanup();
  });

  test("a takeover standing across the move keeps its node and its hold on the content area", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    await page.orchestrator.show(await openTestSession());
    await flush();

    // The plugin's add-a-controller card, open over the page while the controller it adds arrives.
    const card = document.createElement("div");
    const handle = page.orchestrator.takeover(card);

    page.listing.controllers = [HUB_A];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");

    await flush();

    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "the page moved onto the controller underneath the card");
    assert.equal(handle.signal.aborted, false, "the move is the page's own rather than a user's, so the plugin keeps the area");
    assert.ok(card.isConnected, "its node stands where the plugin put it");
    assert.equal(isRegionVisible("optionsContainer"), false, "and the main-content regions stay stepped aside for it");

    page.orchestrator.cleanup();
  });

  test("an option edit staged before the move is written as it would be on a user's click", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    await page.orchestrator.show(await openTestSession());
    await flush();

    page.skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const motionCheckbox = page.skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

    motionCheckbox.checked = false;
    motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

    assert.equal(page.fake.observed.updatedConfigs.length, 0, "precondition: the global edit is staged inside the debounce window and not yet written");

    page.listing.controllers = [HUB_A];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");

    await settleStaging();

    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "the page moved onto the controller");
    assert.ok(page.fake.observed.updatedConfigs.at(-1)?.[0]?.options.includes("Disable.Motion.Detect"), "and the edit staged before the move reached the host");

    page.orchestrator.cleanup();
  });

  test("a value typed into a focused option is committed before the move re-renders the table out from under it", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage({ options: ["Enable.Audio.Volume=50"] });

    using homebridgeInstall = page.homebridgeGuard;

    await page.orchestrator.show(await openTestSession());
    await flush();

    page.skeleton.configTable.querySelector("details[data-category='Audio'] summary").click();

    const valueInput = page.skeleton.configTable.querySelector("[id='row-Audio.Volume'] input.fo-option-value");

    assert.ok(valueInput, "precondition: the value option renders its own input at global scope");

    // The user is typing when the controller arrives: the input has fired no change, so only the page's own commit of the focused control can keep the value.
    valueInput.focus();
    valueInput.value = "75";
    page.listing.controllers = [HUB_A];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");

    await settleStaging();

    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "the page moved onto the controller");
    assert.ok(page.fake.observed.updatedConfigs.at(-1)?.[0]?.options.includes("Enable.Audio.Volume=75"), "and the typed value was committed and written");

    page.orchestrator.cleanup();
  });

  test("a refresh on a populated page at global scope reconciles the list and leaves the selection where the user put it", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    page.listing.controllers = [HUB_A];

    await page.orchestrator.show(await openTestSession());
    await flush();

    page.skeleton.controllersContainer.querySelector("[data-navigation='global']").click();

    await flush();

    const fetchesBefore = page.hooks.deviceCalls.length;

    page.listing.controllers = [ HUB_A, HUB_B ];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");

    await flush();

    assert.equal(page.skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true,
      "a user who chose Global Options stays there");
    assert.equal(page.hooks.deviceCalls.length, fetchesBefore, "and nothing is fetched on their behalf");

    page.orchestrator.cleanup();
  });

  test("a refresh called while the boot waits on its catalog calls no hook until the model loads, then moves the page onto the first arriving controller", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the catalog read, so the boot has answered its own empty list and is waiting with no model loaded when the refresh arrives.
    const boot = await holdBootAtCatalog(page);

    page.listing.controllers = [HUB_A];

    const readsBefore = configReads(page);
    const refresh = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");
    assert.equal(page.hooks.controllerCalls, 1, "and the plugin's controllers hook has been called once, by the boot");
    assert.equal(configReads(page), readsBefore, "and the refresh has read no configuration since it was called");

    boot.catalog.resolve(FEATURES);

    await boot.showPromise;

    assert.equal(await refresh, true, "the refresh's list lands once the model has loaded");

    await flush();

    assert.equal(page.state.loaded, 1, "the boot finished on its own answer");
    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "and the refresh then fetched the first arriving controller's devices");
    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "so the page stands on that controller");
    assert.ok(noticeIn(page.skeleton) === null, "with the empty list's notice gone");

    page.orchestrator.cleanup();
  });

  test("a refresh inside the boot window that adds a controller lands the longer list after the model load, and the boot's selection stays", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the catalog read, so the boot has landed on its own controller and is waiting with no model loaded when the refresh arrives.
    page.listing.controllers = [HUB_A];

    const boot = await holdBootAtCatalog(page);

    page.listing.controllers = [ HUB_A, HUB_B ];

    const refresh = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

    boot.catalog.resolve(FEATURES);

    assert.equal(await refresh, true, "the longer list lands once the model has loaded");

    await boot.showPromise;
    await flush();

    assert.ok(page.skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "the sidebar lists the controller the refresh added");
    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "and the boot's selection stays where it landed");
    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "with no fetch beyond the boot's own");

    page.orchestrator.cleanup();
  });

  test("a refresh inside the boot window whose list drops the boot's controller leaves the page on global options over the new list", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the catalog read and the boot's device fetch, so the refresh's list arrives while the boot's fetch for its own controller is still out.
    const held = [];

    page.listing.controllers = [HUB_A];
    page.hooks.onDevices = ({ answer }) => new Promise((resolve) => held.push(() => resolve(answer)));

    const boot = await holdBootAtCatalog(page);

    assert.equal(held.length, 1, "precondition: the boot began its controller's device fetch");

    page.listing.controllers = [HUB_B];

    const refresh = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

    boot.catalog.resolve(FEATURES);

    assert.equal(await refresh, true, "the new list lands once the model has loaded");

    held[0]();

    await boot.showPromise;
    await flush();

    assert.equal(page.skeleton.controllersContainer.querySelector("[data-navigation='global']").classList.contains("active"), true,
      "the boot's selection falls back to global options, as it does on a loaded page");
    assert.ok(page.skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "over the new list");
    assert.ok(page.skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']") === null, "which does not list the boot's controller");
    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "and nothing moves the page onto the new list's first controller");

    page.orchestrator.cleanup();
  });

  test("a refresh inside the boot window that renames the boot's controller carries the selection to the new key and refetches under it", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the catalog read, so the boot has landed on its own controller and is waiting with no model loaded when the renaming refresh arrives.
    page.listing.controllers = [HUB_A];

    const boot = await holdBootAtCatalog(page);

    page.listing.controllers = [{ name: "Hub A", serialNumber: "CTRL-A9" }];

    const refresh = page.orchestrator.refreshControllers({ rename: { from: "CTRL-A", to: "CTRL-A9" } });

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

    boot.catalog.resolve(FEATURES);

    assert.equal(await refresh, true, "the renamed list lands once the model has loaded");

    await boot.showPromise;
    await flush();

    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A9", "the boot's selection is carried to the controller's new key");
    assert.deepEqual(page.hooks.deviceCalls, [ "CTRL-A", "CTRL-A9" ], "and its devices are refetched under that key after the boot's own fetch");

    page.orchestrator.cleanup();
  });

  // The answers a refresh reports as no change, each given by the refresh's own hook after the boot's fetch answered a controller.
  const NO_CHANGE_ANSWERS = [

    { answer: { controllers: [], error: "" }, kind: "an empty list" },
    { answer: { controllers: [], error: "Controller list unreachable." }, kind: "an error" }
  ];

  for(const { answer, kind } of NO_CHANGE_ANSWERS) {

    test("a refresh inside the boot window whose hook answers " + kind + " waits like any other, then reports no change", async () => {

      using dom = createTestDom();

      const page = arrangeEmptyPage();

      using homebridgeInstall = page.homebridgeGuard;

      // Hold the catalog read, so the boot has landed on its own controller and is waiting with no model loaded when the refresh arrives.
      page.listing.controllers = [HUB_A];

      const boot = await holdBootAtCatalog(page);

      page.hooks.onControllers = () => answer;

      const refresh = page.orchestrator.refreshControllers();

      assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out, before its hook could say what it has");
      assert.equal(page.hooks.controllerCalls, 1, "having called no hook of its own");

      boot.catalog.resolve(FEATURES);

      assert.equal(await refresh, false, "once the model has loaded, it reports that it changed nothing");

      await boot.showPromise;
      await flush();

      assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "and the page stands on the boot's own list and selection");

      page.orchestrator.cleanup();
    });
  }

  /* Each await ahead of the boot's model load, held open so a refresh is called while the boot waits there, then failed. `hold` starts the boot and answers once
   * it waits at that await, with the failure's trigger and the boot's own promise, and `headline` is what the error frame the failure leaves says.
   */
  const BOOT_FAILURES = [

    {

      headline: /Unable to read the plugin configuration/,

      // The boot's config read, held through the fake host: the next read is the boot's own, and every read after it answers as the host does.
      hold: async (page) => {

        const session = await openTestSession();
        const hostRead = page.fake.getPluginConfig;
        const read = Promise.withResolvers();
        let asked = false;

        page.fake.getPluginConfig = () => {

          asked = true;
          page.fake.getPluginConfig = hostRead;

          return read.promise;
        };

        const showPromise = page.orchestrator.show(session);

        await waitFor(() => asked && bootAffordanceIn(), { message: "the boot must be waiting on its config read" });

        return { fail: () => read.reject(new Error("The host did not answer the configuration read.")), showPromise };
      },
      site: "config read"
    },
    {

      headline: /The plugin failed while retrieving the controller list/,

      // The boot's controllers hook, held on its first call: every later call, the refresh's among them, answers from the listing.
      hold: async (page) => {

        const fetch = Promise.withResolvers();

        page.hooks.onControllers = ({ answer, call }) => (call === 1) ? fetch.promise : answer;

        const showPromise = page.orchestrator.show(await openTestSession());

        await waitFor(() => (page.hooks.controllerCalls === 1) && bootAffordanceIn(), { message: "the boot must be waiting on its controllers hook" });

        return { fail: () => fetch.reject(new Error("The controller list is unreachable.")), showPromise };
      },
      site: "controllers hook"
    },
    {

      headline: /Unable to load the feature options/,

      // The boot's catalog read, the page's first.
      hold: async (page) => {

        const boot = await holdBootAtCatalog(page);

        return { fail: () => boot.catalog.reject(new Error("The options route failed.")), showPromise: boot.showPromise };
      },
      site: "catalog read"
    }
  ];

  for(const { headline, hold, site } of BOOT_FAILURES) {

    test("a refresh waiting on a boot that fails at its " + site + " is released by the failure and lands its list beneath the error frame", async (t) => {

      using dom = createTestDom();

      const page = arrangeEmptyPage();

      using homebridgeInstall = page.homebridgeGuard;

      // The sidebar of a page whose model never loaded lists no controller, so the list the refresh lands is read from the store its dispatch reached.
      const dispatches = t.mock.method(FeatureOptionsStore.prototype, "dispatch");
      const boot = await hold(page);

      page.listing.controllers = [HUB_A];

      const refresh = page.orchestrator.refreshControllers();

      assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

      boot.fail();

      // The answer is read while the failed cycle is still the live one, ahead of any teardown, because a teardown's abort would release the refresh as well.
      assert.equal(await refresh, true, "the failure released the refresh, and with its own read and hook answering, its list lands");
      assert.deepEqual(arrivedSerials(dispatches), ["CTRL-A"], "the page's store lists the refresh's controller");

      await boot.showPromise;
      await flush();

      assert.match(page.skeleton.headerInfo.textContent, headline, "and the error frame the boot left stands over it");

      page.orchestrator.cleanup();
    });
  }

  test("a refresh waiting on a cycle that a new show() supersedes answers false and reads nothing", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    page.listing.controllers = [HUB_A];

    const boot = await holdBootAtCatalog(page);

    // A plugin's own show() will supersede the cycle the refresh waits on. Its session is opened before the refresh is called, so the count taken here covers
    // the refresh's whole life, and every read in it is the page's own.
    const session = await openTestSession();
    const readsBefore = configReads(page);
    const refresh = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

    const next = page.orchestrator.show(session);

    assert.equal(await refresh, false, "the superseded refresh answers false");

    // The next boot waits on the same catalog read, the page's one read of it.
    boot.catalog.resolve(FEATURES);

    await Promise.all([ boot.showPromise, next ]);
    await flush();

    assert.equal(configReads(page) - readsBefore, 1, "the one config read since the refresh was called is the next boot's own, so the refresh read nothing");
    assert.equal(page.hooks.controllerCalls, 2, "and called no hook: every call was a boot's own");

    page.orchestrator.cleanup();
  });

  test("a refresh called in the window of a boot that superseded another waits for that boot's model load, and its list stands after it", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold each boot at its controllers hook, since the catalog is read once per page: the first boot's call is never answered, and the successor's is
    // answered when the row releases it.
    const held = [];

    page.listing.controllers = [HUB_A];
    page.hooks.onControllers = ({ answer, call }) => (call > 2) ? answer : new Promise((resolve) => held.push(() => resolve(answer)));

    const first = page.orchestrator.show(await openTestSession());

    await waitFor(() => held.length === 1, { message: "the first boot must reach its controllers hook" });

    // A plugin's own show() supersedes the first boot ahead of its model load, and the refresh is called only once the superseded boot has run its way out.
    const second = page.orchestrator.show(await openTestSession());

    await first;
    await waitFor(() => held.length === 2, { message: "the successor's boot must reach its controllers hook" });

    page.listing.controllers = [ HUB_A, HUB_B ];

    const refresh = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits on the successor's decision, which the superseded boot's exit left alone");
    assert.equal(page.hooks.controllerCalls, 2, "and has called no hook while the successor is out: every call so far was a boot's own");

    held[1]();

    // The answer is read while the successor's cycle is still the live one, ahead of any teardown, because a teardown's abort would release the refresh as well.
    assert.equal(await refresh, true, "the refresh lands once the successor's model has loaded");

    await second;
    await flush();

    assert.ok(page.skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "the refresh's list stands after the successor's load");
    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "with the successor's own selection kept");

    page.orchestrator.cleanup();
  });

  test("refreshes waiting on one model decision each call the plugin's hook after it, and the later hook call's list is the one that stands", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the catalog read, so the boot has answered its own empty list and is waiting with no model loaded when the refreshes arrive.
    const boot = await holdBootAtCatalog(page);

    // The first hook call after the boot's answers one controller and every call after it answers two, so the list that stands tells which hook call's answer
    // landed last.
    page.hooks.onControllers = ({ answer, call }) => ({ ...answer, controllers: (call === 2) ? [HUB_A] : [ HUB_A, HUB_B ] });

    const first = page.orchestrator.refreshControllers();
    const second = page.orchestrator.refreshControllers();

    assert.equal(await stillPending(first), true, "the earlier refresh waits while the boot is out");
    assert.equal(await stillPending(second), true, "and so does the later one");
    assert.equal(page.hooks.controllerCalls, 1, "neither has called the hook");

    boot.catalog.resolve(FEATURES);

    await Promise.all([ first, second, boot.showPromise ]);
    await flush();

    assert.equal(page.hooks.controllerCalls, 3, "once the model has loaded, each refresh called the hook");
    assert.ok(page.skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "and the later hook call's list is the one the sidebar shows");
    assert.equal(readActiveSerial(page.skeleton.controllersContainer), "CTRL-A", "and the page moved onto the first controller, whichever refresh brought it");
    assert.deepEqual(page.hooks.deviceCalls, ["CTRL-A"], "fetching its devices once");

    page.orchestrator.cleanup();
  });

  test("a refresh awaited from onLoaded returns while the boot's device fetch is still out", async () => {

    using dom = createTestDom();

    const answers = [];
    const page = arrangeEmptyPage({ plugin: { onLoaded: async () => { answers.push(await page.orchestrator.refreshControllers()); } } });

    using homebridgeInstall = page.homebridgeGuard;

    // Hold the boot's device fetch, the await its boot settles after the model load and onLoaded, so the boot is still out when the refresh answers.
    const held = [];

    page.listing.controllers = [HUB_A];
    page.hooks.onDevices = ({ answer }) => new Promise((resolve) => held.push(() => resolve(answer)));

    const showPromise = page.orchestrator.show(await openTestSession());

    await waitFor(() => answers.length === 1, { message: "the refresh awaited from onLoaded must return" });

    assert.equal(answers[0], true, "it returns, because the decision settled before onLoaded ran");
    assert.equal(held.length, 1, "precondition: the boot's device fetch was issued");
    assert.ok(bootAffordanceIn(), "and the boot is still waiting on it");

    held[0]();

    await showPromise;
    await flush();

    page.orchestrator.cleanup();
  });

  test("a page superseded while the move's device fetch is out discards that fetch's outcome", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage();

    using homebridgeInstall = page.homebridgeGuard;

    await page.orchestrator.show(await openTestSession());
    await flush();

    // Hold every device fetch, so the row decides when the move's outcome and the next cycle's own outcome land, and in which order.
    const held = [];

    page.hooks.onDevices = ({ answer }) => new Promise((resolve) => held.push({ answer, resolve }));
    page.listing.controllers = [HUB_A];

    assert.equal(await page.orchestrator.refreshControllers(), true, "the arriving list lands");
    assert.equal(held.length, 1, "precondition: the move's device fetch is out");

    // A plugin's own show() supersedes the cycle, and its boot lands on the same controller with a fetch of its own.
    const showing = page.orchestrator.show(await openTestSession());

    await waitFor(() => held.length === 2, { message: "the next cycle's boot must fire its own device fetch" });

    // The superseded move's outcome lands first, carrying a list the live page must never show, and the live cycle's own lands after it.
    held[0].resolve({ devices: [{ name: "Stale Door", serialNumber: "STALE-CAM" }], error: "" });

    await flush();

    held[1].resolve(held[1].answer);

    await showing;
    await flush();

    assert.ok(page.skeleton.devicesContainer.querySelector("[data-device-serial='STALE-CAM']") === null, "the superseded cycle's outcome lands nowhere");
    assert.ok(page.skeleton.devicesContainer.querySelector("[data-device-serial='CTRL-A-CAM']"), "and the live cycle shows its own");

    page.orchestrator.cleanup();
  });

  test("a re-entry over an empty list comes up the way the first boot did, with the sentence its own boot answered", async () => {

    using dom = createTestDom();

    const page = arrangeEmptyPage({ plugin: { sidebar: { refresh: { onRefresh: async () => {} } } } });

    using homebridgeInstall = page.homebridgeGuard;

    page.listing.emptyMessage = "Discovery is still running.";

    await page.orchestrator.show(await openTestSession());
    await flush();

    assert.equal(noticeIn(page.skeleton)?.textContent, "Discovery is still running.", "precondition: the first boot shows the plugin's own sentence");

    // The plugin's next answer carries no sentence, and the refresh action docked on the empty list's heading is what re-enters the page.
    page.listing.emptyMessage = undefined;
    page.skeleton.controllersContainer.querySelector("h6.nav-header button.fo-action").click();

    await waitFor(() => page.state.loaded === 2, { message: "the re-entered boot must finish" });
    await flush();

    assert.equal(noticeIn(page.skeleton)?.textContent, CONTROLLERS_EMPTY_NOTICE, "the re-entered page reads its own boot's answer, never the one it replaced");
    assert.deepEqual(page.hooks.deviceCalls, [], "and neither boot asked the device hook about a controller that does not exist");

    page.orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions.refreshControllers - an edit being staged", () => {

  const HUB_A = { name: "Hub A", serialNumber: "CTRL-A" };
  const HUB_B = { name: "Hub B", serialNumber: "CTRL-B" };
  const BOOT_DEADLINE_MS = 30000;
  const TEARDOWN_FLUSH_CAP_MS = 2000;

  /* A controller-based page whose hook answers the controllers its injected configuration holds, so the configuration a refresh hands it is readable from the
   * answer. Every row reads order from `log`, which this page keeps itself: the fake host records its own calls but never the plugin's hooks, so the host's reads
   * and writes and the controller hook each append their name here as they are called. `hooks.seen` holds the options each controller call was handed, and
   * `hooks.onControllers` and `onLoaded` are where a row holds a call open or acts inside the load.
   */
  const arrange = ({ onLoaded = undefined } = {}) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: [{ controllers: [HUB_A], name: "TestPlugin", options: [], platform: "TestPlugin" }],
      requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);
    const log = [];
    const read = fake.getPluginConfig;
    const write = fake.updatePluginConfig;

    fake.getPluginConfig = (...args) => {

      log.push("getPluginConfig");

      return read(...args);
    };

    fake.updatePluginConfig = (...args) => {

      log.push("updatePluginConfig");

      return write(...args);
    };

    seedBootstrapProbeShim();

    const hooks = { onControllers: null, seen: [] };
    const orchestrator = new webUiFeatureOptions({

      getControllers: ({ config: platform }) => {

        log.push("getControllers");
        hooks.seen.push([...platform.options]);

        const answer = { controllers: platform.controllers, error: "" };

        return hooks.onControllers ? hooks.onControllers({ answer, call: hooks.seen.length }) : answer;
      },
      getDevices: (controller) => ({ devices: controller ? [ { name: controller.name, serialNumber: controller.serialNumber },
        { name: "Front Door", serialNumber: controller.serialNumber + "-CAM" } ] : [], error: "" }),
      onLoaded: () => onLoaded?.(),
      ui: { isController: (device) => !device.serialNumber.endsWith("-CAM") }
    });

    return { fake, homebridgeGuard, hooks, log, orchestrator, skeleton };
  };

  // Toggle a catalog option at the scope the page is on, which stages it: the staging effect's debounce starts, and no write goes out until it ends or a flush
  // cuts it short.
  const edit = (page, category, name, checked) => {

    clickCategoryHeader(page.skeleton.configTable.querySelector("details[data-category='" + category + "']"));

    const checkbox = page.skeleton.configTable.querySelector("[id='" + category + "." + name + "']");

    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
  };

  /* Hold the host's configuration writes open after the fake has recorded them, so the host already holds what each write carries while the page waits on its
   * answer. `count` bounds how many are held, so the writes past it settle on their own; `hang` holds them forever, for the rows whose write never answers.
   */
  const holdWrites = (page, { count = Infinity, hang = false } = {}) => {

    const settlers = [];
    const original = page.fake.updatePluginConfig;
    let taken = 0;

    page.fake.updatePluginConfig = async (next) => {

      await original(next);

      if(taken >= count) {

        return;
      }

      taken += 1;

      return new Promise((resolve, reject) => hang || settlers.push({ reject, resolve }));
    };

    return { fail: (error) => settlers.shift().reject(error), get pending() {

      return settlers.length;
    }, release: () => settlers.shift().resolve() };
  };

  const sidebarCount = (page) => page.skeleton.controllersContainer.querySelectorAll("[data-navigation='controller']").length;

  // A page booted and settled, with its boot's own host calls and hook call cleared from the log so a row reads only what follows.
  const bootedPage = async (options) => {

    const page = arrange(options);

    await page.orchestrator.show(await openTestSession());
    await flush();
    page.log.length = 0;

    return page;
  };

  test("a refresh inside an edit's debounce writes the edit before it reads the configuration and asks the hook", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    edit(page, "Motion", "Detect", false);

    assert.equal(await page.orchestrator.refreshControllers(), true, "the refresh lands its list");
    assert.deepEqual(page.log, [ "updatePluginConfig", "getPluginConfig", "getControllers" ], "the edit's write came first, then the read and the hook");
    assert.deepEqual(page.hooks.seen.at(-1), ["Disable.Motion.Detect.CTRL-A"], "and the hook was handed a configuration carrying the edit");

    page.orchestrator.cleanup();
  });

  test("a refresh made while the staged write is held at the host asks the hook only once the write resolves, then applies its list", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    const writes = holdWrites(page);

    edit(page, "Motion", "Detect", false);
    await waitFor(() => writes.pending === 1, { message: "the staged write must be out and held" });

    page.hooks.onControllers = ({ answer }) => ({ ...answer, controllers: [ HUB_A, HUB_B ] });

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    assert.deepEqual(page.log, ["updatePluginConfig"], "nothing is read and the hook is not asked while the write is held");

    writes.release();

    assert.equal(await refreshing, true, "the list built after the write is not dropped by it");
    assert.deepEqual(page.log, [ "updatePluginConfig", "getPluginConfig", "getControllers" ], "the read and the hook followed the write");
    await flush();
    assert.equal(sidebarCount(page), 2, "and the sidebar shows the refreshed list");

    page.orchestrator.cleanup();
  });

  test("a refresh after back-to-back edits, the later one unwritten, hands the hook both", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    const writes = holdWrites(page, { count: 1 });

    edit(page, "Motion", "Detect", false);
    await waitFor(() => writes.pending === 1, { message: "the staged write must be out and held" });
    edit(page, "Audio", "Volume", true);

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    writes.release();

    assert.equal(await refreshing, true, "the refresh lands its list");
    assert.deepEqual(page.hooks.seen.at(-1)?.toSorted(), [ "Disable.Motion.Detect.CTRL-A", "Enable.Audio.Volume.CTRL-A=50" ], "the hook saw both edits");

    page.orchestrator.cleanup();
  });

  test("a refresh whose staged write the host refuses goes on against what the host holds, and the rollback raises one error toast", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    const writes = holdWrites(page);

    edit(page, "Motion", "Detect", false);
    await waitFor(() => writes.pending === 1, { message: "the staged write must be out and held" });

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    page.fake.config = [{ controllers: [HUB_A], name: "TestPlugin", options: [], platform: "TestPlugin" }];
    writes.fail(new Error("host refused the write"));

    assert.equal(await refreshing, true, "a non-empty list still lands, as on any other call");
    await flush();
    assert.deepEqual(page.hooks.seen.at(-1), [], "the hook was handed the configuration the host holds, without the refused edit");
    assert.equal(page.fake.observed.toasts.filter((toast) => toast.variant === "error").length, 1, "the drain's own toast reports the rollback, once");

    page.orchestrator.cleanup();
  });

  test("a refresh whose staged write never settles is released false by the deadline, having asked no hook", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    holdWrites(page, { hang: true });
    edit(page, "Motion", "Detect", false);

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    t.mock.timers.tick(BOOT_DEADLINE_MS + 1);

    assert.equal(await refreshing, false, "the deadline releases the wait");
    assert.ok(!page.log.includes("getControllers"), "and the hook was never asked");

    page.orchestrator.cleanup();
  });

  test("a refresh whose staged write never settles is released false by a superseding show, having asked no hook", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    holdWrites(page, { hang: true });
    edit(page, "Motion", "Detect", false);

    const refreshing = page.orchestrator.refreshControllers();
    let answer;

    void refreshing.then((value) => { answer = value; });
    await flush();

    // The superseding show's teardown races its own flush of the same drain against its cap, so the old cycle ends just past that cap and well short of the
    // refresh's deadline: the release this row reads is the cycle's end.
    void page.orchestrator.show(await openTestSession());
    await flush();
    t.mock.timers.tick(TEARDOWN_FLUSH_CAP_MS + 1);
    await flush();

    assert.equal(answer, false, "the cycle's end released the refresh before its deadline");
    assert.equal(page.log.filter((call) => call === "getControllers").length, 1, "and the only hook call since is the new boot's own");

    page.orchestrator.cleanup();
  });

  test("two refreshes waiting on one drain share one write, and the later list stands", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    const writes = holdWrites(page);

    edit(page, "Motion", "Detect", false);
    await waitFor(() => writes.pending === 1, { message: "the staged write must be out and held" });

    const first = page.orchestrator.refreshControllers();

    page.hooks.onControllers = ({ answer }) => ({ ...answer, controllers: [ HUB_A, HUB_B ] });

    const second = page.orchestrator.refreshControllers();

    await flush();
    writes.release();
    await Promise.all([ first, second ]);
    await flush();

    assert.equal(page.log.filter((call) => call === "updatePluginConfig").length, 1, "one write went out for both");
    assert.equal(sidebarCount(page), 2, "and the later list is the one the sidebar shows");

    page.orchestrator.cleanup();
  });

  test("a refresh on a clean store makes only its read and its hook call", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    assert.equal(await page.orchestrator.refreshControllers(), true, "the refresh lands its list");
    assert.deepEqual(page.log, [ "getPluginConfig", "getControllers" ], "no write, and today's order");

    page.orchestrator.cleanup();
  });

  test("a refresh made in the boot window, before the handle exists, still writes an edit made inside the load ahead of its hook", async () => {

    using dom = createTestDom();

    const page = arrange({ onLoaded: () => edit(page, "Motion", "Detect", false) });

    using homebridgeInstall = page.homebridgeGuard;

    const session = await openTestSession();

    // Hold the boot's own configuration read, ahead of the point where the boot registers the staging effect, so the refresh starts while no handle exists.
    const bootRead = Promise.withResolvers();
    const read = page.fake.getPluginConfig;

    page.fake.getPluginConfig = () => {

      page.fake.getPluginConfig = read;

      return bootRead.promise.then(() => read());
    };

    const showPromise = page.orchestrator.show(session);

    await flush();

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    bootRead.resolve();
    await showPromise;

    assert.equal(await refreshing, true, "the refresh lands its list after the load");

    const refreshLog = page.log.slice(page.log.indexOf("getControllers") + 1);

    assert.deepEqual(refreshLog, [ "updatePluginConfig", "getPluginConfig", "getControllers" ], "the edit made inside the load was written before the refresh's hook");
    assert.deepEqual(page.hooks.seen.at(-1), ["Disable.Motion.Detect"], "and the hook was handed it, at the global scope the load starts on");

    page.orchestrator.cleanup();
  });

  test("an edit made while the refresh's hook is answering replaces the entry, and that refresh resolves false", async () => {

    using dom = createTestDom();

    const page = await bootedPage();

    using homebridgeInstall = page.homebridgeGuard;

    const answered = Promise.withResolvers();

    page.hooks.onControllers = ({ answer }) => answered.promise.then(() => answer);

    const refreshing = page.orchestrator.refreshControllers();

    await flush();
    edit(page, "Motion", "Detect", false);
    await waitFor(() => page.log.includes("updatePluginConfig"), { message: "the edit's write must reach the host" });
    await flush();
    answered.resolve();

    assert.equal(await refreshing, false, "the list read for the entry the write replaced is dropped; the caller's next call waits for the edit");

    page.orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - status panel selection", () => {

  test("the constructor accepts infoPanel alone, statusPanel alone, or neither, and rejects both together", () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    assert.ok(new webUiFeatureOptions(), "neither panel configured constructs");
    assert.ok(new webUiFeatureOptions({ infoPanel: () => {} }), "infoPanel alone constructs");
    assert.ok(new webUiFeatureOptions({ statusPanel: {} }), "statusPanel alone constructs");
    assert.throws(() => new webUiFeatureOptions({ infoPanel: () => {}, statusPanel: {} }), TypeError);
  });

  test("the public statusPanel field is null before show() and stays null when no statusPanel is configured", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    assert.equal(orchestrator.statusPanel, null, "the field starts null");

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(orchestrator.statusPanel, null, "the field stays null when no statusPanel is configured - the deviceInfo path mounted instead");

    orchestrator.cleanup();
  });

  test("a configured statusPanel mounts the live status view on the device-stats region and stores its handle on the public field", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      getDevices: () => ({ devices: [{ firmwareRevision: "1.2.3", manufacturer: "Acme", model: "C100", name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      statusPanel: { placeholderRows: [{ id: "door", label: "Door", sizer: "Stopped (100%)" }] },
      ui: { isController: (device) => device.serialNumber === "CTRL-1" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    // The status-panel variant grid renders on the device-stats region in place of the default device-info grid.
    assert.ok(skeleton.deviceStatsContainer.querySelector(".device-stats-grid.fo-status-grid"), "the status-panel variant grid mounted on the device-stats region");
    assert.match(skeleton.deviceStatsContainer.textContent, /Status/, "the component-owned Status cell rendered");
    assert.equal(typeof orchestrator.statusPanel?.resetStaleGuards, "function", "the public statusPanel field carries the mount handle");

    orchestrator.cleanup();
  });
});

// Ancestor-aware visibility: a region counts as revealed only when its own inline display is cleared to "" AND no ancestor up to the #pageFeatureOptions boundary carries
// an inline display:none. The reveal mechanism under test toggles inline styles, so walking inline display up the tree is the honest check in this DOM - a region whose
// own display is cleared is still invisible if the sidebar or header wrapping it stays hidden.
function isRegionVisible(id) {

  const element = document.getElementById(id);

  if(!element || (element.style.display !== "")) {

    return false;
  }

  const boundary = document.getElementById("pageFeatureOptions");

  for(let ancestor = element.parentElement; ancestor && (ancestor !== boundary); ancestor = ancestor.parentElement) {

    if(ancestor.style.display === "none") {

      return false;
    }
  }

  return true;
}

describe("webUiFeatureOptions - global-only construction contracts", () => {

  test("globalOnly alone constructs, and each device-facing hook alongside it throws a TypeError", () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    // globalOnly alone constructs - and with NO getDevices supplied. This is the distinguishing negative: it proves the guard tests supplied-ness (getDevices !==
    // undefined), not the device-only default the #config assembly later applies.
    assert.ok(new webUiFeatureOptions({ globalOnly: true }), "globalOnly with no getDevices supplied constructs");

    // Each device- or controller-facing hook contradicts globalOnly and throws at construction.
    assert.throws(() => new webUiFeatureOptions({ getControllers: () => ({ controllers: [], error: "" }), globalOnly: true }), TypeError);
    assert.throws(() => new webUiFeatureOptions({ getDevices: () => ({ devices: [], error: "" }), globalOnly: true }), TypeError);
    assert.throws(() => new webUiFeatureOptions({ globalOnly: true, statusPanel: {} }), TypeError);

    // The pre-existing infoPanel + statusPanel contradiction still throws through the guard table.
    assert.throws(() => new webUiFeatureOptions({ infoPanel: () => {}, statusPanel: {} }), TypeError);
  });
});

describe("webUiFeatureOptions - global-only boot flow", () => {

  test("show() renders the reduced page without any device fetch, nav or header mount, or sidebar and header reveal", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Count device fetches. In global-only mode the default hook is the only possible fetcher, so a zero call count proves no device fetch ran.
    let getCachedCount = 0;

    fake.getCachedAccessories = async () => {

      getCachedCount += 1;

      return [];
    };

    // A supplied infoPanel records every argument it is handed, so the test can assert both the bag's contents and that the hook is called with exactly one.
    const infoPanelCalls = [];
    const infoPanel = (...args) => { infoPanelCalls.push(args); };

    // Spy console.warn via the test runner's mock so the compliant layout can assert zero misnesting diagnostics; the mock records every call and is restored below.
    const warnMock = mock.method(console, "warn", () => {});

    const orchestrator = new webUiFeatureOptions({ globalOnly: true, infoPanel });
    const session = await openTestSession();

    let showThrew = false;

    try {

      await orchestrator.show(session);
      await flush();
    } catch {

      showThrew = true;
    } finally {

      warnMock.mock.restore();
    }

    // (h) show() resolving without throwing is the runtime proof of A4's no-non-global-scope half: the reducer's scope guard throws on any non-global scope dispatch, so
    // a clean boot means none fired.
    assert.equal(showThrew, false, "show() resolved without throwing - a non-global scope dispatch during boot would have thrown at the reducer");

    // (a) No device fetch ran.
    assert.equal(getCachedCount, 0, "global-only mode never fetches devices - getCachedAccessories was not called");

    // (b) The nav containers stay empty - the nav view never mounted.
    assert.equal(skeleton.controllersContainer.children.length, 0, "the controllers container stays empty - the nav view never mounted");
    assert.equal(skeleton.devicesContainer.children.length, 0, "the devices container stays empty - the nav view never mounted");

    // (c) #headerInfo is hidden and empty - the header view never mounted and the orchestrator reclaimed the container.
    assert.equal(skeleton.headerInfo.style.display, "none", "#headerInfo stays hidden in global-only mode");
    assert.equal(skeleton.headerInfo.children.length, 0, "#headerInfo is emptied by the orchestrator's reclaim");

    // (d) #sidebar is hidden.
    assert.equal(skeleton.sidebar.style.display, "none", "#sidebar stays hidden in global-only mode");

    // (e) The reduced content set is revealed, each ancestor-aware visible.
    assert.ok(isRegionVisible("deviceStatsContainer"), "deviceStatsContainer is revealed and visible");
    assert.ok(isRegionVisible("optionsContainer"), "optionsContainer is revealed and visible");
    assert.ok(isRegionVisible("search"), "search is revealed and visible");

    // (f) The options table rendered from model:loaded alone, without any devices:loaded.
    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "the options table rendered at global scope without any device fetch");

    // (g) The infoPanel was invoked with a single options bag carrying an undefined device, the device-stats root, and the mount's lifecycle signal.
    assert.ok(infoPanelCalls.length > 0, "the supplied infoPanel was invoked");

    const [ bag, ...extraArgs ] = infoPanelCalls.at(-1);

    assert.deepEqual(extraArgs, [], "the hook receives exactly one argument - the bag is the whole contract, with nothing trailing it");
    assert.deepEqual(Object.keys(bag).toSorted(), [ "device", "panel", "signal" ], "the bag carries exactly device, panel, and signal");
    assert.equal(bag.device, undefined, "the infoPanel receives an undefined device in global-only mode");
    assert.ok(bag.panel === skeleton.deviceStatsContainer, "the infoPanel receives the device-stats root");
    assert.ok(bag.signal instanceof AbortSignal, "the infoPanel receives the mount's lifecycle signal");
    assert.equal(bag.signal.aborted, false, "which is live while the mount is");

    // The compliant sibling layout produces no misnesting warnings.
    const misnestWarnings = warnMock.mock.calls.filter((call) => String(call.arguments[0]).includes("content region"));

    assert.equal(misnestWarnings.length, 0, "a compliant sibling layout produces no misnesting warnings");

    orchestrator.cleanup();

    assert.equal(bag.signal.aborted, true, "the bag's signal aborts when the mount is torn down, so a hook that scoped anything to it is released");
  });

  test("a failed config sync renders the connection-error view, and a successful retry clears and re-hides #headerInfo", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({ globalOnly: true, ui: { controllerRetryEnableDelayMs: 20 } });
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    // Fail the next config read so the re-show routes into the connection-error view - which renders into #headerInfo and reveals it, in every mode.
    fake.getPluginConfig = async () => { throw new Error("host read failed"); };

    await orchestrator.show(session);
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "the connection-error view renders its retry button into #headerInfo in global-only mode");
    assert.equal(skeleton.headerInfo.style.display, "", "the connection-error view reveals #headerInfo when it renders the error");

    // Restore the config read, wait for the retry button to arm, then click it. The retry re-enters the page through the boot, which syncs successfully and runs the
    // global-only success path - clearing #headerInfo and leaving it hidden, since the header view never mounts to reclaim it.
    fake.getPluginConfig = async () => fake.config;

    const retryButton = await waitFor(() => {

      const btn = skeleton.headerInfo.querySelector("button.btn-warning");

      return (btn && !btn.disabled) ? btn : null;
    }, { message: "the retry button to arm", timeout: 500 });

    retryButton.click();

    // The stale error block clears only at the global-only reclaim, which runs after the retry's model:loaded and theme await, so waiting for the button to disappear is
    // the honest signal that the recovery cycle completed.
    await waitFor(() => !skeleton.headerInfo.querySelector("button.btn-warning"), { message: "the retry to clear the stale error block", timeout: 1000 });
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning") === null, "no dead retry button survives the recovery");
    assert.equal(skeleton.headerInfo.children.length, 0, "#headerInfo is emptied by the orchestrator's reclaim after recovery");
    assert.equal(skeleton.headerInfo.style.display, "none", "#headerInfo is hidden again after the successful global-only retry");
    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "the recovered global-only page rendered the options table");

    orchestrator.cleanup();
  });

  test("an abort delivered after model:loaded but before the reveal leaves every region hidden", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    /* Gate the theming registration so the boot blocks between the model:loaded dispatch and the global-only reveal. The reveal sits after the existing post-theme
     * signal check, so delivering the abort in this window and then releasing the gate lands it exactly where the check catches it - failing both a build that
     * placed the reveal above the check and one that hoisted it before the theme await entirely. The gate is the wiring's own promise, memo-faithful the way the
     * page orchestrator holds it: every call hands back the same one.
     */
    const lighting = Promise.withResolvers();
    const orchestrator = new webUiFeatureOptions({ globalOnly: true }, { registerTheming: () => lighting.promise });
    const session = await openTestSession();
    const showPromise = orchestrator.show(session);

    // Drive the boot until model:loaded has rendered the options table - proof the boot passed model:loaded and is now blocked on the theme await.
    await waitFor(() => document.getElementById("configTable").querySelector("details[data-category]"),
      { message: "model:loaded to render the options table before the abort" });

    // Abort in the targeted window (after model:loaded, before the reveal), then release the theme gate so the post-theme signal check runs and returns.
    orchestrator.cleanup();
    lighting.resolve();

    await showPromise;
    await flush();

    assert.equal(isRegionVisible("deviceStatsContainer"), false, "deviceStatsContainer stays hidden when the abort lands before the reveal");
    assert.equal(isRegionVisible("optionsContainer"), false, "optionsContainer stays hidden when the abort lands before the reveal");
    assert.equal(isRegionVisible("search"), false, "search stays hidden when the abort lands before the reveal");
  });

  test("re-entry re-establishes the full global-only contract on every cycle", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    let getCachedCount = 0;

    fake.getCachedAccessories = async () => {

      getCachedCount += 1;

      return [];
    };

    const orchestrator = new webUiFeatureOptions({ globalOnly: true });
    const session = await openTestSession();

    const assertContract = (cycle) => {

      assert.ok(isRegionVisible("deviceStatsContainer"), cycle + ": deviceStatsContainer is revealed");
      assert.ok(isRegionVisible("optionsContainer"), cycle + ": optionsContainer is revealed");
      assert.ok(isRegionVisible("search"), cycle + ": search is revealed");
      assert.equal(skeleton.headerInfo.style.display, "none", cycle + ": #headerInfo stays hidden");
      assert.equal(skeleton.sidebar.style.display, "none", cycle + ": #sidebar stays hidden");
      assert.equal(skeleton.controllersContainer.children.length, 0, cycle + ": the controllers container stays empty");
      assert.equal(skeleton.devicesContainer.children.length, 0, cycle + ": the devices container stays empty");
    };

    await orchestrator.show(session);
    await flush();
    assertContract("first cycle");

    await orchestrator.hide();

    await orchestrator.show(session);
    await flush();
    assertContract("second cycle");

    assert.equal(getCachedCount, 0, "no device fetch ran across either global-only cycle");

    orchestrator.cleanup();
  });

  test("a content region misnested under the sidebar produces a named console warning", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom({ misnestDeviceStats: true });

    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // Capture console.warn via the test runner's mock so the misnesting diagnostic can be observed; the mock is restored regardless of outcome.
    const warnMock = mock.method(console, "warn", () => {});

    const orchestrator = new webUiFeatureOptions({ globalOnly: true });

    try {

      await orchestrator.show(await openTestSession());
      await flush();
    } finally {

      warnMock.mock.restore();
    }

    // The reveal walked deviceStatsContainer's ancestors, found the hidden #sidebar wrapping it, and warned by name.
    const misnestWarnings = warnMock.mock.calls.filter((call) => {

      const message = String(call.arguments[0]);

      return message.includes("deviceStatsContainer") && message.includes("content region");
    });

    assert.equal(misnestWarnings.length, 1, "exactly one misnesting warning naming deviceStatsContainer is emitted for the misnested layout");
    assert.equal(isRegionVisible("deviceStatsContainer"), false, "the misnested deviceStatsContainer stays invisible under the hidden sidebar");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - deadline-bounded page awaits", () => {

  // The bound every page await carries, mirrored from the orchestrator so a test can advance the mock clock exactly past it.
  const BOOT_DEADLINE_MS = 30000;

  // A host call that never answers - the dead-relay shape the whole layer exists for.
  const hangingCall = () => new Promise(() => {});

  // Stand up the page skeleton, the fake bridge, and an opened session in one step, since every test in this block needs the same three. The session is opened BEFORE
  // any stall is installed, because the launch-time open is webUi's concern rather than this orchestrator's.
  const arrange = async ({ config = makePluginConfig(), features = FEATURES } = {}) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config, requestResponses: new Map([[ "/getOptions", features ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    return { fake, homebridgeGuard, session: await openTestSession(), skeleton };
  };

  // The connection-error view's rendered text, or null when the page is not showing one.
  const failureTextIn = (skeleton) => skeleton.headerInfo.querySelector("button.btn-warning") ? skeleton.headerInfo.textContent : null;

  // True once the full options page has rendered - one category disclosure per configured category.
  const isFullyRendered = (skeleton) => skeleton.configTable.querySelectorAll("details[data-category]").length === FEATURES.categories.length;

  // Drive a show() whose await stalls: start it, let it reach the stalled await, advance past the deadline, and let the expiry settle.
  const expireDeadline = async (t, showPromise) => {

    await flush();
    t.mock.timers.tick(BOOT_DEADLINE_MS + 1);
    await showPromise;
    await flush();
  };

  test("a stalled config read expires into the connection-error view with the sync-expiry copy, and a retry after the host heals renders the page", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { fake, homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const healthyRead = fake.getPluginConfig;

    fake.getPluginConfig = hangingCall;

    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });

    await expireDeadline(t, orchestrator.show(session));

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "the expiry must render the connection-error view rather than strand a blank frame");
    assert.match(failure, /The Homebridge server stopped responding\./, "the sync site's EXPIRY copy renders, not its generic read-failure copy");
    assert.match(failure, /Retry once the Homebridge server is reachable again\./, "the site's guidance renders with it");

    // Heal the host and take the retry the view offered: the page must come up whole.
    fake.getPluginConfig = healthyRead;
    t.mock.timers.tick(50);
    await flush();

    skeleton.headerInfo.querySelector("button.btn-warning").click();
    await waitFor(() => isFullyRendered(skeleton), { message: "the retry after the host healed must render the full page" });

    assert.equal(failureTextIn(skeleton), null, "the healed retry leaves no connection-error behind");

    orchestrator.cleanup();
  });

  test("a stalled /getOptions read expires into the connection-error view with the features-expiry copy", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { fake, homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    fake.request = (path) => (path === "/getOptions") ? hangingCall() : Promise.resolve(null);

    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });

    await expireDeadline(t, orchestrator.show(session));

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "the expiry must render the connection-error view");
    assert.match(failure, /The plugin stopped responding while loading the feature options\./, "the features site's own expiry copy renders");

    orchestrator.cleanup();
  });

  test("a stalled getControllers hook expires into the connection-error view with the controllers-expiry copy", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({ getControllers: hangingCall, ui: { controllerRetryEnableDelayMs: 20 } });

    await expireDeadline(t, orchestrator.show(session));

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "the expiry must render the connection-error view");
    assert.match(failure, /The plugin stopped responding while retrieving the controller list\./, "the controllers site's own expiry copy renders");

    orchestrator.cleanup();
  });

  test("a stalled getDevices hook expires into the connection-error view with the devices-expiry copy, distinguishable from a controller failure", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({ getDevices: hangingCall, ui: { controllerRetryEnableDelayMs: 20 } });

    await expireDeadline(t, orchestrator.show(session));

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "the expiry must render the connection-error view");
    assert.match(failure, /The plugin stopped responding while retrieving the device list\./, "the devices site's own expiry copy renders");
    assert.doesNotMatch(failure, /Unable to retrieve the device list\./, "a devices expiry must never masquerade as the devices failure wording");
    assert.doesNotMatch(failure, /The plugin failed while retrieving the device list\./, "nor as the wording for a plugin that failed on its own");

    orchestrator.cleanup();
  });

  test("a stalled theme read is NOT fatal, and a later cycle never re-eats the deadline for it", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    /* One memoized registration whose lighting-mode read never answers, exactly as the page orchestrator holds it: the same promise on every call. That identity
     * is what makes the second half of this row mean anything - a fresh promise per cycle would hand each cycle its own fresh chance and prove nothing about the
     * once-per-instance wait.
     */
    const stalledTheming = hangingCall();
    let registrations = 0;
    const registerTheming = () => {

      registrations += 1;

      return stalledTheming;
    };

    const warnings = [];

    // console is the transport the code under test reports a subscriber failure on, so the spy has to speak the same channel.
    // eslint-disable-next-line no-console
    const realWarn = console.warn;

    // eslint-disable-next-line no-console
    console.warn = (...args) => warnings.push(args);

    const orchestrator = new webUiFeatureOptions({}, { registerTheming });

    try {

      await expireDeadline(t, orchestrator.show(session));

      assert.ok(isFullyRendered(skeleton), "a cosmetic read that never answered must not cost the page");
      assert.equal(failureTextIn(skeleton), null, "the theme's failure must not land the user on the retry view");
      assert.equal(warnings.length, 1, "the theme failure is reported exactly once");
      assert.match(warnings[0][0], /^The theme could not read the Homebridge lighting mode/, "the warning is a complete sentence naming what happened");

      // The other half. The read is still hung, so a cycle that awaited it again would stall for another full deadline and warn a second time. It does neither:
      // this instance spent its one bounded wait on the first cycle, and no clock advance is needed for this show() to complete.
      await orchestrator.show(session);
      await flush();

      assert.ok(isFullyRendered(skeleton), "the second cycle rendered whole");
      assert.equal(warnings.length, 1, "and produced no second warning - it never entered the wait at all");
      assert.equal(registrations, 2, "though it did ask for the registration again, which the memo answers with no new work");
    } finally {

      // eslint-disable-next-line no-console
      console.warn = realWarn;
    }

    orchestrator.cleanup();
  });

  test("a REJECTING controllers hook lands the connection-error view without the deadline elapsing", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => Promise.reject(new Error("the controller hook blew up")),
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    // No clock advance at all: a genuine rejection is a genuine rejection, and the bound has nothing to do with it.
    await orchestrator.show(session);
    await flush();

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "a rejecting hook renders the connection-error view");
    assert.match(failure, /The plugin failed while retrieving the controller list\./, "the controllers site's plugin-failure copy renders, not its expiry copy");
    assert.match(failure, /Retry, and if it keeps failing, restart Homebridge and check its log for the reason\./, "with the plugin-failure guidance");
    assert.match(failure, /the controller hook blew up/, "the thrown message reaches the view");

    orchestrator.cleanup();
  });

  test("a controllers hook that THROWS synchronously lands the connection-error view with the plugin-failure copy", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // A hook written without async throws out of the call itself rather than rejecting. The page reads that throw as the rejection it would have been, so show()
    // completes on the retry view rather than rejecting to its caller, and the plugin's configured controller guidance stays off it as it does for any rejection.
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        throw new Error("the controller hook threw");
      },
      ui: { controllerFailureGuidance: "Open the controller editor on this page.", controllerRetryEnableDelayMs: 20 }
    });

    await orchestrator.show(session);
    await flush();

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "a throwing hook renders the connection-error view");
    assert.match(failure, /The plugin failed while retrieving the controller list\./, "under the controllers site's plugin-failure headline");
    assert.match(failure, /Retry, and if it keeps failing, restart Homebridge and check its log for the reason\./, "with the plugin-failure guidance");
    assert.doesNotMatch(failure, /Open the controller editor on this page/, "which the configured controller guidance never replaces");
    assert.match(failure, /the controller hook threw/, "and the thrown message reaches the view");

    orchestrator.cleanup();
  });

  test("a REJECTING /getOptions read lands the connection-error view without the deadline elapsing", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { fake, homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    fake.request = (path) => (path === "/getOptions") ? Promise.reject(new Error("the options route failed")) : Promise.resolve(null);

    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });

    await orchestrator.show(session);
    await flush();

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "a rejecting read renders the connection-error view");
    assert.match(failure, /Unable to load the feature options\./, "the features site's FAILURE copy renders, not its expiry copy");
    assert.match(failure, /the options route failed/, "the thrown message reaches the view");

    orchestrator.cleanup();
  });

  test("a REJECTING getDevices hook lands the connection-error view without the deadline elapsing", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getDevices: () => Promise.reject(new Error("the device hook blew up")),
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    await orchestrator.show(session);
    await flush();

    const failure = failureTextIn(skeleton);

    assert.ok(failure, "a rejecting hook renders the connection-error view");
    assert.match(failure, /The plugin failed while retrieving the device list\./, "the devices site's plugin-failure copy renders, not its expiry copy");
    assert.match(failure, /Retry, and if it keeps failing, restart Homebridge and check its log for the reason\./, "with the plugin-failure guidance");
    assert.match(failure, /the device hook blew up/, "the thrown message reaches the view");

    orchestrator.cleanup();
  });

  test("a getDevices hook that rejects while the catalog is still loading raises no unhandled rejection, and its failure renders once the model loads", async () => {

    /* The boot fires the device fetch before it awaits the feature catalog and settles it only once the model has loaded, so a hook that rejects inside that window
     * leaves a rejected promise with nothing attached to it until the settle begins. The request phase marks the fetch handled when it fires it, and the reading of
     * that is indirect by nature: node:test fails a test whose turn produced an unhandled rejection, so the runner's own listener is this row's assertion.
     */
    using dom = createTestDom();

    const { fake, homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The catalog read this row releases by hand, and a device hook that counts its calls so the row knows the rejection landed while the catalog was still out.
    const catalog = Promise.withResolvers();
    let deviceCalls = 0;

    fake.request = (path) => (path === "/getOptions") ? catalog.promise : Promise.resolve(null);

    const orchestrator = new webUiFeatureOptions({

      getDevices: () => {

        deviceCalls += 1;

        return Promise.reject(new Error("the device hook blew up"));
      },
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    const showPromise = orchestrator.show(session);

    // A full macrotask turn with the device fetch rejected and the boot still parked on the catalog - the turn an unhandled rejection would be reported on.
    await flushImmediate();

    assert.equal(deviceCalls, 1, "precondition: the boot fired the device fetch before the catalog answered");

    catalog.resolve(FEATURES);
    await showPromise;
    await flush();

    assert.match(failureTextIn(skeleton), /the device hook blew up/, "the rejection renders once the model has loaded");

    orchestrator.cleanup();
  });

  test("a SLOW-but-successful controllers hook, advanced short of the deadline, renders the full page", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getControllers: () => new Promise((resolve) => setTimeout(() => resolve({ controllers: [{ name: "Hub", serialNumber: "CTRL-1" }], error: "" }), 10000)),
      getDevices: () => ({ devices: [{ firmwareRevision: "1.0", manufacturer: "Acme", model: "Hub", name: "Hub", serialNumber: "CTRL-1" }], error: "" }),
      ui: { isController: (device) => device.serialNumber === "CTRL-1" }
    });

    const showPromise = orchestrator.show(session);

    await flush();

    // Ten seconds is slow for a controller probe and still well inside the bound, so the page must come up whole rather than false-tripping.
    t.mock.timers.tick(10000);
    await showPromise;
    await flush();

    assert.ok(isFullyRendered(skeleton), "a slow-but-alive controller probe renders the full page");
    assert.equal(failureTextIn(skeleton), null, "a slow-but-alive probe must never false-trip the retry view");

    orchestrator.cleanup();
  });

  test("a SLOW-but-successful devices hook, advanced short of the deadline, renders the full page", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({

      getDevices: () => new Promise((resolve) => setTimeout(() => resolve({ devices: [], error: "" }), 10000))
    });

    const showPromise = orchestrator.show(session);

    await flush();

    t.mock.timers.tick(10000);
    await showPromise;
    await flush();

    assert.ok(isFullyRendered(skeleton), "a slow-but-alive device fetch renders the full page");
    assert.equal(failureTextIn(skeleton), null, "a slow-but-alive fetch must never false-trip the retry view");

    orchestrator.cleanup();
  });

  test("cross-cycle guard: a superseded cycle's stalled sync settles promptly and NEVER paints over the cycle that replaced it", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { fake, homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    const healthyRead = fake.getPluginConfig;

    fake.getPluginConfig = hangingCall;

    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });

    // Cycle one parks on the stalled config read.
    const stalledCycle = orchestrator.show(session);

    await flush();

    // The user re-enters Feature Options. Cycle two's show() tears cycle one down, which aborts its signal - so cycle one's bounded await settles NOW rather than
    // ticking out its deadline. No clock advance is required here, and that is the point: the settlement is driven by the supersession, not by the bound.
    fake.getPluginConfig = healthyRead;

    await orchestrator.show(session);
    await flush();
    await stalledCycle;
    await flush();

    assert.ok(isFullyRendered(skeleton), "cycle two rendered the full page");
    assert.equal(failureTextIn(skeleton), null, "cycle one's late failure must never paint the retry view over the page cycle two rendered");

    orchestrator.cleanup();
  });

  test("cross-cycle guard: a superseded cycle's stalled device fetch never lands on the newer cycle's store", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The first fetch hangs; every later one answers, so cycle two is healthy while cycle one is still parked.
    let firstFetch = true;
    const orchestrator = new webUiFeatureOptions({

      getDevices: () => {

        if(firstFetch) {

          firstFetch = false;

          return hangingCall();
        }

        return Promise.resolve({ devices: [], error: "" });
      },
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    const stalledCycle = orchestrator.show(session);

    await flush();

    await orchestrator.show(session);
    await flush();
    await stalledCycle;
    await flush();

    assert.ok(isFullyRendered(skeleton), "cycle two rendered the full page");
    assert.equal(failureTextIn(skeleton), null, "cycle one's late device failure must never reach the store cycle two owns");

    orchestrator.cleanup();
  });

  test("cross-cycle guard: a superseded cycle's stalled device fetch never reveals the page ahead of the cycle that replaced it", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The first fetch hangs and the second is held by the row, so cycle two is parked on its own device fetch when cycle one's settle gives up on the supersession.
    // Cycle one's settle dispatches nothing once its cycle is aborted, which leaves the boot's own abort check as the one thing between its stale continuation and
    // the reveal: without it, that continuation would hand cycle two's still-loading frame to the page.
    const second = Promise.withResolvers();
    let fetches = 0;
    const orchestrator = new webUiFeatureOptions({

      getDevices: () => {

        fetches += 1;

        return (fetches === 1) ? hangingCall() : second.promise;
      },
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    const stalledCycle = orchestrator.show(session);

    await flush();

    const liveCycle = orchestrator.show(session);

    await stalledCycle;
    await flush();

    assert.equal(fetches, 2, "precondition: cycle two is parked on its own device fetch");
    assert.equal(skeleton.sidebar.style.display, "none", "cycle one's stale continuation reveals nothing over the cycle that replaced it");

    second.resolve({ devices: [], error: "" });
    await liveCycle;
    await flush();

    assert.ok(isFullyRendered(skeleton), "and cycle two reveals the page itself once its own fetch settles");

    orchestrator.cleanup();
  });

  test("refreshControllers: a stalled refresh resolves false past the deadline and leaves the rendered page untouched", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    let stall = false;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => stall ? hangingCall() : { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }
    });

    await orchestrator.show(session);
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "precondition: the sidebar carries the controller");

    stall = true;

    const refresh = orchestrator.refreshControllers();

    await flush();
    t.mock.timers.tick(BOOT_DEADLINE_MS + 1);

    assert.equal(await refresh, false, "a refresh whose hook never answered must report that it changed nothing");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the working sidebar must survive a refresh that timed out");
    assert.equal(failureTextIn(skeleton), null, "an explicit refresh must never tear the page down into the retry view");

    orchestrator.cleanup();
  });

  test("refreshControllers: a refresh superseded mid-flight by a new show() dispatches nothing into the new cycle's store", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The refresh's own controller read is held open, so the supersession lands while it is still in flight; it eventually answers with a list that must never render.
    const stale = Promise.withResolvers();
    let calls = 0;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        calls += 1;

        return (calls === 2) ? stale.promise : { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      }
    });

    await orchestrator.show(session);
    await flush();

    const refresh = orchestrator.refreshControllers();

    await flush();

    // The user re-enters the page: the refresh's captured signal aborts, so its await settles at once.
    await orchestrator.show(session);
    await flush();

    stale.resolve({ controllers: [{ name: "Hub STALE", serialNumber: "CTRL-STALE" }], error: "" });

    assert.equal(await refresh, false, "a superseded refresh reports that it changed nothing");
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-STALE']") === null,
      "the superseded refresh's late list must never reach the store the newer cycle owns");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the newer cycle's own sidebar stands");

    orchestrator.cleanup();
  });

  test("refreshControllers: a healthy refresh still transitions the sidebar to the new controller list", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    let controllers = [{ name: "Hub A", serialNumber: "CTRL-A" }];
    const orchestrator = new webUiFeatureOptions({ getControllers: () => ({ controllers, error: "" }) });

    await orchestrator.show(session);
    await flush();

    controllers = [ { name: "Hub A", serialNumber: "CTRL-A" }, { name: "Hub B", serialNumber: "CTRL-B" } ];

    assert.equal(await orchestrator.refreshControllers(), true, "a healthy refresh reports the transition");
    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-B']"), "the newly-added controller renders in the sidebar");

    orchestrator.cleanup();
  });

  test("a superseded cycle's theme failure logs nothing - the warn is gated by the staleness guard", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    /* One memoized registration whose read never answers, so cycle one parks on exactly that await and nowhere else. The supersession, not an expiry, is what
     * settles that parked await: cycle two's show() begins by tearing cycle one down, which ABORTS cycle one's page signal, and the bounded await rejects on that
     * abort. A deadline expiry never aborts the cycle signal, so an expiry-shaped row - or one built on a fresh instance - would never reach the guard at all.
     */
    const stalledTheming = hangingCall();
    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } }, { registerTheming: () => stalledTheming });

    const warnings = [];

    // console is the transport the theme catch reports on, so the spy has to speak the same channel.
    // eslint-disable-next-line no-console
    const realWarn = console.warn;

    // eslint-disable-next-line no-console
    console.warn = (...args) => warnings.push(args);

    const themeWarnings = () => warnings.filter(([message]) => (typeof message === "string") && message.startsWith("The theme could not read"));

    try {

      const stalledCycle = orchestrator.show(session);

      await flush();

      // Re-enter the page on the SAME instance. Cycle one's parked theme await settles the moment cycle two's teardown aborts its signal, and its catch runs still
      // holding the closured signal of a cycle that no longer exists.
      const secondCycle = orchestrator.show(session);

      await flush();
      await stalledCycle;
      await flush();

      /* Read the channel here, before cycle two's own deadline is anywhere near elapsing: the only theme failure that has settled so far is the superseded
       * cycle's, so a warning at this point could only be that one. The staleness guard suppresses the warning, so it says nothing - the user is looking at a page that
       * rendered fine, and a diagnostic about the cycle they already left would describe a failure that no longer has a page.
       */
      assert.deepEqual(themeWarnings(), [], "a superseded cycle's theme failure must log nothing");

      // Let the live cycle run out its own wait. Its expiry DOES warn, which is the control that makes the silence above attributable: the channel was open the
      // whole time, so cycle one's quiet was the guard's doing rather than a spy that never worked.
      await expireDeadline(t, secondCycle);

      assert.equal(themeWarnings().length, 1, "while the live cycle's own expiry does warn");
    } finally {

      // eslint-disable-next-line no-console
      console.warn = realWarn;
    }

    orchestrator.cleanup();
  });

  test("a cycle abandoned mid-wait does not spend the instance's one bounded wait", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The same hung memoized read throughout, so what changes between cycles is only whether the instance has spent its wait.
    const stalledTheming = hangingCall();
    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } }, { registerTheming: () => stalledTheming });

    const warnings = [];

    // eslint-disable-next-line no-console
    const realWarn = console.warn;

    // eslint-disable-next-line no-console
    console.warn = (...args) => warnings.push(args);

    const themeWarnings = () => warnings.filter(([message]) => (typeof message === "string") && message.startsWith("The theme could not read"));

    try {

      // Cycle one parks on the wait and is then superseded, so its wait was abandoned rather than experienced - the user navigated away instead of waiting it out.
      const abandonedCycle = orchestrator.show(session);

      await flush();

      const secondCycle = orchestrator.show(session);

      await flush();
      await abandonedCycle;
      await flush();

      // Cycle two runs its own wait to expiry and warns, which is the proof that it entered the wait at all: an abandoned cycle that had spent the instance's one
      // wait would have left this cycle skipping it in silence.
      await expireDeadline(t, secondCycle);

      assert.equal(themeWarnings().length, 1, "the cycle after an abandoned wait awaits again, and its expiry says so");

      // And now the wait IS spent, so a third cycle skips it - no clock advance, no second warning.
      await orchestrator.show(session);
      await flush();

      assert.equal(themeWarnings().length, 1, "while the cycle after a SETTLED wait skips it entirely");
    } finally {

      // eslint-disable-next-line no-console
      console.warn = realWarn;
    }

    orchestrator.cleanup();
  });

  test("a refresh that succeeds into a superseded cycle reports no change and never repaints the page that replaced it", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { homebridgeGuard, session, skeleton } = await arrange();

    using homebridgeInstall = homebridgeGuard;

    // The refresh's own controller read is held open so the test controls exactly when it succeeds. Every other call answers with cycle two's list, so a stale entry in
    // the sidebar could only have come from the refresh.
    const stale = Promise.withResolvers();
    let calls = 0;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => {

        calls += 1;

        return (calls === 2) ? stale.promise : { controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" };
      }
    });

    await orchestrator.show(session);
    await flush();

    const refresh = orchestrator.refreshControllers();

    await flush();

    /* The window this test targets is the one the deadline's own prompt-abort settlement cannot cover. Resolving the hook BEFORE the supersession means the
     * refresh's await wins its race and resumes with a real controller list in hand - so it never throws, never returns early, and arrives at the dispatch with
     * nothing between it and the store. Superseding synchronously right after, without draining, puts the abort in place before that continuation runs. What
     * remains is a live, successful refresh belonging to a cycle that no longer exists, and the staleness guard is the only thing standing between its list and
     * the page the user is now looking at. It is also the one such path with no repaint behind it: a boot failure lands during the next cycle's own boot, which
     * overwrites it, whereas nothing follows a refresh.
     */
    stale.resolve({ controllers: [{ name: "Hub STALE", serialNumber: "CTRL-STALE" }], error: "" });

    orchestrator.cleanup();

    await orchestrator.show(session);
    await flush();

    // The guard's own verdict is the return value: a successful, non-empty refresh returns false ONLY because the guard refused to dispatch it. Nothing else on this
    // path can produce false - the list is non-empty and no exception was raised.
    assert.equal(await refresh, false, "a refresh whose cycle was superseded after it succeeded must report that it changed nothing");

    await flush();

    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-STALE']") === null,
      "the superseded refresh's list must never reach the sidebar the newer cycle rendered");
    assert.ok(skeleton.controllersContainer.querySelector("[data-device-serial='CTRL-A']"), "the newer cycle's own sidebar stands untouched");

    orchestrator.cleanup();
  });

  test("the registerTheming wiring cannot be silently parked in the plugin options bag", () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    assert.throws(() => new webUiFeatureOptions({ registerTheming: () => Promise.resolve() }), {

      constructor: TypeError,
      message: "registerTheming is framework wiring, not a plugin option - pass it in the constructor's second parameter."
    });

    assert.doesNotThrow(() => new webUiFeatureOptions({}, { registerTheming: () => Promise.resolve() }), "the same value in the wiring parameter is accepted");
    assert.doesNotThrow(() => new webUiFeatureOptions(), "and the wiring stays entirely optional");
  });

  test("the resumeDetector wiring cannot be silently parked in the plugin options bag", () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    using homebridgeInstall = installHomebridge(createFakeHomebridge());

    assert.throws(() => new webUiFeatureOptions({ resumeDetector: { subscribe: () => {} } }), {

      constructor: TypeError,
      message: "resumeDetector is framework wiring, not a plugin option - pass it in the constructor's second parameter."
    });

    assert.doesNotThrow(() => new webUiFeatureOptions({}, { resumeDetector: { subscribe: () => {} } }), "the same value in the wiring parameter is accepted");
    assert.doesNotThrow(() => new webUiFeatureOptions(), "and the wiring stays entirely optional");
  });
});

/* Picker catalogs at the page boundary. Two things the orchestrator owns here: the declared-source check, which is the one place a catalog naming a source nothing
 * answers to can be caught, and the pre-Save force-commit, which has to reach whatever control the user left focused rather than only a text field.
 */
const PICKER_FEATURES = {

  categories: [{ description: "Motion Options", name: "Motion" }],

  options: {

    Motion: [{ choices: "tiers", default: true, defaultValue: "high", description: "Stream tier.", name: "Tier" }]
  }
};

describe("webUiFeatureOptions - the declared choice-source check", () => {

  test("fails the load with a TypeError naming both the option and the source when no resolver answers to it", async () => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", PICKER_FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // No ui.choices at all: a catalog naming a source is a plugin programming error, and a picker with nothing behind it would otherwise render as a control the
    // user can neither read nor act on. It throws where the catalog's own render validation throws, and deliberately not through the connection-error card, whose
    // retry could never repair a catalog.
    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    await assert.rejects(() => orchestrator.show(session), (err) => {

      assert.equal(err instanceof TypeError, true, "a plugin contract failure is a TypeError, as the getDevices guard is");
      assert.match(err.message, /option "Motion\.Tier"/, "the message names the option that declared the source");
      assert.match(err.message, /source "tiers"/, "and the source it named");

      return true;
    });

    orchestrator.cleanup();
  });

  test("a refresh waiting on a boot that throws at the check is released by the throw and lands its list while the cycle is still live", async (t) => {

    using dom = createTestDom();

    createSkeletonFeatureOptionsDom();

    const fake = createFakeHomebridge({ config: makePluginConfig() });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // The sidebar of a page whose model never loaded lists no controller, so the list the refresh lands is read from the store its dispatch reached.
    const dispatches = t.mock.method(FeatureOptionsStore.prototype, "dispatch");

    // Hold the catalog read, the boot's last await ahead of the check, so the refresh is called while the boot waits there. The catalog that answers it names a
    // source no resolver backs, so the check throws once the read lands.
    const catalog = Promise.withResolvers();
    const listing = { controllers: [] };
    let catalogAsked = false;

    fake.request = (path) => {

      if(path !== "/getOptions") {

        return Promise.resolve(null);
      }

      catalogAsked = true;

      return catalog.promise;
    };

    const orchestrator = new webUiFeatureOptions({ getControllers: () => ({ controllers: listing.controllers, error: "" }) });
    const showing = assert.rejects(orchestrator.show(await openTestSession()), TypeError);

    await waitFor(() => catalogAsked, { message: "the boot must be waiting on its catalog read" });

    listing.controllers = [{ name: "Hub A", serialNumber: "CTRL-A" }];

    const refresh = orchestrator.refreshControllers();

    assert.equal(await stillPending(refresh), true, "the refresh waits while the boot is out");

    catalog.resolve(PICKER_FEATURES);

    await showing;

    // The answer is read while the cycle the throw left is still the live one, ahead of any teardown, because a teardown's abort would release the refresh as well.
    assert.equal(await refresh, true, "the throw released the refresh, which lands its list on the page the boot left");
    assert.deepEqual(arrivedSerials(dispatches), ["CTRL-A"], "the page's store lists the refresh's controller");

    orchestrator.cleanup();
  });

  test("loads cleanly when every named source has a resolver, and an inline list needs none", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    // The second category declares no options at all, which a plugin does when it has reserved a category for options it has not written yet. The check walks
    // whatever the catalog carries, so it has to read that as nothing to check rather than as something to trip over.
    const inlineFeatures = {

      categories: [ { description: "Motion Options", name: "Motion" }, { description: "Reserved", name: "Later" } ],
      options: { Motion: [{ choices: [{ label: "High", value: "high" }], default: true, defaultValue: "high", description: "Stream tier.", name: "Tier" }] }
    };

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", inlineFeatures ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(skeleton.configTable.querySelectorAll("details[data-category]").length, 1, "an inline list declares its own choices and names no source, and a " +
      "category holding no options contributes no row");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - the pre-Save force-commit reaches every value control", () => {

  test("commits a focused dropdown when the window loses focus ahead of the host's Save", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", PICKER_FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions({

      ui: { choices: { tiers: () => [ { label: "High", value: "high" }, { label: "Low", value: "low" } ] } }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const select = skeleton.configTable.querySelector("[id='row-Motion.Tier'] .fo-option-value");

    assert.equal(select.tagName, "SELECT", "the row's control is the dropdown the catalog declared");

    // The user picks a value and then clicks the host's Save in the parent document, which moves focus out of this window without ever blurring the element.
    select.focus();
    select.value = "low";

    window.dispatchEvent(new Event("blur"));

    await settleStaging();

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(lastUpdate?.[0]?.options?.includes("Enable.Motion.Tier=low"), "the pick the user left on screen reaches the host's Save rather than being dropped");

    orchestrator.cleanup();
  });

  test("commits a list editor's typed-but-unentered text when the window loses focus ahead of the host's Save", async () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const listFeatures = {

      categories: [{ description: "Motion Options", name: "Motion" }],
      options: { Motion: [{ default: true, defaultValue: "a,b", description: "Licence plates.", multiple: true, name: "Plates" }] }
    };

    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", listFeatures ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

    const editor = skeleton.configTable.querySelector("[id='row-Motion.Plates'] .fo-option-value");
    const field = editor.querySelector(".fo-list-entry");

    assert.ok(field, "the row's control is the list editor the catalog declared");

    /* The case the pending-text rule exists for. The user types an entry and goes straight for the host's Save in the parent document, so the field never blurs
     * and the entry never becomes an item - and the element holding focus is the field INSIDE the control, not the control the commit has to fire on. Both halves
     * are exercised here because the real window listener is what runs: its lookup walks from the focused field out to the control, and the control's value read
     * is what carries the unfinished text.
     */
    field.focus();
    field.value = "typed-not-entered";

    window.dispatchEvent(new Event("blur"));

    await settleStaging();

    const lastUpdate = fake.observed.updatedConfigs.at(-1);

    assert.ok(lastUpdate?.[0]?.options?.includes("Enable.Motion.Plates=a,b,typed-not-entered"),
      "the entry the user had just finished typing reaches the host's Save rather than being dropped");

    orchestrator.cleanup();
  });

  test("a window blur with focus outside any value control commits nothing", () => {

    using dom = createTestDom();

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({

      config: makePluginConfig(),
      requestResponses: new Map([[ "/getOptions", PICKER_FEATURES ]])
    });

    using homebridgeInstall = installHomebridge(fake);

    seedBootstrapProbeShim();

    // The search field stages nothing and is deliberately outside the commit rule, and most blurs happen with nothing focused at all. Either way the listener has
    // to find no control and cost one no-op flush rather than dispatching a change at whatever happens to hold focus.
    const before = fake.observed.updatedConfigs.length;

    skeleton.search?.focus?.();

    window.dispatchEvent(new Event("blur"));

    assert.equal(fake.observed.updatedConfigs.length, before, "nothing was committed and nothing was staged");
  });
});

describe("webUiFeatureOptions.catalog", () => {

  /* Stand up the page skeleton and a fake bridge whose `/getOptions` answers through the supplied responder, counting every call to that path so a row can assert
   * how many times the page asked its server. The responder receives the call's ordinal, which is what lets a row answer a retry differently from the read that
   * failed. Every other path falls through to the fake's own router untouched.
   */
  const arrange = (respond) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig() });
    const calls = [];
    const route = fake.request;

    fake.request = async (path) => {

      if(path !== "/getOptions") {

        return route(path);
      }

      calls.push(path);

      return respond(calls.length);
    };

    seedBootstrapProbeShim();

    return { calls, homebridgeGuard: installHomebridge(fake), skeleton };
  };

  // The catalog as the accessor answers it: the fixture narrowed to exactly the pair the engine is built from, and nothing else the server might have sent.
  const CATALOG = { categories: FEATURES.categories, options: FEATURES.options };

  // The message the shape check raises. Asserted by its text rather than by its type, because reaching the user verbatim is the whole point of raising it.
  const MALFORMED = "Received a malformed response from the plugin option catalog.";

  test("answers the catalog before any show, and the boot that follows reads that same promise", async () => {

    using dom = createTestDom();

    const { calls, homebridgeGuard, skeleton } = arrange(async () => FEATURES);

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();

    assert.deepEqual(await orchestrator.catalog(), CATALOG, "the accessor answers the catalog's two members");
    assert.equal(calls.length, 1, "reaching the server once");

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "the boot renders the catalog it was handed");
    assert.equal(calls.length, 1, "and asks the server for it no second time");

    orchestrator.cleanup();
  });

  test("two show cycles on one page read the catalog once", async () => {

    // The catalog is fixed for a plugin version, so a navigate-away and back has nothing to re-read. This is the reading that makes the memo the page's lifetime
    // rather than the cycle's.
    using dom = createTestDom();

    const { calls, homebridgeGuard, skeleton } = arrange(async () => FEATURES);

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();
    await orchestrator.show(session);
    await flush();

    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "the second cycle renders the catalog too");
    assert.equal(calls.length, 1, "and one read served both cycles");

    orchestrator.cleanup();
  });

  test("a catalog carrying no categories is refused, and the page says so rather than rendering an empty table", async () => {

    // An options page with nothing on it is a silent failure: the user cannot tell a plugin that published nothing from a read that came back broken. The shape
    // check turns that silence into the connection-error view, carrying the read's own message and the retry affordance beside it.
    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange(async () => ({ categories: [], options: {} }));

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });

    await assert.rejects(() => orchestrator.catalog(), { message: MALFORMED });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.match(skeleton.headerInfo.textContent, /Unable to load the feature options\./, "the features site's own failure copy renders");
    assert.match(skeleton.headerInfo.textContent, /Received a malformed response from the plugin option catalog\./, "carrying the shape check's own message");
    assert.ok(skeleton.configTable.querySelector("details[data-category]") === null, "and no empty options table renders in its place");

    orchestrator.cleanup();
  });

  test("a rejected read clears the memo, so the next reader retries rather than inheriting the failure", async () => {

    // A transient bridge failure must not poison the page for its whole life. Clearing the memo on rejection is what keeps one bad moment from being permanent.
    using dom = createTestDom();

    const { calls, homebridgeGuard } = arrange(async (ordinal) => {

      if(ordinal === 1) {

        throw new Error("The bridge is not answering.");
      }

      return FEATURES;
    });

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();

    await assert.rejects(() => orchestrator.catalog(), { message: "The bridge is not answering." });
    assert.deepEqual(await orchestrator.catalog(), CATALOG, "the next reader gets a fresh read rather than the failure again");
    assert.equal(calls.length, 2, "which is one request per attempt");
  });

  test("a read that never answers expires at the accessor's own bound, and the boot renders the expiry copy", async (t) => {

    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { calls, homebridgeGuard, skeleton } = arrange(() => new Promise(() => {}));

    using homebridgeInstall = homebridgeGuard;

    const session = await openTestSession();
    const orchestrator = new webUiFeatureOptions({ ui: { controllerRetryEnableDelayMs: 20 } });
    const showPromise = orchestrator.show(session);

    /* show() awaits its own hide() and the config re-sync before it reaches the accessor, so at the moment the cycle starts the deadline's timer does not exist
     * yet. Draining real macrotask turns until the read has actually reached the counting wrapper is what puts that timer on the mock clock; a tick placed before
     * the drain advances past nothing at all and leaves the row waiting on a deadline that was never armed.
     */
    await waitFor(() => calls.length === 1, { message: "the boot must reach the catalog read before the clock advances" });

    const pending = orchestrator.catalog();

    t.mock.timers.tick(5000);

    await assert.rejects(() => pending, DeadlineExpiredError);

    await showPromise;
    await flush();

    assert.equal(calls.length, 1, "the boot and this row read one promise between them");
    assert.match(skeleton.headerInfo.textContent, /The plugin stopped responding while loading the feature options\./, "and the boot renders the expiry copy");

    orchestrator.cleanup();
  });

  test("two readers arriving before the read settles are handed one promise", async () => {

    using dom = createTestDom();

    const { calls, homebridgeGuard } = arrange(async () => FEATURES);

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();
    const first = orchestrator.catalog();
    const second = orchestrator.catalog();

    assert.equal(first, second, "the second reader is handed the promise the first started rather than a read of its own");

    await first;

    assert.equal(calls.length, 1, "and the server saw a single request");
  });

  test("a read that expires while the controllers hook is still pending raises no unhandled rejection", async (t) => {

    /* The boot starts the catalog read and then waits on the controllers hook before it ever awaits the catalog, so a hook slower than the five-second bound
     * leaves the memoized promise rejected with nothing attached to it yet. The accessor's handled mark is what covers that window, and the reading of it is
     * indirect by nature: node:test fails a test whose turn produced an unhandled rejection, so the runner's own listener is this row's assertion and the row
     * completing green is what reports the mark did its work.
     */
    t.mock.timers.enable({ apis: ["setTimeout"] });

    using dom = createTestDom();

    const { calls, homebridgeGuard, skeleton } = arrange(() => new Promise(() => {}));

    using homebridgeInstall = homebridgeGuard;

    // The controllers hook this row settles by hand, and beside it the device hook the boot fires the moment those controllers name a controller to fetch for.
    const controllers = Promise.withResolvers();
    const session = await openTestSession();
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => controllers.promise,
      getDevices: async () => ({ devices: [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }], error: "" }),
      ui: { controllerRetryEnableDelayMs: 20 }
    });

    const showPromise = orchestrator.show(session);

    await waitFor(() => calls.length === 1, { message: "the boot must reach the catalog read before the clock advances" });

    t.mock.timers.tick(5000);

    // A full macrotask turn with the catalog rejected and the boot still inside its controllers await - the turn an unhandled rejection would be reported on.
    await flushImmediate();

    controllers.resolve({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" });

    await showPromise;
    await flush();

    assert.match(skeleton.headerInfo.textContent, /The plugin stopped responding while loading the feature options\./, "the boot reaches its features await on a " +
      "promise that rejected while it was elsewhere, and renders the expiry copy");
    assert.equal(calls.length, 1, "on the one request the page made");

    orchestrator.cleanup();
  });
});

describe("webUiFeatureOptions - the onLoaded hook", () => {

  /* Stand up the page skeleton and a fake bridge whose `/getOptions` answers through the supplied responder, counting the calls so a row can wait for the read to
   * reach the wrapper before it acts. The responder takes the call's ordinal, which is what lets a row fail a first read and answer the retry.
   */
  const arrange = ({ config = makePluginConfig(), respond = async () => FEATURES } = {}) => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config });
    const calls = [];
    const route = fake.request;

    fake.request = async (path) => {

      if(path !== "/getOptions") {

        return route(path);
      }

      calls.push(path);

      return respond(calls.length);
    };

    seedBootstrapProbeShim();

    return { calls, homebridgeGuard: installHomebridge(fake), skeleton };
  };

  test("fires once on a successful cycle, with the overlay answerable and the categories already rendered", async () => {

    /* The two readings inside the hook are what place the call rather than merely count it. The rendered category disclosures are produced by the model:loaded
     * dispatch itself, so a hook invoked before that dispatch would see none of them; and editedConfig answering the saved options is the statement that the page
     * is established rather than still on its placeholder state.
     */
    using dom = createTestDom();

    const saved = [ "Enable.Audio.Volume.50", "Disable.Motion.Detect" ];
    const { homebridgeGuard, skeleton } = arrange({ config: makePluginConfig({ options: saved }) });

    using homebridgeInstall = homebridgeGuard;

    const seen = [];
    const orchestrator = new webUiFeatureOptions({

      onLoaded: () => seen.push({ options: orchestrator.editedConfig[0].options, rendered: skeleton.configTable.querySelector("details[data-category]") })
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(seen.length, 1, "the cycle announces its loaded model exactly once");
    assert.deepEqual(seen[0].options, saved, "editedConfig answers the live overlay from inside the hook");
    assert.ok(seen[0].rendered, "and the options view has rendered the catalog's categories by the time the hook runs");

    orchestrator.cleanup();
  });

  test("never fires for a cycle whose catalog read failed", async () => {

    // The announcement is a statement that the page is established, so a cycle that ended on the connection-error view has nothing to announce.
    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange({ respond: async () => {

      throw new Error("The bridge is not answering.");
    } });

    using homebridgeInstall = homebridgeGuard;

    let fired = 0;
    const orchestrator = new webUiFeatureOptions({ onLoaded: () => fired++, ui: { controllerRetryEnableDelayMs: 20 } });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.headerInfo.querySelector("button.btn-warning"), "precondition: the failed cycle rendered the connection-error view");
    assert.equal(fired, 0, "and announced nothing");

    orchestrator.cleanup();
  });

  test("fires once on a retry that follows a failed cycle", async () => {

    // The menu relaunch calls show() and the retry affordance re-enters the page, each through the same boot, so the healed cycle announces exactly as a first
    // successful cycle does.
    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange({ respond: async (ordinal) => {

      if(ordinal === 1) {

        throw new Error("The bridge is not answering.");
      }

      return FEATURES;
    } });

    using homebridgeInstall = homebridgeGuard;

    let fired = 0;
    const orchestrator = new webUiFeatureOptions({ onLoaded: () => fired++, ui: { controllerRetryEnableDelayMs: 20 } });
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    assert.equal(fired, 0, "precondition: the first cycle failed and announced nothing");

    await orchestrator.show(session);
    await flush();

    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "the retry renders the page");
    assert.equal(fired, 1, "and announces it once");

    orchestrator.cleanup();
  });

  test("never fires for a cycle a re-show superseded", async () => {

    // A superseded cycle returns before the dispatch, which is what makes a staleness guard on the call unnecessary rather than merely unused. This row is what
    // proves the return actually happens rather than being assumed: the first cycle is parked on its catalog read when a re-show supersedes it, and the one read
    // both cycles share then answers them together.
    using dom = createTestDom();

    const { promise, resolve } = Promise.withResolvers();
    const { calls, homebridgeGuard } = arrange({ respond: () => promise });

    using homebridgeInstall = homebridgeGuard;

    let fired = 0;
    const orchestrator = new webUiFeatureOptions({ onLoaded: () => fired++ });
    const session = await openTestSession();
    const first = orchestrator.show(session);

    await waitFor(() => calls.length === 1, { message: "the cycle must reach its catalog read before the re-show lands" });

    const second = orchestrator.show(session);

    resolve(FEATURES);

    await Promise.all([ first, second ]);
    await flush();

    assert.equal(fired, 1, "only the cycle that stood announces - the superseded one returned before the dispatch");

    orchestrator.cleanup();
  });

  test("fires once on a global-only cycle", async () => {

    // Global-only mode skips the sidebar, the header, and the whole device path, and it still crosses the same dispatch - which is why the call sits there and not
    // on any of the device-side arrivals a global-only page never reaches.
    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    let fired = 0;
    const orchestrator = new webUiFeatureOptions({ globalOnly: true, onLoaded: () => fired++ });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.ok(skeleton.configTable.querySelector("details[data-category]"), "precondition: the global-only cycle rendered its options page");
    assert.equal(fired, 1, "and announced it once");

    orchestrator.cleanup();
  });

  test("fires once per cycle, so two successful cycles announce twice", async () => {

    // The announcement belongs to the cycle rather than to the page: a navigate-away and back re-establishes the page, and a consumer doing per-cycle work needs
    // to hear about the second arrival as much as the first, even though the catalog behind it was read once.
    using dom = createTestDom();

    const { calls, homebridgeGuard } = arrange();

    using homebridgeInstall = homebridgeGuard;

    let fired = 0;
    const orchestrator = new webUiFeatureOptions({ onLoaded: () => fired++ });
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();
    await orchestrator.show(session);
    await flush();

    assert.equal(fired, 2, "each cycle announces its own loaded model");
    assert.equal(calls.length, 1, "while the catalog behind both was read once");

    orchestrator.cleanup();
  });

  test("hands each cycle's onLoaded a signal of its own, live during the call, and a re-show aborts the previous cycle's", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const seen = [];
    const orchestrator = new webUiFeatureOptions({ onLoaded: (...args) => seen.push({ args, live: args[0]?.signal?.aborted === false }) });
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    assert.equal(seen.length, 1, "precondition: the first cycle announced once");
    assert.equal(seen[0].args.length, 1, "the hook is handed one options bag");
    assert.equal(seen[0].live, true, "carrying a signal that is live while the hook runs");

    await orchestrator.show(session);
    await flush();

    assert.equal(seen.length, 2, "precondition: the re-show announced once more");
    assert.equal(seen[1].live, true, "the re-show's call is handed a live signal");
    assert.notEqual(seen[1].args[0].signal, seen[0].args[0].signal, "and a fresh one, never the previous cycle's");
    assert.equal(seen[0].args[0].signal.aborted, true, "while the previous cycle's signal aborted when the re-show ended that cycle");

    orchestrator.cleanup();

    assert.equal(seen[1].args[0].signal.aborted, true, "and cleanup() ends the cycle that stood, aborting its signal too");
  });
});

describe("webUiFeatureOptions - takeover", () => {

  /* Stand up the page skeleton and a fake bridge, with one controller carrying one device so the sidebar a row clicks is the real one. Kept apart from the
   * orchestrator itself, since the rows below construct a variety of them - a global-only page, and a page with an `onLoaded` hook that takes the area during the
   * boot.
   */
  const arrange = () => {

    const skeleton = createSkeletonFeatureOptionsDom();
    const fake = createFakeHomebridge({ config: makePluginConfig(), requestResponses: new Map([[ "/getOptions", FEATURES ]]) });
    const homebridgeGuard = installHomebridge(fake);

    seedBootstrapProbeShim();

    return { fake, homebridgeGuard, skeleton };
  };

  // The hooks that give the page a sidebar to click: one controller, one device behind it. show() auto-selects a lone controller and awaits its device fetch, so a
  // row that clicks the sidebar finds it fully built.
  const SIDEBAR_HOOKS = {

    getControllers: () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
    getDevices: async () => ({ devices: [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }], error: "" })
  };

  // A plugin's own card - a node the framework never built, which is what makes the rows that follow it across a takeover a test of the real contract.
  const pluginCard = () => {

    const card = document.createElement("section");

    card.id = "pluginCard";
    card.textContent = "Add a controller";

    return card;
  };

  // The main-content regions' inline display, hand-spelled so a row reads the same ids a consumer's markup carries rather than the constant the page composes its
  // own list from.
  const contentDisplays = () => [ "deviceStatsContainer", "optionsContainer", "search" ].map((id) => document.getElementById(id).style.display);

  /* Element presence is asserted as a count and element identity through `assert.ok(a === b, ...)`, never by handing an element to `assert.equal` as a value to be
   * compared. A failing comparison has to render the values it compared, and rendering a Happy-DOM element walks its way out through the document to the window and
   * never finishes...which turns a one-line regression into a suite that hangs instead of one that reports.
   */

  test("a call before the first show() answers a handle that is already released", () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();
    const handle = orchestrator.takeover(pluginCard());

    assert.equal(handle.signal.aborted, true, "a page with no cycle behind it has no area to give");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 0, "and nothing is mounted onto a page that has never been shown");
    assert.equal(handle.release(), undefined, "the handle still answers release(), so a consumer needs no special case for it");
  });

  test("a takeover after show() holds the content area, and release() gives it back", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const card = pluginCard();
    const handle = orchestrator.takeover(card);

    assert.ok(document.querySelector("[data-fo-takeover]")?.firstChild === card, "the plugin's card stands in the framework's own element");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "with the page's content regions stepped aside for it");
    assert.equal(skeleton.headerInfo.style.display, "", "the header bar stays where it was");
    assert.equal(skeleton.sidebar.style.display, "", "and so does the device sidebar");

    handle.release();

    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 0, "release() takes the framework element back out of the page");
    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and the page's own content returns");
    assert.equal(handle.signal.aborted, true, "the handle's signal is how the card learns the area is no longer its own");

    orchestrator.cleanup();
  });

  test("clicking a sidebar entry ends a standing takeover", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions(SIDEBAR_HOOKS);

    await orchestrator.show(await openTestSession());
    await flush();

    const handle = orchestrator.takeover(pluginCard());
    const globalLink = skeleton.controllersContainer.querySelector(".nav-link[data-navigation='global']");

    assert.equal(handle.signal.aborted, false, "precondition: the takeover this row ends is actually standing.");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 1, "precondition: exactly one framework container holds the area.");
    assert.ok(globalLink, "precondition: the sidebar rendered the entries a user navigates with");

    globalLink.click();
    await flush();

    assert.equal(handle.signal.aborted, true, "the content area belongs to the selection, so moving the selection ends the takeover");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 0, "the card leaves the page with it");
    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and the page's content comes back to the area it was holding");

    orchestrator.cleanup();
  });

  test("hide() ends a standing takeover, leaves the content regions hidden, and leaves no container behind", async () => {

    using dom = createTestDom();

    const { homebridgeGuard } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    await orchestrator.show(session);
    await flush();

    const handle = orchestrator.takeover(pluginCard());

    assert.equal(handle.signal.aborted, false, "precondition: the takeover this row ends is actually standing.");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 1, "precondition: exactly one framework container holds the area.");

    await orchestrator.hide();
    await flush();

    assert.equal(handle.signal.aborted, true, "a takeover ends with the page cycle that carried it");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 0, "with nothing of the framework's own element left on the page");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "and the teardown's own hide standing, never undone by the takeover ending under it");

    await orchestrator.show(session);
    await flush();

    for(const id of [ "deviceStatsContainer", "headerInfo", "optionsContainer", "search", "sidebar" ]) {

      assert.equal(document.getElementById(id).style.display, "", id + " is revealed by a cycle that holds no takeover");
    }

    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 0, "and no container accumulates across cycles");

    orchestrator.cleanup();
  });

  test("a takeover begun from onLoaded survives the end-of-load reveal", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    /* `onLoaded` fires while every region is still hidden and before the coordinated reveal runs, so a plugin opening its card there is the case where the reveal
     * could un-hide what the takeover holds. The card is taken during the boot and read back after show() has fully settled.
     */
    let handle = null;
    const orchestrator = new webUiFeatureOptions({ onLoaded: () => (handle = orchestrator.takeover(pluginCard())) });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(handle.signal.aborted, false, "the takeover is still standing when the load completes");
    assert.ok(document.querySelector("[data-fo-takeover]"), "with its card still on the page");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "the reveal shows what the page's state says is visible, so it leaves the held regions alone");
    assert.equal(skeleton.headerInfo.style.display, "", "while the header bar is revealed with the rest of the page");
    assert.equal(skeleton.sidebar.style.display, "", "and so is the sidebar");

    handle.release();

    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and the release is what reveals the regions the load's own reveal skipped");

    orchestrator.cleanup();
  });

  test("a takeover begun from onLoaded survives the reduced reveal of global-only mode", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    let handle = null;
    const orchestrator = new webUiFeatureOptions({ globalOnly: true, onLoaded: () => (handle = orchestrator.takeover(pluginCard())) });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(handle.signal.aborted, false, "the reduced reveal is a reveal like any other, and it leaves the takeover standing");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "with every region the takeover holds still stepped aside");
    assert.equal(skeleton.sidebar.style.display, "none", "and this mode's own hidden regions untouched by any of it");

    orchestrator.cleanup();
  });

  test("a takeover released before the boot settles never reveals part of the page, and one released after the reveal still restores", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    /* The card opens from onLoaded and the plugin releases it while the boot is still parked on the controller's device fetch. Nothing may appear then: the options
     * and search showing without the header or the sidebar, beneath a loading affordance still on the page, is the half-drawn page this guards against. The boot's own
     * reveal shows the page whole once the fetch lands.
     */
    const devicesGate = Promise.withResolvers();
    let handle = null;
    const orchestrator = new webUiFeatureOptions({

      getControllers: SIDEBAR_HOOKS.getControllers,
      getDevices: async () => {

        await devicesGate.promise;

        return SIDEBAR_HOOKS.getDevices();
      },
      onLoaded: () => (handle = orchestrator.takeover(pluginCard()))
    });

    const showPromise = orchestrator.show(await openTestSession());

    await waitFor(() => handle !== null, { message: "the plugin's card to open from onLoaded" });

    handle.release();

    assert.equal(handle.signal.aborted, true, "precondition: the release ended the takeover");
    assert.ok(bootAffordanceIn(), "precondition: the boot is still open, parked on its device fetch");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "the released regions stay hidden while the boot is open");
    assert.equal(skeleton.headerInfo.style.display, "none", "alongside the header");
    assert.equal(skeleton.sidebar.style.display, "none", "and the sidebar");

    devicesGate.resolve();

    await showPromise;
    await flush();

    assert.ok(bootAffordanceIn() === null, "the boot's reveal takes the frame back");
    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and shows the regions the release left to it");
    assert.equal(skeleton.sidebar.style.display, "", "together with the rest of the page");

    // After the reveal, a takeover's release restores its regions directly.
    const later = orchestrator.takeover(pluginCard());

    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "precondition: a later card holds the area");

    later.release();

    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and its release restores the regions");

    orchestrator.cleanup();
  });

  test("a takeover begun from onLoaded survives the boot carrying its selection onto the controller's own row", async () => {

    using dom = createTestDom();

    const { homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    /* The boot selects the first controller before the model loads, and once that controller's devices land it continues the selection onto the row the plugin's
     * `isController` names. `onLoaded` runs between them, so the card opened there is already standing when the continuation lands - and a continuation
     * is the boot settling where the page rests rather than the user moving, so the card stays.
     */
    let handle = null;
    const orchestrator = new webUiFeatureOptions({

      getControllers: () => ({ controllers: [{ name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      getDevices: async () => ({ devices: [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Hub A", serialNumber: "CTRL-A" }], error: "" }),
      onLoaded: () => (handle = orchestrator.takeover(pluginCard())),
      ui: { isController: (device) => device?.serialNumber === "CTRL-A" }
    });

    await orchestrator.show(await openTestSession());
    await flush();

    assert.equal(readActiveSerial(skeleton.devicesContainer), "CTRL-A", "precondition: the boot continued its selection onto the controller's own row");
    assert.equal(handle.signal.aborted, false, "the takeover is still standing when the load completes");
    assert.ok(document.querySelector("[data-fo-takeover]"), "with its card still on the page");
    assert.deepEqual(contentDisplays(), [ "none", "none", "none" ], "and the regions it holds still stepped aside");

    handle.release();

    assert.deepEqual(contentDisplays(), [ "", "", "" ], "and the release is what reveals the regions the load's own reveal skipped");

    orchestrator.cleanup();
  });

  test("a takeover cycle writes nothing to the host", async () => {

    using dom = createTestDom();

    const { fake, homebridgeGuard } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();

    await orchestrator.show(await openTestSession());
    await flush();

    const writesBefore = fake.observed.updatedConfigs.length;

    const handle = orchestrator.takeover(pluginCard());

    assert.equal(handle.signal.aborted, false, "precondition: the takeover whose cost this row measures is actually standing.");
    assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 1, "precondition: exactly one framework container holds the area.");

    handle.release();

    await settleStaging();

    assert.equal(fake.observed.updatedConfigs.length, writesBefore, "taking the content area is not a configuration edit, so nothing reaches the host for it");

    orchestrator.cleanup();
  });

  test("a takeover neither invents a pending edit nor swallows one", async () => {

    using dom = createTestDom();

    const { fake, homebridgeGuard, skeleton } = arrange();

    using homebridgeInstall = homebridgeGuard;

    const orchestrator = new webUiFeatureOptions();
    const session = await openTestSession();

    /* One option edit, left inside its debounce window, and then a navigate-away that has to flush it. Running the same sequence with and without a takeover in
     * between is the distinguishing input: a takeover that made the page read as having a pending edit would add a write, and one that swallowed the edit would
     * lose one, so the two counts moving apart in either direction is the failure.
     */
    const writesForSequence = async ({ withTakeover }) => {

      const before = fake.observed.updatedConfigs.length;

      await orchestrator.show(session);
      await flush();

      skeleton.configTable.querySelector("details[data-category='Motion'] summary").click();

      const motionCheckbox = skeleton.configTable.querySelector("[id='row-Motion.Detect'] input[type='checkbox']");

      motionCheckbox.checked = !motionCheckbox.checked;
      motionCheckbox.dispatchEvent(new Event("change", { bubbles: true }));

      if(withTakeover) {

        const handle = orchestrator.takeover(pluginCard());

        assert.equal(handle.signal.aborted, false, "precondition: the takeover this sequence puts between the edit and the flush is actually standing.");
        assert.equal(document.querySelectorAll("[data-fo-takeover]").length, 1, "precondition: exactly one framework container holds the area.");

        handle.release();
      }

      await orchestrator.hide();
      await flush();

      return fake.observed.updatedConfigs.length - before;
    };

    const plain = await writesForSequence({ withTakeover: false });
    const withTakeover = await writesForSequence({ withTakeover: true });

    assert.equal(plain, 1, "precondition: the edit alone reaches the host exactly once, through the navigate-away's flush");
    assert.equal(withTakeover, plain, "and a takeover standing between the edit and the flush changes nothing about what the host is told");

    orchestrator.cleanup();
  });
});
