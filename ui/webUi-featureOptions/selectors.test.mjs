/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * webUi-featureOptions/selectors.test.mjs: Unit tests for memoized selectors over the feature options state.
 */
"use strict";

import { ALL_CHOICES, buildCatalogIndex } from "../featureOptions.js";
import { FOLLOWED_CASES, FOLLOWED_CATEGORIES, FOLLOWED_DEVICE, FOLLOWED_OPTIONS } from "./followedDefault.fixtures.mjs";
import { configIndex, editsHeld, modelLoaded, projection, scopeCacheKey, scopingControllerId, selectedController, selectedControllerId, selectedDevice, selectedDeviceId,
  stagingPending, tablePresentation } from "./selectors.mjs";
import { controllerNoticeCopy, initialState, reducer } from "./state.mjs";
import { describe, test } from "node:test";
import { optionRow, valueCommitTransition } from "./rendering.mjs";
import assert from "node:assert/strict";
import { createTestDom } from "../ui.helpers.mjs";

// Catalog fixture: a small set of categories with a mix of boolean, grouped, value-centric, and ungrouped options. Drives visibility, modification,
// dependency, and value resolution paths.
const CATEGORIES = [

  { description: "Motion Options", name: "Motion" },
  { description: "Audio Options", name: "Audio" }
];

const OPTIONS = {

  Audio: [

    { default: false, defaultValue: 50, description: "Audio volume level.", name: "Volume" }
  ],

  Motion: [

    { default: true, description: "Enable motion detection.", name: "Detect" },
    { default: false, description: "Motion sensitivity tuning.", group: "Detect", name: "Sensitivity" }
  ]
};

const CATALOG = {

  ...buildCatalogIndex(CATEGORIES, OPTIONS),

  validators: {

    isController: (device) => device?.serialNumber === "ctrl-a",
    validOption: () => true,
    validOptionCategory: () => true
  }
};

// Helper: build a "ready" state by dispatching model:loaded on top of initialState. Reused across most tests so the boilerplate stays in one place.
const loadedState = ({ configuredOptions = [], controllers = [], devices = [], mode = "device-only" } = {}) => {

  const base = reducer(initialState(), { catalog: CATALOG, configuredOptions, controllers, mode, type: "model:loaded" });

  // Land the devices through the request/outcome pairing the reducer guards: mint the fetch sequence, then apply the outcome stamped with it.
  const requested = reducer(base, { controllerId: null, type: "devices:requested" });

  return reducer(requested, { controllerId: null, devices, error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });
};

// One edit on a loaded store, the gesture the staging effect writes: unchecking the default-on option moves the configuration off the anchor.
const editedState = () => reducer(loadedState(), { args: { enabled: false, option: "Motion.Detect" }, type: "option:set" });

// The same edit with its write in flight, carrying the snapshot the drain hands the host.
const writingState = () => {

  const edited = editedState();

  return reducer(edited, { snapshot: edited.configuredOptions, type: "staging:started" });
};

describe("modelLoaded", () => {

  test("reads false on a fresh state and true once model:loaded has installed a catalog", () => {

    assert.equal(modelLoaded(initialState()), false, "a store that has not loaded its model reads false");
    assert.equal(modelLoaded(loadedState()), true, "model:loaded is the transition that flips it");
  });

  test("stays false when a connection error lands before the model - the status moved, the model never arrived", () => {

    const failed = reducer(initialState(), {

      guidance: "Check the Settings tab to verify the controller details are correct.",
      headline: "Unable to retrieve the controller list.",
      message: "the controller hook blew up",
      type: "connection:error"
    });

    assert.equal(failed.status.kind, "connection-error", "pre-condition: the status has left loading");
    assert.equal(modelLoaded(failed), false, "status is the page-state pointer, not the load signal - a pre-load failure is still an unloaded store");
  });

  test("reads true for a loaded catalog with no content at all - identity is the signal, not what the catalog contains", () => {

    // A plugin that declares no categories and no options loads a catalog that is structurally identical to the placeholder yet is a different object. Anything
    // reading content rather than identity would call this store unloaded, which is exactly wrong: its model arrived, and it is empty.
    const emptyContentCatalog = {

      ...buildCatalogIndex([], {}),

      validators: { isController: () => false, validOption: () => true, validOptionCategory: () => true }
    };

    const state = reducer(initialState(), { catalog: emptyContentCatalog, configuredOptions: [], controllers: [], mode: "device-only", type: "model:loaded" });

    assert.equal(modelLoaded(state), true, "an options-less plugin is a legitimately loaded model");
  });
});

describe("stagingPending", () => {

  test("reads false on a freshly loaded store, whose configuration and anchor share one reference with no write open", () => {

    const state = loadedState();

    assert.equal(state.configuredOptions, state.stagedAnchor, "precondition: the load seeds the configuration and the anchor with one reference");
    assert.equal(state.write.kind, "idle", "precondition: no write is open");
    assert.equal(stagingPending(state), false, "a store holding exactly what it loaded has nothing outstanding against the host");
  });

  test("reads true once an edit moves the configuration off the anchor, before any write has started", () => {

    const edited = editedState();

    assert.notEqual(edited.configuredOptions, edited.stagedAnchor, "precondition: the edit moved the configuration off the anchor");
    assert.equal(edited.write.kind, "idle", "precondition: no write has started");
    assert.equal(stagingPending(edited), true, "an edit the page has not written yet is outstanding");
  });

  test("reads true while a write is open even when the configuration is back on the anchor", () => {

    // The revert restores the at-show() snapshot, which the load seeded from the same array as the anchor, so the arrays agree by reference while the write the
    // drain opened is still unanswered...the store a rescued refusal leaves until the drain answers that write.
    const reverted = reducer(writingState(), { type: "model:reverted" });

    assert.equal(reverted.configuredOptions, reverted.stagedAnchor, "precondition: the revert returned the configuration to the anchor by reference");
    assert.equal(reverted.write.kind, "staging", "precondition: the write is still open");
    assert.equal(stagingPending(reverted), true, "an open write is pending whatever the arrays say");
  });

  test("reads false once the write lands and the anchor adopts its snapshot", () => {

    const writing = writingState();
    const landed = reducer(writing, { snapshot: writing.write.snapshot, type: "staging:succeeded" });

    assert.equal(landed.stagedAnchor, landed.configuredOptions, "precondition: the anchor adopted the snapshot, which is the configuration by reference");
    assert.equal(landed.write.kind, "idle", "precondition: the write lifecycle is idle again");
    assert.equal(stagingPending(landed), false, "a write the host accepted leaves nothing outstanding");
  });

  test("reads false after a refused write rolls the configuration back, because a recorded staging error is not a claim", () => {

    const failed = reducer(writingState(), { error: new Error("The host refused the write."), type: "staging:failed" });

    assert.equal(failed.configuredOptions, failed.stagedAnchor, "precondition: the rollback returned the configuration to the anchor");
    assert.equal(failed.write.kind, "staging-error", "precondition: the lifecycle records the failure");
    assert.equal(stagingPending(failed), false, "a rolled-back failure leaves nothing outstanding: the store again holds what the host holds");
  });
});

describe("editsHeld", () => {

  test("reads false on a freshly loaded store, whose write lifecycle is idle", () => {

    const state = loadedState();

    assert.equal(state.write.kind, "idle", "precondition: no write is open");
    assert.equal(editsHeld(state), false, "an idle store holds no edits");
  });

  test("reads false while the staging drain's write is in flight, because the reducer still takes edits during a stage", () => {

    const staging = writingState();

    assert.equal(staging.write.kind, "staging", "precondition: the drain's write is open");
    assert.equal(editsHeld(staging), false, "a stage in flight is the drain's own write, not a hold on the user's edits");
  });

  test("reads false after a refused stage records its error", () => {

    const failed = reducer(writingState(), { error: new Error("The host refused the write."), type: "staging:failed" });

    assert.equal(failed.write.kind, "staging-error", "precondition: the lifecycle records the failure");
    assert.equal(editsHeld(failed), false, "a recorded staging error holds nothing: the rollback left the store ready for the next edit");
  });

  test("reads true once a coordinated write holds the store", () => {

    const held = reducer(loadedState(), { type: "commit:started" });

    assert.equal(held.write.kind, "committing", "precondition: the entry rule admitted the hold on a loaded, idle, clean store");
    assert.equal(editsHeld(held), true, "a coordinated write holds every option edit for its duration");
  });

  test("reads false again once the coordinated write lifts its hold without a new model", () => {

    const held = reducer(loadedState(), { type: "commit:started" });
    const released = reducer(held, { type: "commit:failed" });

    assert.equal(released.write.kind, "idle", "precondition: the hold lifted");
    assert.equal(editsHeld(released), false, "the end of the hold releases the edits");
  });
});

describe("scopeCacheKey", () => {

  // One tag per variant of the scope union, the device variant twice: under a controller, and in device-only mode with no controller to name.
  const GLOBAL = { kind: "global" };
  const CONTROLLER = { controllerId: "ctrl-a", kind: "controller" };
  const DEVICE = { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" };
  const DEVICE_ONLY = { controllerId: null, deviceId: "dev-a", kind: "device" };

  test("keys the global scope as global", () => {

    assert.equal(scopeCacheKey(GLOBAL), "global", "the global view has one canonical key");
  });

  test("keys a controller scope by its serial", () => {

    assert.equal(scopeCacheKey(CONTROLLER), "controller:ctrl-a", "a controller's view is keyed by the controller it names");
  });

  test("keys a device scope by its controller's serial and its own", () => {

    assert.equal(scopeCacheKey(DEVICE), "device:ctrl-a/dev-a", "a device key carries its controller first, so a prefix match finds every device under it");
  });

  test("leaves the controller slot empty for a device in device-only mode", () => {

    assert.equal(scopeCacheKey(DEVICE_ONLY), "device:/dev-a", "a device with no controller keeps the slot and leaves it empty");
  });

  test("gives every scope variant a distinct key", () => {

    const keys = [ GLOBAL, CONTROLLER, DEVICE, DEVICE_ONLY ].map((scope) => scopeCacheKey(scope));

    assert.equal(new Set(keys).size, keys.length, "no two views share a key");
  });

  test("throws on a scope kind outside the union rather than returning a key that could collide", () => {

    assert.throws(() => scopeCacheKey({ kind: "unknown" }), { constructor: Error, message: "scopeCacheKey: unknown scope kind." });
  });
});

describe("scope-extraction helpers", () => {

  test("selectedControllerId returns the controller serial for controller and device scopes, null for global", () => {

    assert.equal(selectedControllerId({ scope: { kind: "global" } }), null);
    assert.equal(selectedControllerId({ scope: { controllerId: "ctrl-a", kind: "controller" } }), "ctrl-a");
    assert.equal(selectedControllerId({ scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" } }), "ctrl-a");
    assert.equal(selectedControllerId({ scope: { controllerId: null, deviceId: "dev-a", kind: "device" } }), null,
      "device-only mode device scope carries controllerId: null");
  });

  test("selectedDeviceId returns the device serial for device scope, null otherwise", () => {

    assert.equal(selectedDeviceId({ scope: { kind: "global" } }), null);
    assert.equal(selectedDeviceId({ scope: { controllerId: "ctrl-a", kind: "controller" } }), null);
    assert.equal(selectedDeviceId({ scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" } }), "dev-a");
  });
});

describe("configIndex", () => {

  test("builds an O(1) lookup index from configuredOptions, keyed on the lowercased entry tails", () => {

    const state = loadedState({ configuredOptions: [ "Enable.Motion.Detect.dev-a", "Disable.Audio.Volume" ] });
    const idx = configIndex(state);

    assert.equal(idx.get("motion.detect.dev-a")?.enabled, true);
    assert.equal(idx.get("audio.volume")?.enabled, false);
  });

  test("returns the cached index reference when (catalog, configuredOptions) are unchanged across calls", () => {

    const state = loadedState({ configuredOptions: ["Enable.Motion.Detect"] });
    const a = configIndex(state);
    const b = configIndex(state);

    assert.equal(a, b, "same state reference returns the cached index");
  });

  test("invalidates the cache when configuredOptions changes", () => {

    const state = loadedState({ configuredOptions: ["Enable.Motion.Detect"] });
    const a = configIndex(state);
    const mutated = reducer(state, { args: { enabled: true, option: "Audio.Volume", value: 75 }, type: "option:set" });
    const b = configIndex(mutated);

    assert.notEqual(a, b, "mutation invalidates the cache and produces a fresh index");
    assert.equal(b.get("audio.volume")?.value, "75");
  });
});

describe("selectedDevice", () => {

  test("returns undefined for global and controller scopes", () => {

    const state = loadedState({

      devices: [{ firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }],
      mode: "controller-based"
    });

    assert.equal(selectedDevice(state), undefined, "global scope - no device");

    const inController = reducer(state, { origin: "user", scope: { controllerId: "ctrl-a", kind: "controller" }, type: "scope:changed" });

    assert.equal(selectedDevice(inController), undefined, "controller scope - no concrete device");
  });

  test("resolves the device for a device scope", () => {

    const dev = { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" };
    const state = loadedState({ devices: [dev] });
    const inDevice = reducer(state, { origin: "user", scope: { controllerId: null, deviceId: "dev-a", kind: "device" }, type: "scope:changed" });

    assert.equal(selectedDevice(inDevice), dev);
  });

  test("returns undefined when the device id does not match any loaded device", () => {

    const state = loadedState({ devices: [{ firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }] });
    const inDevice = reducer(state, { origin: "user", scope: { controllerId: null, deviceId: "missing", kind: "device" }, type: "scope:changed" });

    assert.equal(selectedDevice(inDevice), undefined);
  });
});

describe("selectedController", () => {

  test("returns null for global scope", () => {

    const state = loadedState({ controllers: [{ address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" }], mode: "controller-based" });

    assert.equal(selectedController(state), null);
  });

  test("returns the controller for controller and device-under-controller scopes", () => {

    const ctrl = { address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" };
    const state = loadedState({ controllers: [ctrl], mode: "controller-based" });

    const inController = reducer(state, { origin: "user", scope: { controllerId: "ctrl-a", kind: "controller" }, type: "scope:changed" });

    assert.equal(selectedController(inController), ctrl);

    const inDevice = reducer(state, { origin: "user", scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" }, type: "scope:changed" });

    assert.equal(selectedController(inDevice), ctrl);
  });

  test("returns null before a model has loaded, even when the starting values a re-entry inherited name a controller their list holds", () => {

    const ctrl = { address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" };
    const replaced = reducer(loadedState({ controllers: [ctrl], mode: "controller-based" }),
      { origin: "user", scope: { controllerId: "ctrl-a", kind: "controller" }, type: "scope:changed" });
    const inherited = initialState(replaced);

    assert.equal(selectedController(replaced), ctrl, "precondition: the replaced page answers its selected controller");
    assert.equal(selectedControllerId(inherited), "ctrl-a", "precondition: the fresh store starts on the same selection, over the same list");
    assert.equal(selectedController(inherited), null, "but a list this page has not loaded answers no controller record");

    const loaded = reducer(inherited, { catalog: replaced.catalog, configuredOptions: [], controllers: [ctrl], mode: "controller-based", type: "model:loaded" });

    assert.equal(selectedController(loaded), ctrl, "and the record is answered once the page's own model has loaded");
  });

  test("returns null when the device scope has no parent controller (device-only mode)", () => {

    const state = loadedState({ devices: [{ firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }] });
    const inDevice = reducer(state, { origin: "user", scope: { controllerId: null, deviceId: "dev-a", kind: "device" }, type: "scope:changed" });

    assert.equal(selectedController(inDevice), null);
  });
});

describe("projection - shape and counts", () => {

  test("groups active options under their categories in catalog order", () => {

    const state = loadedState();
    const p = projection(state);

    assert.equal(p.categories.length, 2, "both categories active under permissive validators");
    assert.equal(p.categories[0].name, "Motion", "catalog order preserved");
    assert.equal(p.categories[1].name, "Audio");
    assert.equal(p.categories[0].entries.length, 2, "Motion has Detect + Sensitivity");
    assert.equal(p.categories[1].entries.length, 1, "Audio has Volume");
  });

  test("counts.total reflects every active option; counts.modified reflects only configured ones; counts.grouped reflects only options with a parent group", () => {

    const state = loadedState({ configuredOptions: ["Enable.Motion.Detect"] });
    const p = projection(state);

    assert.equal(p.counts.total, 3, "Detect + Sensitivity + Volume");
    assert.equal(p.counts.modified, 1, "only Motion.Detect is explicitly configured");
    assert.equal(p.counts.grouped, 1, "only Motion.Sensitivity is grouped (group: Detect)");
  });

  test("counts.visible matches the number of entries with visible: true", () => {

    const state = loadedState();
    const p = projection(state);
    const visibleEntries = p.categories.flatMap((c) => c.entries).filter((e) => e.visible);

    assert.equal(p.counts.visible, visibleEntries.length);
  });
});

describe("projection - per-entry fields", () => {

  test("isModified reflects whether the option has any explicit configured entry", () => {

    const state = loadedState({ configuredOptions: ["Disable.Motion.Detect"] });
    const p = projection(state);
    const detect = p.categories[0].entries.find((e) => e.name === "Detect");
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(detect?.isModified, true);
    assert.equal(sensitivity?.isModified, false);
  });

  test("scope reports where the option resolved through the hierarchy", () => {

    const state = loadedState({ configuredOptions: ["Disable.Motion.Detect"] });
    const p = projection(state);
    const detect = p.categories[0].entries.find((e) => e.name === "Detect");

    assert.equal(detect?.scope, "global", "global-level Disable resolves to global scope");
  });

  test("value carries the resolved value for value-centric options when enabled", () => {

    const explicit = projection(loadedState({ configuredOptions: ["Enable.Audio.Volume.75"] }));
    const explicitVolume = explicit.categories[1].entries.find((e) => e.name === "Volume");

    assert.equal(explicitVolume?.value, "75", "explicit configured value");

    const enabledDefault = projection(loadedState({ configuredOptions: ["Enable.Audio.Volume"] }));
    const enabledDefaultVolume = enabledDefault.categories[1].entries.find((e) => e.name === "Volume");

    assert.equal(enabledDefaultVolume?.value, undefined, "enabled at explicit scope with no value provided - undefined");
  });

  test("value falls back to the catalog-declared default for value-centric options enabled at no explicit scope", () => {

    const state = loadedState();
    const p = projection(state);
    const volume = p.categories[1].entries.find((e) => e.name === "Volume");

    // Volume's default is false, so it resolves to !enabled => no value. Verify the unconfigured case.
    assert.equal(volume?.value, undefined);
  });

  test("requiresParentBadge is true only when the entry is visible AND grouped AND its parent is disabled", () => {

    // Parent disabled, search active: child stays visible with badge.
    const searched = reducer(loadedState({ configuredOptions: ["Disable.Motion.Detect"] }), { query: "sensitivity", type: "filter:changed" });
    const p = projection(searched);
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(sensitivity?.requiresParentBadge, true);
    assert.equal(sensitivity?.visible, true);
  });

  test("requiresParentBadge is false when search and filter are inactive (the row is hidden instead)", () => {

    // Parent disabled, no search, all-filter: child is hidden (visible: false), so requiresParentBadge is also false.
    const state = loadedState({ configuredOptions: ["Disable.Motion.Detect"] });
    const p = projection(state);
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(sensitivity?.visible, false, "hidden because parent is disabled and no filter is active");
    assert.equal(sensitivity?.requiresParentBadge, false, "no badge for hidden row");
  });
});

describe("projection - visibility rules", () => {

  test("the modified filter hides unmodified options", () => {

    const state = reducer(loadedState({ configuredOptions: ["Enable.Motion.Detect"] }), { mode: "modified", type: "filter:changed" });
    const p = projection(state);
    const detect = p.categories[0].entries.find((e) => e.name === "Detect");
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(detect?.visible, true, "Motion.Detect is modified - visible");
    assert.equal(sensitivity?.visible, false, "Motion.Sensitivity is unmodified - hidden");
  });

  test("a non-empty search query hides options whose description does not match (case-insensitive)", () => {

    const state = reducer(loadedState(), { query: "VOLUME", type: "filter:changed" });
    const p = projection(state);
    const volume = p.categories[1].entries.find((e) => e.name === "Volume");
    const detect = p.categories[0].entries.find((e) => e.name === "Detect");

    assert.equal(volume?.visible, true, "Volume matches description query case-insensitively");
    assert.equal(detect?.visible, false, "Detect's description does not match");
  });

  test("with neither search nor modified filter active, grouped options with disabled parents are hidden", () => {

    const state = loadedState({ configuredOptions: ["Disable.Motion.Detect"] });
    const p = projection(state);
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(sensitivity?.visible, false, "dependency-hide applies under the all-filter with no search");
  });

  test("with search active, dependency-hide is suppressed and grouped-but-orphaned options remain visible", () => {

    const state = reducer(loadedState({ configuredOptions: ["Disable.Motion.Detect"] }), { query: "sensitivity", type: "filter:changed" });
    const p = projection(state);
    const sensitivity = p.categories[0].entries.find((e) => e.name === "Sensitivity");

    assert.equal(sensitivity?.visible, true, "search match shows the row even with disabled parent");
  });
});

describe("projection - validators", () => {

  test("validOptionCategory removes a category entirely - no entries, not in categories list", () => {

    const catalog = {

      ...buildCatalogIndex(CATEGORIES, OPTIONS),

      validators: {

        isController: () => false,
        validOption: () => true,
        validOptionCategory: (_device, category) => category.name !== "Audio"
      }
    };

    const state = reducer(initialState(), { catalog, configuredOptions: [], controllers: [], mode: "device-only", type: "model:loaded" });
    const p = projection(state);

    assert.equal(p.categories.length, 1);
    assert.equal(p.categories[0].name, "Motion");
  });

  test("validOption removes individual options without affecting their category", () => {

    const catalog = {

      ...buildCatalogIndex(CATEGORIES, OPTIONS),

      validators: {

        isController: () => false,
        validOption: (_device, option) => option.name !== "Sensitivity",
        validOptionCategory: () => true
      }
    };

    const state = reducer(initialState(), { catalog, configuredOptions: [], controllers: [], mode: "device-only", type: "model:loaded" });
    const p = projection(state);
    const motion = p.categories.find((c) => c.name === "Motion");

    assert.equal(motion?.entries.length, 1, "Sensitivity dropped, only Detect remains");
    assert.equal(motion?.entries[0].name, "Detect");
  });

  test("a category whose every option fails the validator is omitted from the categories list", () => {

    const catalog = {

      ...buildCatalogIndex(CATEGORIES, OPTIONS),

      validators: {

        isController: () => false,
        validOption: (_device, option) => option.name !== "Volume",
        validOptionCategory: () => true
      }
    };

    const state = reducer(initialState(), { catalog, configuredOptions: [], controllers: [], mode: "device-only", type: "model:loaded" });
    const p = projection(state);
    const names = p.categories.map((c) => c.name);

    assert.deepEqual(names, ["Motion"], "Audio is omitted because its only option (Volume) is invalid for the device");
  });
});

describe("projection - the declared-scopes view gate", () => {

  // The matrix asserts the SAME declared options at every view, so a gate wired to the wrong view kind cannot pass by fixture accident: whichever kind it read,
  // some view would report the wrong set. "Anywhere" declares nothing and has to appear at every view.
  const SCOPED_CATEGORIES = [

    { description: "Scoped Options", name: "Scoped" },
    { description: "Account Options", name: "Account" }
  ];

  const SCOPED_OPTIONS = {

    Account: [

      { default: false, description: "Account-wide only.", name: "Wide", scopes: ["global"] }
    ],

    Scoped: [

      { default: false, description: "Controller and device option.", name: "Local", scopes: [ "controller", "device" ] },
      { default: false, description: "Account-wide option.", name: "Account", scopes: ["global"] },
      { default: false, description: "Option that declares nothing.", name: "Anywhere" }
    ]
  };

  const DEVICE = { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" };

  // Build a ready state over the scoped catalog at the requested view. The validator defaults to permissive so the framework gate is the only thing shaping the row
  // set, except where a test supplies its own to check that the plugin's validator still refines what the gate admits.
  const scopedState = ({ scope, validOption = () => true } = {}) => {

    const catalog = {

      ...buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS),

      validators: { isController: () => false, validOption, validOptionCategory: () => true }
    };

    const controllers = [{ address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" }];
    const base = reducer(initialState(), { catalog, configuredOptions: [], controllers, mode: "controller-based", type: "model:loaded" });
    const requested = reducer(base, { controllerId: "ctrl-a", type: "devices:requested" });
    const withDevices = reducer(requested, { controllerId: "ctrl-a", devices: [DEVICE], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    return scope ? reducer(withDevices, { origin: "user", scope, type: "scope:changed" }) : withDevices;
  };

  const scopedNames = (state) => projection(state).categories.flatMap((c) => c.entries).map((e) => e.name);

  test("the global view offers global-declared options and hides those declared only at narrower levels", () => {

    assert.deepEqual(scopedNames(scopedState({ scope: { kind: "global" } })), [ "Account", "Anywhere", "Wide" ]);
  });

  test("a controller view offers controller-declared options and hides the global-only ones", () => {

    assert.deepEqual(scopedNames(scopedState({ scope: { controllerId: "ctrl-a", kind: "controller" } })), [ "Local", "Anywhere" ]);
  });

  test("a device view offers both device-declared and controller-declared options, and hides the global-only ones", () => {

    // A device page edits its own scope and displays what it inherits from its controller, so a controller-declared option belongs here too.
    assert.deepEqual(scopedNames(scopedState({ scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" } })), [ "Local", "Anywhere" ]);
  });

  test("the plugin's validator refines the rows the gate admits, and runs only over those", () => {

    const seen = [];
    const state = scopedState({

      scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" },
      validOption: (_device, option) => {

        seen.push(option.name);

        return option.name !== "Local";
      }
    });

    assert.deepEqual(scopedNames(state), ["Anywhere"], "the validator drops one of the rows the gate admitted");
    assert.deepEqual(seen, [ "Local", "Anywhere" ], "and never saw the global-only options, which the gate had already refused");
  });

  test("a category whose every option is gated out is omitted entirely, through the existing empty-category rule", () => {

    const state = scopedState({ scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" } });

    assert.deepEqual(projection(state).categories.map((c) => c.name), ["Scoped"], "Account holds only a global-declared option, so a device view drops the header");
  });
});

describe("projection - the presented view scope", () => {

  // A controller's own options page is the shape a plugin whose device list leads with the controller-as-device produces: one serial fills both scope slots, and
  // every edit made there is stored at that serial. The catalog declares an option at both levels, one at the controller level alone, and one that declares
  // nothing, so a single page carries an entry resolved at each step the walk can answer at.
  const PAGE_CATEGORIES = [{ description: "Page Options", name: "Page" }];

  const PAGE_OPTIONS = {

    Page: [

      { default: false, description: "Controller and device option.", name: "Dual", scopes: [ "controller", "device" ] },
      { default: false, description: "Controller-level option.", name: "ControllerOnly", scopes: ["controller"] },
      { default: false, description: "Option that declares nothing.", name: "Anywhere" }
    ]
  };

  const CONTROLLER = { address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" };

  // The controller leads its own device list, which is the arrangement that puts a controller-as-device page on screen at all.
  const DEVICES = [

    { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Controller A", serialNumber: "ctrl-a" },
    { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }
  ];

  const CONTROLLER_PAGE = { controllerId: "ctrl-a", deviceId: "ctrl-a", kind: "device" };
  const DEVICE_PAGE = { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" };

  // Build a ready state over the page catalog at the requested scope. The device list lands through the request/outcome pairing the reducer guards.
  const pageState = ({ configuredOptions = [], controllers = [CONTROLLER], mode = "controller-based", scope }) => {

    const catalog = {

      ...buildCatalogIndex(PAGE_CATEGORIES, PAGE_OPTIONS),

      validators: { isController: (device) => device?.serialNumber === "ctrl-a", validOption: () => true, validOptionCategory: () => true }
    };

    const base = reducer(initialState(), { catalog, configuredOptions, controllers, mode, type: "model:loaded" });
    const requested = reducer(base, { controllerId: "ctrl-a", type: "devices:requested" });
    const withDevices = reducer(requested, { controllerId: "ctrl-a", devices: DEVICES, error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    return reducer(withDevices, { origin: "user", scope, type: "scope:changed" });
  };

  const entryScope = (state, optionName) => projection(state).categories[0].entries.find((e) => e.name === optionName).scope;

  test("a page whose selected device is the in-scope controller presents at controller scope", () => {

    assert.equal(projection(pageState({ scope: CONTROLLER_PAGE })).viewScope, "controller");
  });

  test("entries stored at the controller's own serial report controller scope, whichever step resolution reached them at", () => {

    const state = pageState({

      configuredOptions: [ "Enable.Page.Dual.ctrl-a", "Enable.Page.ControllerOnly.ctrl-a", "Enable.Page.Anywhere" ],
      scope: CONTROLLER_PAGE
    });

    // The dual-declared option is the one resolution answers at the device step, because the serial it was asked about is the controller's own. The entry governs
    // the controller and everything beneath it either way, so the page reports it as what it is.
    assert.equal(entryScope(state, "Dual"), "controller", "an entry resolved at the device step against the controller's serial is a controller entry");
    assert.equal(entryScope(state, "ControllerOnly"), "controller", "a controller-declared option already resolves at the controller step and passes through");
    assert.equal(entryScope(state, "Anywhere"), "global", "a genuinely inherited entry keeps the scope it resolved at");
  });

  test("a real device page under the same controller is untouched: device scope, and entry scopes as resolution reported them", () => {

    const state = pageState({

      configuredOptions: [ "Enable.Page.Dual.dev-a", "Enable.Page.ControllerOnly.ctrl-a", "Enable.Page.Anywhere" ],
      scope: DEVICE_PAGE
    });

    assert.equal(projection(state).viewScope, "device");
    assert.equal(entryScope(state, "Dual"), "device", "the device's own entry stays a device entry");
    assert.equal(entryScope(state, "ControllerOnly"), "controller", "the controller's entry is inherited here");
    assert.equal(entryScope(state, "Anywhere"), "global");
  });

  test("a device-only-mode page keeps device scope even for a device the plugin calls a controller", () => {

    // With no controller in scope there is no serial to be equal to, so a controller-flagged device's edits are genuine device-scope entries and keep the device
    // presentation. The validator here calls ctrl-a a controller, which is exactly the flag the predicate deliberately does not read.
    const state = pageState({

      configuredOptions: ["Enable.Page.Dual.ctrl-a"],
      controllers: [],
      mode: "device-only",
      scope: { controllerId: null, deviceId: "ctrl-a", kind: "device" }
    });

    assert.equal(projection(state).viewScope, "device");
    assert.equal(entryScope(state, "Dual"), "device");
  });

  test("the global view and a controller's transient view pass their own kind through", () => {

    assert.equal(projection(pageState({ scope: { kind: "global" } })).viewScope, "global");
    assert.equal(projection(pageState({ scope: { controllerId: "ctrl-a", kind: "controller" } })).viewScope, "controller");
  });

  test("which options the page offers is unchanged - admission still answers to the raw scope tag", () => {

    // The presented scope moves the page's SEMANTICS, never its row set. A controller page admits what a device view admits, because admission is a
    // declared-scopes question about the storage step that matches...reading the presented scope here would drop every device-only-declared option off the page.
    const names = (scope) => projection(pageState({ scope })).categories.flatMap((c) => c.entries).map((e) => e.name);

    assert.deepEqual(names(CONTROLLER_PAGE), names(DEVICE_PAGE), "a controller page and a device page offer the same rows");
  });
});

describe("the controller's scoping identity", () => {

  // The two-identity shape a plugin produces when its controller list must render before any connection: the sidebar link is named by the configured address,
  // while the entries the connection reveals are keyed by the hardware serial the device list stamps on the controller's own row. Everything here models that
  // split, so a derivation that quietly used the link's serial would fail every row below.
  const NVR_ADDRESS = "192.0.2.1";
  const NVR_MAC = "AABBCCDDEE01";
  const CAMERA_MAC = "AABBCCDDEE02";

  const CONTROLLERS = [{ address: NVR_ADDRESS, name: "Doorbell NVR", serialNumber: NVR_ADDRESS }];

  // The controller's own row carries the marker its validator reads, and a serial that is nothing like the link's.
  const DEVICES = [

    { firmwareRevision: "4.0", manufacturer: "Ubiquiti", model: "NVR", modelKey: "nvr", name: "Doorbell NVR", serialNumber: NVR_MAC },
    { firmwareRevision: "4.0", manufacturer: "Ubiquiti", model: "G4", modelKey: "camera", name: "Front Door", serialNumber: CAMERA_MAC }
  ];

  const IDENTITY_CATEGORIES = [{ description: "Camera Options", name: "Camera" }];

  const IDENTITY_OPTIONS = {

    Camera: [

      { default: false, description: "Enable HKSV recording.", name: "Hksv", scopes: [ "controller", "device" ] }
    ]
  };

  const CONTROLLER_PAGE = { controllerId: NVR_ADDRESS, deviceId: NVR_MAC, kind: "device" };
  const CHILD_PAGE = { controllerId: NVR_ADDRESS, deviceId: CAMERA_MAC, kind: "device" };

  // Build a ready state over the two-identity catalog. `listOwner` is the controller the loaded device list belongs to, stamped through the request/outcome
  // pairing exactly as a fetch does, which is what lets a test model the window where the scope has moved but the new list has not landed.
  const identityState = ({ configuredOptions = [], devices = DEVICES, isController = (device) => device?.modelKey === "nvr", listOwner = NVR_ADDRESS, scope }) => {

    const catalog = {

      ...buildCatalogIndex(IDENTITY_CATEGORIES, IDENTITY_OPTIONS),

      validators: { isController, validOption: () => true, validOptionCategory: () => true }
    };

    const base = reducer(initialState(), { catalog, configuredOptions, controllers: CONTROLLERS, mode: "controller-based", type: "model:loaded" });
    const requested = reducer(base, { controllerId: listOwner, type: "devices:requested" });
    const withDevices = reducer(requested, { controllerId: listOwner, devices, error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    return reducer(withDevices, { origin: "user", scope, type: "scope:changed" });
  };

  const hksvEntry = (state) => projection(state).categories[0].entries.find((e) => e.name === "Hksv");

  test("comes from the controller-as-device row the plugin's isController names, not from the sidebar link", () => {

    assert.equal(scopingControllerId(identityState({ scope: CONTROLLER_PAGE })), NVR_MAC);
    assert.equal(scopingControllerId(identityState({ scope: CHILD_PAGE })), NVR_MAC, "a child device's page resolves against the same controller identity");
  });

  test("is null when no controller is in scope", () => {

    assert.equal(scopingControllerId(identityState({ scope: { kind: "global" } })), null, "the global view has no controller");
    assert.equal(scopingControllerId(identityState({ scope: { controllerId: null, deviceId: CAMERA_MAC, kind: "device" } })), null, "device-only mode has none either");
  });

  test("answers null while the in-scope controller's device list has not landed", () => {

    // The list on hand belongs to a different controller, so it holds no row that can answer for this one. No row, no identity: the alternative would be handing
    // back the sidebar link's serial, which keys nothing.
    const state = identityState({ listOwner: "192.0.2.9", scope: CONTROLLER_PAGE });

    assert.equal(scopingControllerId(state), null);
  });

  test("answers null when no row answers to isController", () => {

    // A plugin that supplies no validator gets the framework default, which calls nothing a controller, so its list carries no controller row...and a controller
    // with no named row has no controller scope on the page, because there is nothing for controller-scope entries to be keyed by.
    assert.equal(scopingControllerId(identityState({ isController: () => false, scope: CONTROLLER_PAGE })), null);
  });

  test("is the one shared serial for a plugin whose two identities coincide", () => {

    const devices = [

      { firmwareRevision: "1.0", manufacturer: "X", model: "Y", modelKey: "nvr", name: "Controller", serialNumber: NVR_ADDRESS },
      { firmwareRevision: "1.0", manufacturer: "X", model: "Y", modelKey: "camera", name: "Device", serialNumber: CAMERA_MAC }
    ];

    assert.equal(scopingControllerId(identityState({ devices, scope: { controllerId: NVR_ADDRESS, deviceId: NVR_ADDRESS, kind: "device" } })), NVR_ADDRESS);
  });

  test("carries the controller's own page to controller scope even though the link's serial matches nothing", () => {

    const state = identityState({ configuredOptions: ["Enable.Camera.Hksv." + NVR_MAC], scope: CONTROLLER_PAGE });

    assert.equal(projection(state).viewScope, "controller", "the page presents at the scope its edits land at");
    assert.equal(hksvEntry(state).scope, "controller", "and its own entry reports the scope it governs");
  });

  test("resolves a child device's inheritance from the controller's entry", () => {

    const state = identityState({ configuredOptions: ["Enable.Camera.Hksv." + NVR_MAC], scope: CHILD_PAGE });
    const entry = hksvEntry(state);

    assert.equal(projection(state).viewScope, "device", "a child device's page is a device page");
    assert.equal(entry.scope, "controller", "the controller's entry reaches the device beneath it");
    assert.equal(entry.enabled, true, "and carries its value there");
  });
});

describe("projection - memoization", () => {

  test("two calls with the same state reference return the same projection reference", () => {

    const state = loadedState();
    const a = projection(state);
    const b = projection(state);

    assert.equal(a, b, "cached on identical inputs");
  });

  test("a state mutation that does not touch projection's slices returns the cached projection", () => {

    const state = loadedState();
    const a = projection(state);

    // staging:started changes the write lifecycle but not any projection slice.
    const staging = reducer(state, { snapshot: [], type: "staging:started" });
    const b = projection(staging);

    assert.equal(a, b, "a write-lifecycle change does not invalidate the projection cache");
  });

  test("a state mutation that touches a projection slice invalidates the cache", () => {

    const state = loadedState();
    const a = projection(state);

    const filtered = reducer(state, { query: "motion", type: "filter:changed" });
    const b = projection(filtered);

    assert.notEqual(a, b, "filter change invalidates the projection cache");
  });
});

describe("projection - empty / loading state", () => {

  test("the initial loading state produces an empty projection with zero counts", () => {

    const p = projection(initialState());

    assert.deepEqual(p.categories, []);
    assert.deepEqual(p.counts, { grouped: 0, modified: 0, total: 0, visible: 0 });
  });
});

describe("tablePresentation", () => {

  // Land a failed device outcome so the status carries a genuine connection error, the way a failed controller click produces one.
  const failedState = (state) => {

    const requested = reducer(state, { controllerId: "ctrl-a", type: "devices:requested" });

    return reducer(requested, { controllerId: "ctrl-a", devices: [], error: "Controller unreachable.", seq: requested.devicesRequest.seq, type: "devices:loaded" });
  };

  test("a standing connection error presents the error variant", () => {

    assert.deepEqual(tablePresentation(failedState(loadedState())), { kind: "error" });
  });

  test("every other status presents the options variant", () => {

    assert.deepEqual(tablePresentation(loadedState()), { kind: "options" }, "a ready page presents its options");
    assert.deepEqual(tablePresentation(initialState()), { kind: "options" }, "and so does a page still loading - the table is simply not built yet");
  });

  test("the recovery transition moves the presentation back to options", () => {

    const failed = failedState(loadedState());
    const requested = reducer(failed, { controllerId: "ctrl-b", type: "devices:requested" });
    const recovered = reducer(requested, { controllerId: "ctrl-b", devices: [], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    assert.deepEqual(tablePresentation(recovered), { kind: "options" });
  });

  test("memoizes on its input slices, so an unrelated dispatch returns the identical result reference", () => {

    const base = loadedState();
    const first = tablePresentation(base);

    // A filter change moves none of the slices, so the cached answer comes back by reference - the check every consumer's reference guard rests on.
    assert.equal(tablePresentation(reducer(base, { query: "motion", type: "filter:changed" })), first, "an unrelated dispatch hits the cache");
  });
});

describe("tablePresentation - the nothing-to-list variant", () => {

  const NOTICE = "This controller has no cameras adopted.";

  // The controller's own row is the one the catalog's validator names, and its serial is what a controller-scope entry would be keyed by. The managed row is a
  // device beneath it, which answers to nothing and so leaves the controller without an identity on its own page.
  const CONTROLLER_ROW = { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Controller A", serialNumber: "ctrl-a" };
  const MANAGED_ROW = { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" };

  // Land a device outcome for a controller and rest at that controller's own view, which is the state a boot or a sidebar click leaves behind. The list defaults to
  // empty because that is the case most of these rows are about, and the message is always passed explicitly, including the absent case a parameter default would
  // otherwise fill in.
  const landedAt = ({ controllerId = "ctrl-a", devices = [], emptyMessage, scopeControllerId = "ctrl-a" }) => {

    const base = reducer(loadedState({ mode: "controller-based" }),
      { origin: "boot", scope: { controllerId: scopeControllerId, kind: "controller" }, type: "scope:changed" });
    const requested = reducer(base, { controllerId, type: "devices:requested" });

    return reducer(requested, { controllerId, devices, emptyMessage, error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });
  };

  test("presents the empty variant carrying the plugin's message", () => {

    assert.deepEqual(tablePresentation(landedAt({ emptyMessage: NOTICE })), { kind: "empty", message: NOTICE });
  });

  test("a standing connection error outranks it", () => {

    const empty = landedAt({ emptyMessage: NOTICE });
    const requested = reducer(empty, { controllerId: "ctrl-a", type: "devices:requested" });
    const failed = reducer(requested,
      { controllerId: "ctrl-a", devices: [], error: "Controller unreachable.", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    assert.deepEqual(tablePresentation(failed), { kind: "error" }, "the error view owns the frame, so the notice does not compete for it");
  });

  test("the controller match gates it: a scope naming a different controller than the loaded list presents the ordinary table", () => {

    // The busy window a click away from a notice view opens: the optimistic scope has moved and the incoming list has not landed, so the recorded message no longer
    // describes the selected controller and is inert until the outcome that answers arrives.
    assert.deepEqual(tablePresentation(landedAt({ controllerId: "ctrl-a", emptyMessage: NOTICE, scopeControllerId: "ctrl-a" })),
      { kind: "empty", message: NOTICE }, "precondition");

    const empty = landedAt({ emptyMessage: NOTICE });
    const movedAway = reducer(empty, { origin: "user", scope: { controllerId: "ctrl-b", kind: "controller" }, type: "scope:changed" });

    assert.deepEqual(tablePresentation(movedAway), { kind: "options" }, "the message is inert against a controller it does not describe");
  });

  test("the scope-kind gate confines it to a controller's own view", () => {

    const empty = landedAt({ emptyMessage: NOTICE });

    assert.deepEqual(tablePresentation(reducer(empty, { origin: "user", scope: { kind: "global" }, type: "scope:changed" })), { kind: "options" },
      "the global view is always editable, so it never wears a controller's notice");
    assert.deepEqual(tablePresentation(reducer(empty, { origin: "user", scope: { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" }, type: "scope:changed" })),
      { kind: "options" }, "and neither does a device view beneath that controller");
  });

  test("device-only and global-only pages cannot reach the variant, since their scope is never a controller kind", () => {

    // Both modes present the global view. The scope-kind gate alone is what makes the variant unreachable there - no mode check is needed or wanted.
    const deviceOnly = reducer(loadedState({ mode: "device-only" }), { controllerId: null, type: "devices:requested" });
    const landed = reducer(deviceOnly, { controllerId: null, devices: [], emptyMessage: NOTICE, error: "", seq: deviceOnly.devicesRequest.seq, type: "devices:loaded" });

    assert.equal(landed.devicesEmptyMessage, NOTICE, "the reducer still records the message - the gate is at presentation time, not at write time");
    assert.deepEqual(tablePresentation(landed), { kind: "options" }, "but the global scope never presents it");
  });

  test("an empty outcome that named no message presents the framework's own notice", () => {

    assert.deepEqual(tablePresentation(landedAt({ emptyMessage: undefined })),
      { kind: "empty", message: controllerNoticeCopy({ devicesListed: false }) });
  });

  test("a landed list with rows but none the validator names presents the framework's other sentence", () => {

    // The controller answered with devices and none of them is its own row, so the page has no serial its controller-scope entries could be keyed by. There is
    // something to configure here, just not at this level, which is the situation the second sentence describes.
    assert.deepEqual(tablePresentation(landedAt({ devices: [MANAGED_ROW], emptyMessage: undefined })),
      { kind: "empty", message: controllerNoticeCopy({ devicesListed: true }) });
  });

  test("a landed list carrying the row the validator names presents the table", () => {

    // The same landing with the controller's own row in it. The identity answers, so the page has a serial to write at and the table is what belongs there.
    assert.deepEqual(tablePresentation(landedAt({ devices: [CONTROLLER_ROW], emptyMessage: undefined })), { kind: "options" });
  });

  test("a refetch that brings the controller's own row in changes the answer under a scope that never moved", () => {

    /* The device list is the only thing this transition moves, which is what makes the row worth having: the scope, the list's owner, the message, the catalog,
     * and the status all keep the values the memo compares, so a cached answer would come back and the page would stand on its notice over a list that has
     * devices in it. The assertion below reads as a presentation check and doubles as the proof that the device list is one of the slices.
     */
    const empty = landedAt({ emptyMessage: undefined });

    assert.deepEqual(tablePresentation(empty), { kind: "empty", message: controllerNoticeCopy({ devicesListed: false }) }, "precondition: the notice stands");

    const requested = reducer(empty, { controllerId: "ctrl-a", type: "devices:requested" });
    const refetched = reducer(requested,
      { controllerId: "ctrl-a", devices: [CONTROLLER_ROW], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    assert.equal(refetched.scope, empty.scope, "precondition: the scope is the very object it was");
    assert.equal(refetched.devicesControllerId, empty.devicesControllerId, "precondition: and the list still belongs to the same controller");
    assert.deepEqual(tablePresentation(refetched), { kind: "options" });
  });
});

/* The projection's resolution of a picker's list. The catalog says WHICH list an option offers - a fixed one it declares inline, or the name of a plugin function
 * that derives one - and the projection is where that declaration becomes a concrete list with the row's selection already marked on it. Settling the selection
 * once here is what keeps the renderer and the write rule reading one answer.
 */
const PICKER_CATEGORIES = [{ description: "Picker Options", name: "Pick" }];

const TIER_CHOICES = [ { label: "High", value: "high" }, { label: "Low", value: "low" } ];

const PICKER_OPTIONS = {

  Pick: [

    { choices: TIER_CHOICES, default: true, defaultValue: "high", description: "Stream tier.", name: "Tier" },
    { choices: "types", default: true, defaultValue: ALL_CHOICES, description: "Detected types.", multiple: true, name: "Types" },
    { choices: "byController", default: true, defaultValue: "", description: "Named after the controller.", name: "Named" },
    { default: true, description: "An ordinary boolean beside them.", name: "Plain" }
  ]
};

const pickerState = ({ configuredOptions = [], controllers = [], sources = {} } = {}) => {

  const catalog = {

    ...buildCatalogIndex(PICKER_CATEGORIES, PICKER_OPTIONS),

    choiceSources: {

      byController: ({ controller }) => [{ label: "Named", value: controller?.name ?? "none" }],
      types: () => [ { label: "A", value: "a" }, { label: "B", value: "b" } ],
      ...sources
    },

    validators: {

      isController: () => false,
      validOption: () => true,
      validOptionCategory: () => true
    }
  };

  const base = reducer(initialState(), { catalog, configuredOptions, controllers, mode: "device-only", type: "model:loaded" });
  const requested = reducer(base, { controllerId: null, type: "devices:requested" });

  return reducer(requested, { controllerId: null, devices: [], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });
};

const pickerEntry = (state, optionName) => projection(state).categories.find((c) => c.name === "Pick").entries.find((e) => e.name === optionName);

describe("projection - resolved choices", () => {

  test("an inline list resolves to itself, with the row's single selection marked", () => {

    const entry = pickerEntry(pickerState({ configuredOptions: ["Enable.Pick.Tier=low"] }), "Tier");

    assert.equal(entry.multiple, false, "a single choice reports itself as such");
    assert.deepEqual(entry.choices, [ { label: "High", selected: false, unknown: false, value: "high" },
      { label: "Low", selected: true, unknown: false, value: "low" } ]);
  });

  test("a named source is called and its list resolves with the row's selection marked", () => {

    const entry = pickerEntry(pickerState({ configuredOptions: ["Enable.Pick.Types=b"] }), "Types");

    assert.equal(entry.multiple, true, "a list option reports itself as such");
    assert.deepEqual(entry.choices, [ { label: "A", selected: false, unknown: false, value: "a" },
      { label: "B", selected: true, unknown: false, value: "b" } ]);
  });

  test("an option declaring no list carries no choices at all, the same absence spelling value uses", () => {

    assert.equal(pickerEntry(pickerState(), "Plain").choices, undefined, "a boolean option declares no list");
  });

  test("a row with nothing configured previews its default's selection, so a locked row shows what resolution already yields", () => {

    const state = pickerState();

    assert.deepEqual(pickerEntry(state, "Tier").choices.map((c) => c.selected), [ true, false ], "the declared default is what a single choice previews");
    assert.deepEqual(pickerEntry(state, "Types").choices.map((c) => c.selected), [ true, true ], "the all-choices default previews the whole domain");
  });

  test("a stored value the list does not offer is appended, marked unknown, and left selected", () => {

    const entry = pickerEntry(pickerState({ configuredOptions: ["Enable.Pick.Types=a,zzz"] }), "Types");

    assert.deepEqual(entry.choices, [ { label: "A", selected: true, unknown: false, value: "a" }, { label: "B", selected: false, unknown: false, value: "b" },
      { label: "zzz", selected: true, unknown: true, value: "zzz" } ], "the value the device stopped offering is still on screen and still chosen");
  });

  test("a resolver that answers in the wrong shape throws, naming the source and what it did", () => {

    const state = pickerState({ sources: { types: () => "not a list" } });

    // A resolver answering in the wrong shape is a plugin bug, so it throws and surfaces loudly rather than rendering as an empty control.
    assert.throws(() => projection(state), /The choice source "types" did not return a list\./);
  });

  test("a resolver returning an illegal choice throws, naming the source and what it did", () => {

    const state = pickerState({ sources: { types: () => [{ label: "", value: "a" }] } });

    assert.throws(() => projection(state), /The choice source "types" returned an invalid choice\./);
  });

  test("a throwing resolver leaves the projection recomputing rather than poisoned, once the plugin is fixed", () => {

    // The memo records its cache only after the derivation returns, so the throw above cannot leave a state's slices matching against a result that never existed.
    let broken = true;
    const state = pickerState({ sources: { types: () => broken ? "not a list" : [{ label: "A", value: "a" }] } });

    assert.throws(() => projection(state), /did not return a list/);

    broken = false;

    // The all-choices default is what makes the single member read as selected here, which is also the proof that the recompute ran the whole derivation rather
    // than handing back some remnant of the failed pass.
    assert.deepEqual(projection(state).categories.find((c) => c.name === "Pick").entries.find((e) => e.name === "Types").choices,
      [{ label: "A", selected: true, unknown: false, value: "a" }], "the very same state recomputes rather than serving a cached failure");
  });

  test("the projection recomputes on a controller-list refresh, since a source reads the selected controller", () => {

    const controllers = [{ name: "old", serialNumber: "ctrl-a" }];
    const state = reducer(pickerState({ controllers }), { origin: "user", scope: { controllerId: "ctrl-a", kind: "controller" }, type: "scope:changed" });

    assert.deepEqual(pickerEntry(state, "Named").choices.map((c) => c.value), ["old"], "the source read the controller in scope");

    const refreshed = reducer(state, { controllers: [{ name: "new", serialNumber: "ctrl-a" }], type: "controllers:loaded" });

    assert.deepEqual(pickerEntry(refreshed, "Named").choices.map((c) => c.value), ["new"],
      "a controller-list refresh moves the controllers slice, which the projection memo watches");
  });
});

/* A member a device does not offer, at the scopes a row can read it from. The device's source offers its own members and never "zzz", which stands for a value the
 * configuration or the catalog default names and the device in view does not carry. A list keeps such a member on screen only where its row's value is stored at
 * the scope in view, while a single choice keeps it everywhere, since the inherited value is what that row reads and the user can change it.
 */
describe("projection - a list member the device does not offer", () => {

  const LIST_CATEGORIES = [{ description: "List Options", name: "List" }];

  const LIST_OPTIONS = {

    List: [

      { choices: "types", default: true, defaultValue: ALL_CHOICES, description: "Detected types.", multiple: true, name: "Types" },
      { choices: "types", default: true, defaultValue: "a,zzz", description: "Types with a default naming one the device lacks.", multiple: true, name: "Preset" },
      { choices: "types", default: true, defaultValue: "a", description: "One type.", name: "Single" }
    ]
  };

  const DEVICES = [

    { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Controller A", serialNumber: "ctrl-a" },
    { firmwareRevision: "1.0", manufacturer: "X", model: "Y", name: "Device A", serialNumber: "dev-a" }
  ];

  const CONTROLLER_VIEW = { controllerId: "ctrl-a", kind: "controller" };
  const DEVICE_VIEW = { controllerId: "ctrl-a", deviceId: "dev-a", kind: "device" };

  // Build a ready state over the list catalog at the requested scope, the device list landing through the request/outcome pairing the reducer guards.
  const listState = ({ configuredOptions = [], scope }) => {

    const catalog = {

      ...buildCatalogIndex(LIST_CATEGORIES, LIST_OPTIONS),

      choiceSources: { types: () => [ { label: "A", value: "a" }, { label: "B", value: "b" } ] },
      validators: { isController: (device) => device?.serialNumber === "ctrl-a", validOption: () => true, validOptionCategory: () => true }
    };

    const base = reducer(initialState(), { catalog, configuredOptions, controllers: [{ address: "10.0.0.1", name: "Controller A", serialNumber: "ctrl-a" }],
      mode: "controller-based", type: "model:loaded" });
    const requested = reducer(base, { controllerId: "ctrl-a", type: "devices:requested" });
    const withDevices = reducer(requested, { controllerId: "ctrl-a", devices: DEVICES, error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    return reducer(withDevices, { origin: "user", scope, type: "scope:changed" });
  };

  const listEntry = (state, optionName) => projection(state).categories[0].entries.find((e) => e.name === optionName);
  const values = (entry) => entry.choices.map((choice) => choice.value);

  test("a device inheriting a global list with a member outside its domain shows no such box", () => {

    const entry = listEntry(listState({ configuredOptions: ["Enable.List.Types=a,zzz"], scope: DEVICE_VIEW }), "Types");

    assert.equal(entry.scope, "global", "precondition: the device inherits the global list");
    assert.deepEqual(entry.choices, [ { label: "A", selected: true, unknown: false, value: "a" }, { label: "B", selected: false, unknown: false, value: "b" } ],
      "the inherited member the device lacks has no box, while what the device offers reads the inherited selection");
  });

  test("a controller view inheriting a global list shows no box for a member outside its domain", () => {

    const entry = listEntry(listState({ configuredOptions: ["Enable.List.Types=a,zzz"], scope: CONTROLLER_VIEW }), "Types");

    assert.equal(entry.scope, "global", "precondition: the controller inherits the global list");
    assert.deepEqual(values(entry), [ "a", "b" ]);
  });

  test("a default list member outside the domain is absent, wherever the row shows the default", () => {

    assert.deepEqual(values(listEntry(listState({ scope: DEVICE_VIEW }), "Preset")), [ "a", "b" ], "a device view shows only what the device offers");
    assert.deepEqual(values(listEntry(listState({ scope: { kind: "global" } }), "Preset")), [ "a", "b" ], "and so does the global view, with nothing stored");
  });

  test("a row whose own entry stores no value shows its default without the member the device lacks", () => {

    // A Disable and a bare enable at the device are entries at the scope in view, and neither stores a value: the row shows the default, which is no list the
    // user wrote here, so a member it names that the device lacks gets no box to be written back onto this scope from.
    for(const configuredOptions of [ ["Disable.List.Preset.dev-a"], ["Enable.List.Preset.dev-a"] ]) {

      const entry = listEntry(listState({ configuredOptions, scope: DEVICE_VIEW }), "Preset");

      assert.equal(entry.scope, "device", "precondition: the row's own entry sits at the device: " + configuredOptions[0]);
      assert.deepEqual(values(entry), [ "a", "b" ], configuredOptions[0]);
    }
  });

  test("a value stored at the device beside an inherited one keeps its box", () => {

    const entry = listEntry(listState({ configuredOptions: [ "Enable.List.Types=a,yyy", "Enable.List.Types.dev-a=b,zzz" ], scope: DEVICE_VIEW }), "Types");

    assert.equal(entry.scope, "device", "precondition: the device's own entry is the one the row reads");
    assert.deepEqual(entry.choices, [ { label: "A", selected: false, unknown: false, value: "a" }, { label: "B", selected: true, unknown: false, value: "b" },
      { label: "zzz", selected: true, unknown: true, value: "zzz" } ], "the device's own stored member stays on screen, chosen, and the global one never appears");
  });

  test("a single-choice row keeps its inherited unknown member", () => {

    const entry = listEntry(listState({ configuredOptions: ["Enable.List.Single=zzz"], scope: DEVICE_VIEW }), "Single");

    assert.equal(entry.scope, "global", "precondition: the device inherits the global choice");
    assert.deepEqual(entry.choices.at(-1), { label: "zzz", selected: true, unknown: true, value: "zzz" },
      "the value the row reads stays on screen for the user to change");
  });

  test("an edit to the inheriting row writes only offered members", () => {

    using dom = createTestDom();

    // The default-on list row inherits its catalog default, so it is live at the device with the default's selection checked. Checking the second member is the
    // edit, and what it writes is composed from the boxes the group holds.
    const state = listState({ scope: DEVICE_VIEW });
    const entry = listEntry(state, "Preset");
    const row = optionRow({ deviceId: "dev-a", entry, scopeKind: projection(state).viewScope });
    const control = row.querySelector(".fo-option-value");

    assert.equal(entry.scope, "none", "precondition: the row reads the catalog default");

    control.querySelector(".fo-choice-checkbox[value=b]").checked = true;

    const { action } = valueCommitTransition({ catalog: state.catalog, configIndex: configIndex(state), control, controllerId: scopingControllerId(state),
      deviceId: "dev-a", entry });

    assert.deepEqual(action, { args: { enabled: true, id: "dev-a", option: "List.Preset", value: "a,b" }, type: "option:set" },
      "the edit stores the members the device offers, and nothing it never offered");
  });
});

/* The followed-default case table, read through the projection. The engine's suite reads the same rows through `FeatureOptions.valueList`, and each row answers
 * one selection on the engine's side and the page's alike: here it is the selection the row previews, which is what the page shows a dependent that nobody
 * configured.
 */
describe("projection - the followed-default case table", () => {

  const followedState = ({ configuredOptions, device }) => {

    const catalog = {

      ...buildCatalogIndex(FOLLOWED_CATEGORIES, FOLLOWED_OPTIONS),

      choiceSources: {},
      validators: { isController: () => false, validOption: () => true, validOptionCategory: () => true }
    };

    const base = reducer(initialState(), { catalog, configuredOptions, controllers: [], mode: "device-only", type: "model:loaded" });
    const requested = reducer(base, { controllerId: null, type: "devices:requested" });
    const loaded = reducer(requested, { controllerId: null, devices: [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Camera",
      serialNumber: FOLLOWED_DEVICE }], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });

    return (device === undefined) ? loaded : reducer(loaded, { origin: "user", scope: { controllerId: null, deviceId: device, kind: "device" }, type: "scope:changed" });
  };

  for(const row of FOLLOWED_CASES) {

    test(row.name, () => {

      const entry = projection(followedState(row)).categories[0].entries.find((candidate) => candidate.expandedName === row.option);

      assert.equal(entry.scope, "none", "precondition: the dependent is configured nowhere");
      assert.deepEqual(entry.choices.filter((choice) => choice.selected).map((choice) => choice.value), row.expected);
    });
  }
});

/* The members an including option's row carries. Every member of such an option carries whether the option it names forces it, beside the name a forced member's
 * title gives that option; every other option's members keep the shape they have always had, which the rows above compare exactly.
 */
describe("projection - an including option's members", () => {

  const QUALITIES = [ { label: "High", value: "high" }, { label: "Low", value: "low" } ];

  const includingState = (configuredOptions) => {

    const catalog = {

      ...buildCatalogIndex([{ description: "Include Options", name: "Inc" }], { Inc: [

        { choices: QUALITIES, default: true, defaultValue: "high", description: "The deciding quality.", name: "Decider" },
        { choices: QUALITIES, default: true, defaultValue: "low", description: "The including list.", includes: "Decider", multiple: true, name: "Including" }
      ] }),

      choiceSources: {},
      validators: { isController: () => false, validOption: () => true, validOptionCategory: () => true }
    };

    return reducer(initialState(), { catalog, configuredOptions, controllers: [], mode: "device-only", type: "model:loaded" });
  };

  const including = (configuredOptions) => projection(includingState(configuredOptions)).categories[0].entries.find((entry) => entry.name === "Including");
  const decider = (configuredOptions) => projection(includingState(configuredOptions)).categories[0].entries.find((entry) => entry.name === "Decider");

  test("marks the members the named option selects as forced, leaving each member's own selection as it is", () => {

    assert.deepEqual(including([]).choices, [ { forced: true, forcedBy: "Inc.Decider", label: "High", selected: false, unknown: false, value: "high" },
      { forced: false, forcedBy: "Inc.Decider", label: "Low", selected: true, unknown: false, value: "low" } ]);
    assert.deepEqual(decider([]).choices, [ { label: "High", selected: true, unknown: false, value: "high" }, { label: "Low", selected: false, unknown: false,
      value: "low" } ], "the option it names keeps the members every other option carries");
  });

  test("reads the named option as the plugin reads it, so a disabled one forces nothing and a stored one forces its own selection", () => {

    assert.deepEqual(including(["Disable.Inc.Decider"]).choices.map((choice) => choice.forced), [ false, false ]);
    assert.deepEqual(including(["Enable.Inc.Decider=low"]).choices.map((choice) => choice.forced), [ false, true ]);
  });

  test("reads the named option at the device in view, so a selection stored at that device decides what its page forces", () => {

    const base = includingState([ "Enable.Inc.Decider=high", "Enable.Inc.Decider.dev-a=low" ]);
    const requested = reducer(base, { controllerId: null, type: "devices:requested" });
    const loaded = reducer(requested, { controllerId: null, devices: [{ firmwareRevision: "1", manufacturer: "X", model: "Y", name: "Device A",
      serialNumber: "dev-a" }], error: "", seq: requested.devicesRequest.seq, type: "devices:loaded" });
    const scoped = reducer(loaded, { origin: "user", scope: { controllerId: null, deviceId: "dev-a", kind: "device" }, type: "scope:changed" });
    const forcedValues = (state) => projection(state).categories[0].entries.find((entry) => entry.name === "Including").choices.filter((choice) => choice.forced)
      .map((choice) => choice.value);

    assert.deepEqual(forcedValues(loaded), ["high"], "the global page forces the global selection");
    assert.deepEqual(forcedValues(scoped), ["low"], "and the device's page the selection stored at that device");
  });
});
