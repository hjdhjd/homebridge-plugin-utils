/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * featureOptions.test.ts: Unit tests for the hierarchical FeatureOptions system - the O(1) config lookup index, the global / controller / device scope resolution
 * precedence, value-centric option parsing, grouping, scope visualization (color), and the supporting helpers (expandOption, isValue, exists, getInteger, getFloat).
 *
 * Coverage focuses on behavior that is hard to see from reading the class alone: the greedy longest-prefix match used when value-centric option names overlap, the
 * first-write-wins rule for duplicate entries in configuredOptions, the scope hierarchy's "device overrides controller overrides global overrides default" contract,
 * and the edge-case surfaces of `value()` (null, undefined, fallback-to-default).
 */
import { ALL_CHOICES, FeatureOptions, applyClearOption, applyClearScope, applyMoveScope, applySetOption, buildCatalogIndex, buildConfigIndex, composeEntry,
  composeScopeId, decodeEntryAddress, enumerateConfiguredEntries, enumerateScopeEntries, expandOption, formatValueList, getDefaultValue, hasValueContent,
  isDependencyMet, isValidChoice, isValidScopeId, isValueOption, normalizeConfiguredOptions, optionExists, parseValueList, removedListEntries, resolveScope,
  scopeSafeId, selectValues } from "./featureOptions.ts";
import { FOLLOWED_CASES, FOLLOWED_CATEGORIES, FOLLOWED_OPTIONS } from "../ui/webUi-featureOptions/followedDefault.fixtures.mjs";
import type { FeatureCategoryEntry, FeatureOptionEntry, FeatureOptionFormatter, FeatureOptionTable, RemovedListEntry } from "./featureOptions.ts";
import { describe, test } from "node:test";
import type { CapturingLog } from "./testing/index.ts";
import assert from "node:assert/strict";
import { capturingLog } from "./testing/index.ts";

// Reusable category / option fixtures. Organized for reuse across tests - most tests need the same "Motion / Audio / Network" shape and only vary configuredOptions.
const CATEGORIES: FeatureCategoryEntry[] = [

  { description: "Motion Options", name: "Motion" },
  { description: "Audio Options", name: "Audio" },
  { description: "Network Options", name: "Network" }
];

const OPTIONS: Record<string, FeatureOptionEntry[]> = {

  Audio: [

    { default: false, description: "Audio top-level toggle.", name: "" },
    { default: false, defaultValue: 50, description: "Audio volume level.", name: "Volume" },
    { default: true, description: "Mute parent toggle.", group: "", name: "Mute" }
  ],

  Motion: [

    { default: true, description: "Enable motion detection.", name: "Detect" },
    { default: false, description: "Motion sensitivity tuning.", group: "Detect", name: "Sensitivity" }
  ],

  Network: [

    { default: false, defaultValue: "1500", description: "Override MTU size.", name: "Mtu" },
    { default: false, defaultValue: 1000, description: "Bandwidth budget (kbps).", name: "Bandwidth" }
  ]
};

// Catalog fixture for the declared-scopes tests: one option per declaration shape plus an undeclared control, so each level's guard is exercised against an entry
// that is configured and an entry that is skipped. The DeviceOnly variants carry opposite defaults, which is what lets the default-fallback tests tell a
// correctly-resolved default apart from a disallowed entry leaking through: each fixture's default is the opposite of what its disallowed global entry encodes.
const SCOPED_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Scoped Options", name: "Scoped" }];

const SCOPED_OPTIONS: Record<string, FeatureOptionEntry[]> = {

  Scoped: [

    { default: false, description: "Device-only option.", name: "DeviceOnly", scopes: ["device"] },
    { default: true, description: "Device-only option, default on.", name: "DeviceOnlyDefaultOn", scopes: ["device"] },
    { default: false, description: "Controller-only option.", name: "ControllerOnly", scopes: ["controller"] },
    { default: false, description: "Global-only option.", name: "GlobalOnly", scopes: ["global"] },
    { default: false, description: "Option declared at every level.", name: "Everywhere", scopes: [ "controller", "device", "global" ] },
    { default: false, description: "Option that declares nothing.", name: "Undeclared" },
    { default: false, defaultValue: 50, description: "Device-only value option.", name: "DeviceValue", scopes: ["device"] }
  ]
};

/* Compile-time shape exercises for the scopes declaration. These never run - the function is never called, and its leading underscore marks it, with its bindings, as
 * a compile-time exercise the typecheck reads - so they add nothing to the runtime totals; TypeScript still type-checks the body during `npm run typecheck`, so a
 * shape regression fails the build here rather than silently at a consuming plugin. The negative cases use `@ts-expect-error`, which fails the build if the error it
 * expects ever stops occurring.
 */
const _scopeDeclarationShapeExercises = (): void => {

  // A declaration names one level or several, in any combination.
  const _deviceOnly: FeatureOptionEntry = { default: false, description: "Device-only.", name: "DeviceOnly", scopes: ["device"] };
  const _controllerAndDevice: FeatureOptionEntry = { default: false, description: "Controller and device.", name: "Local", scopes: [ "controller", "device" ] };

  // An option declaring no level at all would render nowhere and resolve nowhere, so the non-empty tuple puts that state out of reach.
  // @ts-expect-error - an empty scopes declaration is rejected.
  const _nowhere: FeatureOptionEntry = { default: false, description: "Nothing declared.", name: "Nowhere", scopes: [] };

  // "none" is what resolution reports when nothing matched, not a level an entry can be written at, so the declaration vocabulary excludes it.
  // @ts-expect-error - "none" is not a member of FeatureOptionScope.
  const _resolutionOutcome: FeatureOptionEntry = { default: false, description: "Not a level.", name: "Outcome", scopes: ["none"] };
};

describe("FeatureOptions - construction and defaults", () => {

  test("indexes defaults from the options catalog keyed on lowercased expanded names", () => {

    // defaultValue() should read "Motion.Detect" -> true and "Motion.Sensitivity" -> false regardless of input casing. The lookup key is the lowercased expanded form.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.defaultValue("Motion.Detect"), true);
    assert.equal(fo.defaultValue("motion.detect"), true);
    assert.equal(fo.defaultValue("MOTION.SENSITIVITY"), false);
  });

  test("returns defaultReturnValue for unknown options", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.defaultValue("Unknown.Option"), false);

    fo.defaultReturnValue = true;

    assert.equal(fo.defaultValue("Unknown.Option"), true);
  });

  test("populates the valueOptions index from options that declare defaultValue", () => {

    // Only options with `defaultValue` are value-centric. Volume (number) and Mtu (string) should both register; Detect (no defaultValue) must not.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.isValue("Audio.Volume"), true);
    assert.equal(fo.isValue("Network.Mtu"), true);
    assert.equal(fo.isValue("Motion.Detect"), false);
  });

  test("isValue returns false for empty or unknown options", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.isValue(""), false);
    assert.equal(fo.isValue("Does.Not.Exist"), false);
  });

  test("skips categories with no corresponding entry in the options map", () => {

    // The categories list is the driver of the generation loop; orphan categories (declared with no options) must be silently skipped without interfering with
    // other categories' defaults or value indices.
    const categories = [ ...CATEGORIES, { description: "Orphan", name: "Orphan" } ];
    const fo = new FeatureOptions(categories, OPTIONS);

    assert.equal(fo.defaultValue("Motion.Detect"), true);
    assert.equal(fo.defaultValue("Orphan.Anything"), false);
  });
});

describe("FeatureOptions - expandOption", () => {

  test("joins a category name and an option name with a dot", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.expandOption("Motion", "Detect"), "Motion.Detect");
  });

  test("accepts category and option entry objects as well as raw strings", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const category = CATEGORIES[0];
    const option = OPTIONS["Motion"]?.[0];

    assert.ok(category, "test fixture must seed at least one category");
    assert.ok(option, "test fixture must seed at least one option under \"Motion\"");
    assert.equal(fo.expandOption(category, option), "Motion.Detect");
  });

  test("returns an empty string when the category name is empty", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.expandOption("", "Detect"), "");
  });

  test("returns the category alone when the option name is empty", () => {

    // Matches the semantic "category-level toggle" - a handful of UI paths surface a category-only entry that represents the whole category.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.expandOption("Motion", ""), "Motion");
  });
});

describe("FeatureOptions - scope hierarchy", () => {

  test("resolves to the default state when no option is configured at any scope", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.test("Motion.Detect"), true, "Motion.Detect defaults to true");
    assert.equal(fo.test("Motion.Sensitivity"), false, "Motion.Sensitivity defaults to false");
    assert.equal(fo.scope("Motion.Detect"), "none");
  });

  test("device scope wins over controller scope wins over global scope", () => {

    // Three layered overrides on the same option:
    //   global: Disable
    //   controller ctrl1: Enable
    //   device dev1: Disable
    // Device-level must win for device "dev1". Controller "ctrl1" in isolation must see enabled=true. Global-only must see enabled=false.
    const configured = [

      "Disable.Motion.Detect",
      "Enable.Motion.Detect.ctrl1",
      "Disable.Motion.Detect.dev1"
    ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.test("Motion.Detect", "dev1", "ctrl1"), false, "device scope wins");
    assert.equal(fo.scope("Motion.Detect", "dev1", "ctrl1"), "device");
    assert.equal(fo.test("Motion.Detect", undefined, "ctrl1"), true, "controller scope wins when no device override exists");
    assert.equal(fo.scope("Motion.Detect", undefined, "ctrl1"), "controller");
    assert.equal(fo.test("Motion.Detect"), false, "global scope applies when neither device nor controller is specified");
    assert.equal(fo.scope("Motion.Detect"), "global");
  });

  test("controller override does not spill to devices the controller does not own (no device id passed)", () => {

    // With only a controller override and no device id in the lookup, the controller scope is the answer. This is the canonical "disable at controller level" pattern
    // that propagates to all of its devices.
    const configured = ["Disable.Motion.Detect.ctrl1"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.scope("Motion.Detect", undefined, "ctrl1"), "controller");
    assert.equal(fo.test("Motion.Detect", undefined, "ctrl1"), false);
  });

  test("device override on a device reverses a controller override at that device only", () => {

    // Canonical "disable at controller but re-enable at a specific device" pattern.
    const configured = [ "Disable.Motion.Detect.ctrl1", "Enable.Motion.Detect.devA" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.test("Motion.Detect", "devA", "ctrl1"), true, "device devA overrides to enabled");
    assert.equal(fo.test("Motion.Detect", "devB", "ctrl1"), false, "sibling device devB still sees controller-level disable");
  });

  test("lookups are case-insensitive across option names, device ids, and controller ids", () => {

    // Store with one casing, query with another. The lookup key normalization must collapse casing differences end-to-end.
    const configured = ["Enable.Motion.Detect.DevA"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.test("motion.detect", "deva"), true);
    assert.equal(fo.test("MOTION.DETECT", "DEVA"), true);
  });

  test("first-write-wins for duplicate entries in configuredOptions", () => {

    // When the same option appears twice, the earliest entry is authoritative. This is the documented contract - callers may append without de-duping and the semantics
    // remain deterministic.
    const configured = [ "Enable.Motion.Detect", "Disable.Motion.Detect" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.test("Motion.Detect"), true, "first Enable entry must win over a subsequent Disable");
  });

  test("ignores configured entries that do not start with Enable or Disable", () => {

    // Garbage prefixes like "Toggle" must not introduce phantom lookup entries. Only Enable/Disable flow through.
    const configured = [ "Toggle.Motion.Detect", "Enable.Motion.Detect" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.exists("Motion.Detect"), true);
    assert.equal(fo.test("Motion.Detect"), true);
  });

  test("ignores configured entries with no dot separator", () => {

    // Entries like "EnableBroken" lack the `.` separator and must be silently dropped.
    const configured = [ "EnableMotionDetect", "Enable.Motion.Detect" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.test("Motion.Detect"), true);
    assert.equal(fo.exists("Motion.Detect"), true);
  });
});

describe("FeatureOptions - declared option scopes", () => {

  test("a device-declared option resolves its device entry and skips configured entries at every other level", () => {

    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);
    const configIndex = buildConfigIndex(catalog, [ "Enable.Scoped.DeviceOnly.dev1", "Enable.Scoped.DeviceOnly.ctrl1", "Enable.Scoped.DeviceOnly" ]);
    const atDevice = resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Scoped.DeviceOnly" });
    const atController = resolveScope({ catalog, configIndex, controller: "ctrl1", option: "Scoped.DeviceOnly" });

    assert.equal(atDevice.scope, "device");
    assert.equal(atDevice.enabled, true);
    assert.equal(atController.scope, "none", "the controller and global entries sit at levels the option does not declare");
    assert.equal(atController.enabled, false, "so the catalog default answers, not the enabled state those entries carry");
  });

  test("a controller-declared option resolves its controller entry and skips the device and global entries", () => {

    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);
    const configIndex = buildConfigIndex(catalog, [ "Enable.Scoped.ControllerOnly.dev1", "Enable.Scoped.ControllerOnly.ctrl1", "Enable.Scoped.ControllerOnly" ]);
    const atDevice = resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Scoped.ControllerOnly" });
    const global = resolveScope({ catalog, configIndex, option: "Scoped.ControllerOnly" });

    assert.equal(atDevice.scope, "controller", "the device entry is skipped and the walk continues to the level the option declares");
    assert.equal(atDevice.enabled, true);
    assert.equal(global.scope, "none", "with no controller in view the global entry is still undeclared, so the default answers");
    assert.equal(global.enabled, false);
  });

  test("a global-declared option resolves its global entry and skips the device and controller entries", () => {

    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);
    const configIndex = buildConfigIndex(catalog, [ "Enable.Scoped.GlobalOnly.dev1", "Enable.Scoped.GlobalOnly.ctrl1", "Enable.Scoped.GlobalOnly" ]);
    const resolved = resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Scoped.GlobalOnly" });

    assert.equal(resolved.scope, "global");
    assert.equal(resolved.enabled, true);
  });

  test("an option declaring every level walks the full device -> controller -> global precedence", () => {

    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);
    const configIndex = buildConfigIndex(catalog, [ "Enable.Scoped.Everywhere.dev1", "Enable.Scoped.Everywhere.ctrl1", "Enable.Scoped.Everywhere" ]);

    assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Scoped.Everywhere" }).scope, "device");
    assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", option: "Scoped.Everywhere" }).scope, "controller");
    assert.equal(resolveScope({ catalog, configIndex, option: "Scoped.Everywhere" }).scope, "global");
  });

  test("an option that declares no scopes resolves at every level, as the shared fixtures throughout this suite do", () => {

    // The compatibility contract, asserted against the same catalog the rest of the suite resolves through: nothing in it declares scopes, so the walk is the full
    // device -> controller -> global -> default precedence.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const configIndex = buildConfigIndex(catalog, [ "Enable.Motion.Detect.dev1", "Disable.Motion.Detect.ctrl1", "Disable.Motion.Detect" ]);

    // A catalog registry carries no prototype, so it is never deep-equal to a plain literal; the spread copies its keys into one so the row compares contents.
    assert.deepEqual({ ...catalog.scopes }, {}, "no entry in the shared fixture declares a scope");
    assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Motion.Detect" }).scope, "device");
    assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", option: "Motion.Detect" }).scope, "controller");
    assert.equal(resolveScope({ catalog, configIndex, option: "Motion.Detect" }).scope, "global");
    assert.equal(resolveScope({ catalog, configIndex, option: "Motion.Sensitivity" }).scope, "none", "an option with no entry anywhere still falls to the default");
  });

  test("the catalog default resolves even when every configured entry sits at an undeclared level, in both directions", () => {

    // A default belongs to the option rather than to a level, so the fallback is never gated. Both fixtures fix a default whose enabled state DIFFERS from the
    // disallowed global entry's, so an implementation that leaked that entry through would fail here rather than agreeing with the default by coincidence.
    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);
    const enabledGlobal = buildConfigIndex(catalog, ["Enable.Scoped.DeviceOnly"]);
    const disabledGlobal = buildConfigIndex(catalog, ["Disable.Scoped.DeviceOnlyDefaultOn"]);
    const defaultOff = resolveScope({ catalog, configIndex: enabledGlobal, device: "dev1", option: "Scoped.DeviceOnly" });
    const defaultOn = resolveScope({ catalog, configIndex: disabledGlobal, device: "dev1", option: "Scoped.DeviceOnlyDefaultOn" });

    assert.equal(defaultOff.scope, "none");
    assert.equal(defaultOff.enabled, false, "a default-off option stays off despite a disallowed global Enable");
    assert.equal(defaultOn.scope, "none");
    assert.equal(defaultOn.enabled, true, "a default-on option stays on despite a disallowed global Disable");
  });

  test("test() and value() enforce the declaration; exists() answers what is configured", () => {

    const fo = new FeatureOptions(SCOPED_CATEGORIES, SCOPED_OPTIONS, [ "Enable.Scoped.DeviceOnly", "Enable.Scoped.DeviceValue=75" ]);

    assert.equal(fo.test("Scoped.DeviceOnly"), false, "the global entry is at an undeclared level, so the default answers");
    assert.equal(fo.test("Scoped.DeviceOnly", "dev1"), false, "and a device view finds no device entry to apply");
    assert.equal(fo.value("Scoped.DeviceValue", "dev1"), null, "an undeclared level carries no value either - the option resolves to its default-off state");
    assert.equal(fo.exists("Scoped.DeviceOnly"), true, "the entry is configured, whatever resolution makes of it");
    assert.equal(fo.exists("Scoped.DeviceValue"), true);
  });

  test("a value declared at the level the option admits resolves normally", () => {

    // The other side of the enforcement above: the declaration narrows where a value is read from, it does not make a declared level unreadable.
    const fo = new FeatureOptions(SCOPED_CATEGORIES, SCOPED_OPTIONS, ["Enable.Scoped.DeviceValue.dev1=75"]);

    assert.equal(fo.value("Scoped.DeviceValue", "dev1"), "75");
    assert.equal(fo.test("Scoped.DeviceValue", "dev1"), true);
  });

  test("buildCatalogIndex registers a scopes entry only for options that declare one", () => {

    const catalog = buildCatalogIndex(SCOPED_CATEGORIES, SCOPED_OPTIONS);

    assert.deepEqual(catalog.scopes["scoped.deviceonly"], ["device"], "keyed on the lowercased expanded name, like every other registry");
    assert.deepEqual(catalog.scopes["scoped.everywhere"], [ "controller", "device", "global" ]);
    assert.equal(catalog.scopes["scoped.undeclared"], undefined, "an option that declares nothing gets no key");
  });
});

describe("FeatureOptions - logFeature (deviation logging)", () => {

  test("stays silent when a default-on feature is left enabled", () => {

    // Motion.Detect defaults to true. With no configured options the effective state matches the default - the convention says emit nothing.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const log = capturingLog();

    fo.logFeature({ label: "Motion sensor", log, option: "Motion.Detect" });

    assert.deepEqual(log.entries, []);
  });

  test("emits a disabled line when a default-on feature is turned off", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);
    const log = capturingLog();

    fo.logFeature({ label: "Motion sensor", log, option: "Motion.Detect" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
  });

  test("stays silent when a default-off feature is left disabled", () => {

    // Motion.Sensitivity defaults to false. Unconfigured effective state matches the default - no log.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const log = capturingLog();

    fo.logFeature({ label: "Motion sensitivity", log, option: "Motion.Sensitivity" });

    assert.deepEqual(log.entries, []);
  });

  test("emits an enabled line when a default-off feature is turned on", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity"]);
    const log = capturingLog();

    fo.logFeature({ label: "Motion sensitivity", log, option: "Motion.Sensitivity" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity"] }]);
  });

  test("respects the device scope when reporting a deviation", () => {

    // Device-scoped Disable overrides the default-on state for that device only. Sibling devices stay silent.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);
    const log = capturingLog();
    const logDevA = capturingLog();
    const logDevB = capturingLog();

    fo.logFeature({ device: { id: "devA", log: logDevA }, label: "Motion sensor", log, option: "Motion.Detect" });
    fo.logFeature({ device: { id: "devB", log: logDevB }, label: "Motion sensor", log, option: "Motion.Detect" });

    assert.deepEqual(logDevA.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
    assert.deepEqual(logDevB.entries, [], "device devB sees the default and stays silent");
    assert.deepEqual(log.entries, [], "a setting made at a device never reaches the plugin's logger");
  });

  test("respects the controller scope when reporting a deviation", () => {

    // Controller-scoped Enable on a default-off option emits at the controller vantage point. Without the controller id the option resolves to its default and stays
    // silent, confirming the scope precedence threads through end to end.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity.ctrl1"]);
    const logCtrl = capturingLog();
    const logBare = capturingLog();

    fo.logFeature({ controller: { id: "ctrl1", log: logCtrl }, label: "Motion sensitivity", log: logBare, option: "Motion.Sensitivity" });
    fo.logFeature({ label: "Motion sensitivity", log: logBare, option: "Motion.Sensitivity" });

    assert.deepEqual(logCtrl.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity"] }]);
    assert.deepEqual(logBare.entries, [], "no controller context resolves to the default and stays silent");
  });

  test("treats unknown options through defaultReturnValue and only logs when the effective state diverges from it", () => {

    // Unknown options fall through to defaultReturnValue. With the default false-state and no configured entry the effective is also false - silent. An explicit
    // Enable on the unknown key flips the effective state away from defaultReturnValue and earns an enabled line.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const logSilent = capturingLog();

    fo.logFeature({ label: "Mystery feature", log: logSilent, option: "Unknown.Option" });

    assert.deepEqual(logSilent.entries, [], "effective false against defaultReturnValue false is silent");

    const foEnabled = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Unknown.Option"]);
    const logEnabled = capturingLog();

    foEnabled.logFeature({ label: "Mystery feature", log: logEnabled, option: "Unknown.Option" });

    assert.deepEqual(logEnabled.entries, [{ level: "info", message: "%s enabled.", params: ["Mystery feature"] }]);
  });

  test("normalizes option key casing the same way test and defaultValue do", () => {

    // logFeature must compose correctly with the case-insensitive lookups underneath. Mixed-case option keys and device ids must resolve identically.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.DevA"]);
    const log = capturingLog();
    const pluginLog = capturingLog();

    fo.logFeature({ device: { id: "deva", log }, label: "Motion sensor", log: pluginLog, option: "MOTION.DETECT" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
  });

  test("emits an enabled-at line for a default-off value-centric option turned on without an explicit value", () => {

    // Audio.Volume defaults to disabled with a registered defaultValue of 50. A bare Enable means the user accepted the registered default by enabling, so the message
    // includes that default value to communicate the effective configuration rather than "Volume enabled." which would hide the value the system actually uses.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume"]);
    const log = capturingLog();

    fo.logFeature({ label: "Volume", log, option: "Audio.Volume" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "50" ] }]);
  });

  test("emits an enabled-at line for a default-off value-centric option turned on with a custom value", () => {

    // Both axes deviate: the user enabled an off-by-default option (boolean axis) and supplied a non-default value (value axis). One line communicates the full
    // effective configuration; we do not emit two lines for the two axes.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume=75"]);
    const log = capturingLog();

    fo.logFeature({ label: "Volume", log, option: "Audio.Volume" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "75" ] }]);
  });

  test("emits a disabled line for a default-on value-centric option turned off, ignoring the value", () => {

    // Construct a default-on value-centric option for this test - the shared OPTIONS fixture has only default-off value-centric entries. When disabled, the value is
    // irrelevant; the message collapses to the same shape as the boolean disabled path.
    const categories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu" }]
    };
    const fo = new FeatureOptions(categories, options, ["Disable.Network.Mtu"]);
    const log = capturingLog();

    fo.logFeature({ label: "MTU", log, option: "Network.Mtu" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s disabled.", params: ["MTU"] }]);
  });

  test("stays silent when a default-on value-centric option remains at its registered default value", () => {

    // Both axes match the catalog: option is enabled per default and value is unspecified so the system uses the registered default. The convention says emit nothing.
    const categories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu" }]
    };
    const fo = new FeatureOptions(categories, options);
    const log = capturingLog();

    fo.logFeature({ label: "MTU", log, option: "Network.Mtu" });

    assert.deepEqual(log.entries, []);
  });

  test("emits a set-to line when only the value axis of a default-on value-centric option deviates", () => {

    // Boolean axis matches default (enabled), value axis deviates. The message uses "set to" rather than "enabled at" to communicate that the enable/disable state was
    // not the customization point - the value was. Operators can distinguish "user turned this feature on at X" from "feature was already on, user just changed X."
    const categories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Network.Mtu=1500"]);
    const log = capturingLog();

    fo.logFeature({ label: "MTU", log, option: "Network.Mtu" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s set to %s.", params: [ "MTU", "1500" ] }]);
  });

  test("renders the value through the catalog-declared render function when one is present", () => {

    // The render function is the catalog's hook for "this option's value displays as <format>." A bandwidth option configured in raw kbps wants to read as "5.0 Mbps"
    // in the log, and the renderer lives with the declaration so every consumer renders the value identically.
    const categories: FeatureCategoryEntry[] = [{ description: "Stream Options", name: "Stream" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Stream: [{ default: false, defaultValue: 1000, description: "Bandwidth budget (kbps).", name: "Bandwidth",
        render: (value: string): string => (Number.parseInt(value, 10) / 1000).toFixed(1) + " Mbps" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Stream.Bandwidth=5000"]);
    const log = capturingLog();

    fo.logFeature({ label: "Bandwidth", log, option: "Stream.Bandwidth" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Bandwidth", "5.0 Mbps" ] }]);
  });

  test("falls back to the raw value when no render function is declared", () => {

    // The absence of `render` is the canonical path used by simple value-centric options. We assert the raw stored string is what reaches the log line so a missing
    // renderer does not silently corrupt output - it just shows the raw value.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume=75"]);
    const log = capturingLog();

    fo.logFeature({ label: "Volume", log, option: "Audio.Volume" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "75" ] }],
      "raw value must appear verbatim when no render function is declared on the catalog entry");
  });

  test("collapses to the boolean-axis message when a value-centric option has no concrete value to render", () => {

    // Degenerate catalog: a value-centric option declared with `defaultValue: undefined` and enabled at a scope that carries no explicit value. The option is enabled
    // per the user's choice but there is no value the system can display, so logFeature falls back to "<label> enabled." rather than emit "<label> enabled at ." which
    // would mislead an operator. This is defensive plumbing; well-formed catalogs never reach this branch. The trailing dot enables the device with no value, and the
    // global Disable ahead of it keeps the global level off, which leaves the device as the level that turned the option on.
    const categories: FeatureCategoryEntry[] = [{ description: "Audio Options", name: "Audio" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [{ default: false, defaultValue: undefined, description: "Free-form profile.", name: "Profile" }]
    };
    const fo = new FeatureOptions(categories, options, [ "Disable.Audio.Profile", "Enable.Audio.Profile.devA." ]);
    const log = capturingLog();
    const pluginLog = capturingLog();

    fo.logFeature({ device: { id: "devA", log }, label: "Profile", log: pluginLog, option: "Audio.Profile" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled.", params: ["Profile"] }]);
    assert.deepEqual(pluginLog.entries, [], "the global Disable matches the default, so the global level writes nothing");
  });

  test("resolves every named built-in formatter from the registry and applies it to the rendered value", () => {

    // The named-formatter registry is the SSOT for shared display formats across plugins. Each row of the table exercises one formatter end to end: catalog declares
    // `render: <name>`, configured value reaches logFeature, the registry-resolved formatter produces the expected human-readable string. The wiring is uniform
    // across formatters (same lookup, same call), so one parameterized test proves the registry hookup for the entire set - per-formatter format correctness is
    // covered separately by the unit tests in util.test.ts.
    const cases: readonly { formatter: FeatureOptionFormatter; storedValue: string; expectedRender: string }[] = [

      { expectedRender: "5.5 Mbps", formatter: "bps", storedValue: "5500000" },
      { expectedRender: "2 KB", formatter: "bytes", storedValue: "2048" },
      { expectedRender: "1.5 Mbps", formatter: "kbps", storedValue: "1500" },
      { expectedRender: "1.5 s", formatter: "ms", storedValue: "1500" },
      { expectedRender: "75%", formatter: "percent", storedValue: "75" },
      { expectedRender: "2 mins", formatter: "seconds", storedValue: "120" }
    ];

    for(const { formatter, storedValue, expectedRender } of cases) {

      const categories: FeatureCategoryEntry[] = [{ description: "Test Options", name: "Test" }];
      const options: Record<string, FeatureOptionEntry[]> = {

        Test: [{ default: false, defaultValue: 0, description: "Test option.", name: "Knob", render: formatter }]
      };
      const fo = new FeatureOptions(categories, options, ["Enable.Test.Knob=" + storedValue]);
      const log = capturingLog();

      fo.logFeature({ label: "Knob", log, option: "Test.Knob" });

      assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Knob", expectedRender ] }],
        "formatter \"" + formatter + "\" must resolve from the registry and produce \"" + expectedRender + "\"");
    }
  });

  test("throws at construction time when a catalog entry names an unknown built-in formatter", () => {

    // Misconfiguration is loud at the boundary rather than silent at log time. A plugin that ships with `render: "unknown-format"` fails to construct its FeatureOptions
    // instance, which means the operator sees the misconfiguration in the plugin's startup error chain - not as quietly-degraded log output during normal operation.
    // This is the fail-fast pattern applied to catalog declarations.
    const categories: FeatureCategoryEntry[] = [{ description: "Stream Options", name: "Stream" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      // Cast intentionally widens the type so we can exercise the runtime guard from a JS caller's vantage point.
      Stream: [{ default: false, defaultValue: 0, description: "Bandwidth budget.", name: "Bandwidth", render: "nonexistent-format" as FeatureOptionFormatter }]
    };

    assert.throws(() => new FeatureOptions(categories, options),
      /unknown built-in formatter "nonexistent-format" declared on option "Stream\.Bandwidth"/);
  });

  test("does not invoke the render function on the disabled path", () => {

    // A value-centric option declared with `render` and turned off must collapse to the "<label> disabled." message shape. The render function is never invoked in
    // this path - asserted by giving the renderer a side effect (counter increment) and verifying it stays at zero after the disabled log line is emitted.
    let renderCalls = 0;
    const categories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu", render: (value: string): string => {

        renderCalls++;

        return value + " bytes";
      } }]
    };
    const fo = new FeatureOptions(categories, options, ["Disable.Network.Mtu"]);
    const log = capturingLog();

    fo.logFeature({ label: "MTU", log, option: "Network.Mtu" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s disabled.", params: ["MTU"] }]);
    assert.equal(renderCalls, 0, "render function must not be invoked when the option is disabled - the value is irrelevant");
  });

  test("applies the render function to the registered default value when the user enables without specifying a value", () => {

    // Default-off option enabled with no explicit value -> the system uses the registered default, and the renderer must transform it just like an explicit value.
    // This closes the gap where the explicit-value path was covered but the registered-default fall-through path was not - both flow through the same renderer hookup
    // so a regression in either would surface here.
    const categories: FeatureCategoryEntry[] = [{ description: "Stream Options", name: "Stream" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Stream: [{ default: false, defaultValue: 1500000, description: "Bandwidth budget (bps).", name: "Bandwidth", render: "bps" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Stream.Bandwidth"]);
    const log = capturingLog();

    fo.logFeature({ label: "Bandwidth", log, option: "Stream.Bandwidth" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Bandwidth", "1.5 Mbps" ] }]);
  });

  test("respects the device scope for value-centric options with both axes deviating at the device", () => {

    // Value-centric scope interaction: a default-off option enabled at a specific device with an explicit value emits the enabled-at message for that device only;
    // a sibling device with no configuration resolves to the global default (disabled) and stays silent. This composes the scope-precedence logic in test()/value()
    // with the message-shape branching - both surfaces are individually tested elsewhere, this covers the interaction.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.devA=75"]);
    const log = capturingLog();
    const logDevA = capturingLog();
    const logDevB = capturingLog();

    fo.logFeature({ device: { id: "devA", log: logDevA }, label: "Volume", log, option: "Audio.Volume" });
    fo.logFeature({ device: { id: "devB", log: logDevB }, label: "Volume", log, option: "Audio.Volume" });

    assert.deepEqual(logDevA.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "75" ] }]);
    assert.deepEqual(logDevB.entries, [], "sibling device sees the global default (disabled) and stays silent");
    assert.deepEqual(log.entries, [], "a setting made at a device never reaches the plugin's logger");
  });

  test("respects the controller scope for value-centric options when only the value axis deviates", () => {

    // Default-on value-centric option with a controller-scoped value override. Boolean axis matches default (enabled); value axis deviates from the registered
    // default. The message must be "<label> set to <value>." when looked up with the controller id, and silent when looked up without it (where the controller
    // override does not apply and the global default value remains in effect).
    const categories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Network.Mtu.ctrl1=1500"]);
    const logCtrl = capturingLog();
    const logBare = capturingLog();

    fo.logFeature({ controller: { id: "ctrl1", log: logCtrl }, label: "MTU", log: logBare, option: "Network.Mtu" });
    fo.logFeature({ label: "MTU", log: logBare, option: "Network.Mtu" });

    assert.deepEqual(logCtrl.entries, [{ level: "info", message: "%s set to %s.", params: [ "MTU", "1500" ] }]);
    assert.deepEqual(logBare.entries, [], "without the controller id the option resolves to the global default value and stays silent");
  });

  test("names the entries of a list a level turned on with \"enabled for\" rather than \"enabled at\"", () => {

    // A default-off list the user turned on deviates on the boolean axis, and its line carries the entries it selects. "Enabled at" ahead of a list reads as a place
    // rather than a selection, so a list takes "for", while every enabled-at row above holds a single value and keeps "at".
    const categories: FeatureCategoryEntry[] = [{ description: "Detection Options", name: "Disco" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Disco: [{ default: false, defaultValue: "Presence", description: "Vehicle events.", multiple: true, name: "Vehicle" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Disco.Vehicle=Presence,Arriving"]);
    const log = capturingLog();

    fo.logFeature({ label: "Vehicle events", log, option: "Disco.Vehicle" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled for %s.", params: [ "Vehicle events", "Presence,Arriving" ] }]);
  });

  test("states an emptied list in words on the boolean-axis line rather than rendering nothing after \"for\"", () => {

    // A default-off list the user turned on and emptied deviates on both axes, so the line takes the "enabled" shape - and the shape has to say what the empty
    // selection is, since interpolating the value would emit "Smart detections enabled for ." instead.
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: false, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Motion.SmartDetect="]);
    const log = capturingLog();

    fo.logFeature({ label: "Smart detections", log, option: "Motion.SmartDetect" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled with an empty selection.", params: ["Smart detections"] }]);
  });

  test("states an emptied list in words on the value-axis line, without consulting the catalog renderer", () => {

    // The other message shape: a default-on list left on, with only the selection moved away from the declared default. The renderer is declared for the values
    // the option offers rather than for their absence, so the empty selection resolves ahead of it - asserted through the same counter idiom the disabled path
    // uses.
    let renderCalls = 0;
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: true, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect",
        render: (value: string): string => {

          renderCalls++;

          return value + " detected";
        } }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Motion.SmartDetect="]);
    const log = capturingLog();

    fo.logFeature({ label: "Smart detections", log, option: "Motion.SmartDetect" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s set to an empty selection.", params: ["Smart detections"] }]);
    assert.equal(renderCalls, 0, "a plugin's renderer is never handed the empty string");
  });
});

describe("FeatureOptions - logFeature (levels, loggers, and repeats)", () => {

  // An owner the way a plugin hands one in - its scope identifier beside the logger its own lines belong in - with a capturing logger, so each test reads which
  // logger a line reached.
  const owner = (id: string): { id: string; log: CapturingLog } => ({ id, log: capturingLog() });

  test("announces a global setting once, on the plugin's logger under the kind label, however many devices it governs", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);
    const log = capturingLog();
    const devices = [ "devA", "devB", "devC" ].map((id) => owner(id));

    for(const device of devices) {

      fo.logFeature({ device, kindLabel: "Motion sensors", label: "Motion sensor", log, option: "Motion.Detect" });
    }

    assert.deepEqual(log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensors"] }]);

    for(const device of devices) {

      assert.deepEqual(device.log.entries, [], "device " + device.id + " restates the global setting and writes nothing");
    }
  });

  test("announces a controller setting once per controller, on that controller's logger", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Sensitivity.ctrl1", "Enable.Motion.Sensitivity.ctrl2" ]);
    const log = capturingLog();
    const controllers = [ "ctrl1", "ctrl2" ].map((id) => owner(id));
    const devices: { id: string; log: CapturingLog }[] = [];

    for(const controller of controllers) {

      for(const id of [ "devA", "devB" ]) {

        const device = owner(controller.id + id);

        devices.push(device);
        fo.logFeature({ controller, device, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });
      }
    }

    for(const controller of controllers) {

      assert.deepEqual(controller.log.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity tuning"] }], controller.id);
    }

    assert.deepEqual(log.entries, [], "a controller setting never reaches the plugin's logger");

    for(const device of devices) {

      assert.deepEqual(device.log.entries, [], "device " + device.id + " restates its controller's setting and writes nothing");
    }
  });

  test("announces a device that turns off a globally enabled option on its own logger, and the global setting once for the rest", () => {

    // Motion sensitivity defaults off. The global Enable is a setting of its own, announced once against the default; devA's Disable departs from that global
    // setting rather than from the default, which is why it earns a line even though it matches the catalog.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Sensitivity", "Disable.Motion.Sensitivity.devA" ]);
    const log = capturingLog();
    const devA = owner("devA");
    const devB = owner("devB");
    const devC = owner("devC");

    for(const device of [ devA, devB, devC ]) {

      fo.logFeature({ device, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });
    }

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensitivity"] }]);
    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity tuning"] }]);
    assert.deepEqual(devB.log.entries, []);
    assert.deepEqual(devC.log.entries, []);
  });

  test("announces a controller that turns off a globally enabled option on the controller's logger, under the kind label", () => {

    // Default off, global on, ctrl1 off. The device beneath ctrl1 inherits the controller's Disable rather than making one, so the line names the controller's level
    // and writes through its logger. The device beneath ctrl2 inherits the global Enable, which is announced once on the plugin's logger.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Sensitivity", "Disable.Motion.Sensitivity.ctrl1" ]);
    const log = capturingLog();
    const ctrl1 = owner("ctrl1");
    const ctrl2 = owner("ctrl2");
    const devA = owner("devA");
    const devB = owner("devB");

    fo.logFeature({ controller: ctrl1, device: devA, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });
    fo.logFeature({ controller: ctrl2, device: devB, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });

    assert.deepEqual(ctrl1.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensitivity tuning"] }]);
    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity tuning"] }]);
    assert.deepEqual(ctrl2.log.entries, []);
    assert.deepEqual(devA.log.entries, []);
    assert.deepEqual(devB.log.entries, []);
  });

  test("leaves a device entry that restates its parent to the parent's line", () => {

    // devA's value equals the global one, and devB's Disable equals its controller's. Neither device is where a setting was made, so each line names the parent,
    // and the controller's line carries the plain label when no kind label is given.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS,
      [ "Enable.Audio.Volume=75", "Enable.Audio.Volume.devA=75", "Disable.Motion.Detect.ctrl1", "Disable.Motion.Detect.devB" ]);
    const log = capturingLog();
    const ctrl1 = owner("ctrl1");
    const devA = owner("devA");
    const devB = owner("devB");

    fo.logFeature({ device: devA, label: "Volume", log, option: "Audio.Volume" });
    fo.logFeature({ controller: ctrl1, device: devB, label: "Motion sensor", log, option: "Motion.Detect" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "75" ] }]);
    assert.deepEqual(ctrl1.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
    assert.deepEqual(devA.log.entries, []);
    assert.deepEqual(devB.log.entries, []);
  });

  test("announces a value a device moves away from the global value as set to its rendered value, on the device's logger", () => {

    // Default off, global enabled at 30, devA at 45. The device's boolean axis matches the global level it inherits, so its line takes the "set to" shape where a
    // measurement against the catalog default would read "enabled at".
    const categories: FeatureCategoryEntry[] = [{ description: "Audio Options", name: "Audio" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [{ default: false, defaultValue: 20, description: "Speaker volume.", name: "Volume", render: "percent" }]
    };
    const fo = new FeatureOptions(categories, options, [ "Enable.Audio.Volume=30", "Enable.Audio.Volume.devA=45" ]);
    const log = capturingLog();
    const devA = owner("devA");

    fo.logFeature({ device: devA, kindLabel: "Speaker volume", label: "Volume", log, option: "Audio.Volume" });

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s set to %s.", params: [ "Volume", "45%" ] }]);
    assert.deepEqual(log.entries, []);
  });

  test("announces through whichever owners a call names: a controller alone, a device alone, or neither", () => {

    // A controller alone. ctrl1's value departs from the global one; ctrl2 inherits the global value, which departs from the default.
    const foController = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Audio.Volume=60", "Enable.Audio.Volume.ctrl1=70" ]);
    const controllerLog = capturingLog();
    const ctrl1 = owner("ctrl1");
    const ctrl2 = owner("ctrl2");

    foController.logFeature({ controller: ctrl1, label: "Volume", log: controllerLog, option: "Audio.Volume" });
    foController.logFeature({ controller: ctrl2, label: "Volume", log: controllerLog, option: "Audio.Volume" });

    assert.deepEqual(ctrl1.log.entries, [{ level: "info", message: "%s set to %s.", params: [ "Volume", "70" ] }]);
    assert.deepEqual(ctrl2.log.entries, []);
    assert.deepEqual(controllerLog.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Volume", "60" ] }]);

    // A device alone. devA's Disable is its own, and devB inherits the default.
    const foDevice = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);
    const deviceLog = capturingLog();
    const devA = owner("devA");
    const devB = owner("devB");

    foDevice.logFeature({ device: devA, label: "Motion sensor", log: deviceLog, option: "Motion.Detect" });
    foDevice.logFeature({ device: devB, label: "Motion sensor", log: deviceLog, option: "Motion.Detect" });

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
    assert.deepEqual(devB.log.entries, []);
    assert.deepEqual(deviceLog.entries, []);

    // Neither. The global setting against the catalog default, announced once on the plugin's logger.
    const foGlobal = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity"]);
    const globalLog = capturingLog();

    foGlobal.logFeature({ label: "Motion sensitivity", log: globalLog, option: "Motion.Sensitivity" });
    foGlobal.logFeature({ label: "Motion sensitivity", log: globalLog, option: "Motion.Sensitivity" });

    assert.deepEqual(globalLog.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity"] }]);
  });

  test("reads a device-only option at the device alone, ignoring its controller and global entries", () => {

    // The global and controller entries sit at levels the option does not declare, so resolution skips them from every vantage and they earn no line. Only an entry
    // at the device itself departs from the default.
    const fo = new FeatureOptions(SCOPED_CATEGORIES, SCOPED_OPTIONS,
      [ "Enable.Scoped.DeviceOnly", "Enable.Scoped.DeviceOnly.ctrl1", "Enable.Scoped.DeviceOnly.devB" ]);
    const log = capturingLog();
    const ctrl1 = owner("ctrl1");
    const devA = owner("devA");
    const devB = owner("devB");

    fo.logFeature({ controller: ctrl1, device: devA, label: "Device-only feature", log, option: "Scoped.DeviceOnly" });
    fo.logFeature({ controller: ctrl1, device: devB, label: "Device-only feature", log, option: "Scoped.DeviceOnly" });

    assert.deepEqual(devB.log.entries, [{ level: "info", message: "%s enabled.", params: ["Device-only feature"] }]);
    assert.deepEqual(devA.log.entries, []);
    assert.deepEqual(ctrl1.log.entries, []);
    assert.deepEqual(log.entries, []);
  });

  test("writes each line once, keyed by its level, owner, option, and label", () => {

    // A repeated call is silent.
    const foRepeat = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);
    const repeatLog = capturingLog();
    const devA = owner("devA");

    foRepeat.logFeature({ device: devA, label: "Motion sensor", log: repeatLog, option: "Motion.Detect" });
    foRepeat.logFeature({ device: devA, label: "Motion sensor", log: repeatLog, option: "Motion.Detect" });

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }], "a repeat is silent");

    // Distinct kind labels are distinct lines, because a line carries its label: a global setting each kind of device announces under its own label is written once
    // per label.
    const foKinds = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);
    const kindsLog = capturingLog();

    foKinds.logFeature({ device: owner("cam1"), kindLabel: "Camera motion sensors", label: "Motion sensor", log: kindsLog, option: "Motion.Detect" });
    foKinds.logFeature({ device: owner("bell1"), kindLabel: "Doorbell motion sensors", label: "Motion sensor", log: kindsLog, option: "Motion.Detect" });

    assert.deepEqual(kindsLog.entries, [

      { level: "info", message: "%s disabled.", params: ["Camera motion sensors"] },
      { level: "info", message: "%s disabled.", params: ["Doorbell motion sensors"] }
    ]);

    // The key keeps its parts apart: X.A labelled "1B" and X.A1 labelled "B" would run together into one key if the option and the label were simply joined.
    const categories: FeatureCategoryEntry[] = [{ description: "X Options", name: "X" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      X: [

        { default: false, description: "Option A.", name: "A" },
        { default: false, description: "Option A1.", name: "A1" }
      ]
    };
    const foParts = new FeatureOptions(categories, options, [ "Enable.X.A", "Enable.X.A1" ]);
    const partsLog = capturingLog();

    foParts.logFeature({ label: "1B", log: partsLog, option: "X.A" });
    foParts.logFeature({ label: "B", log: partsLog, option: "X.A1" });

    assert.deepEqual(partsLog.entries, [

      { level: "info", message: "%s enabled.", params: ["1B"] },
      { level: "info", message: "%s enabled.", params: ["B"] }
    ]);

    // The option and the owner id fold case the way the readers do, so a repeat spelled in another case is still a repeat.
    const foCase = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);
    const caseLog = capturingLog();
    const deviceLog = capturingLog();

    foCase.logFeature({ device: { id: "devA", log: deviceLog }, label: "Motion sensor", log: caseLog, option: "Motion.Detect" });
    foCase.logFeature({ device: { id: "DEVA", log: deviceLog }, label: "Motion sensor", log: caseLog, option: "MOTION.DETECT" });

    assert.deepEqual(deviceLog.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }], "a case variant is a repeat");
  });

  test("ends a repeat at the level that named its line, so no level above it speaks", () => {

    // Default off, global on, ctrl1 off, devA on. devA's Enable departs from its controller's Disable, so devA names the line. A repeat that walked on past the
    // written line would reach ctrl1, whose Disable departs from the global Enable, and write a disabled line on ctrl1's logger.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Sensitivity", "Disable.Motion.Sensitivity.ctrl1", "Enable.Motion.Sensitivity.devA" ]);
    const log = capturingLog();
    const ctrl1 = owner("ctrl1");
    const devA = owner("devA");

    fo.logFeature({ controller: ctrl1, device: devA, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });
    fo.logFeature({ controller: ctrl1, device: devA, kindLabel: "Motion sensitivity tuning", label: "Motion sensitivity", log, option: "Motion.Sensitivity" });

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s enabled.", params: ["Motion sensitivity"] }]);
    assert.deepEqual(ctrl1.log.entries, [], "a repeat never walks on to the controller's level");
    assert.deepEqual(log.entries, [], "a repeat never walks on to the global level");
  });

  test("records a line only after its logger writes it, so the next call writes a line a throwing logger lost", () => {

    // A line recorded before its logger ran would stay marked as written when the logger throws, and the next call for devA would be silent.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);
    const log = capturingLog();
    const throwingDevA = { id: "devA", log: { ...capturingLog(), info: (): never => { throw new Error("The device logger failed."); } } };
    const devA = owner("devA");

    assert.throws(() => fo.logFeature({ device: throwingDevA, label: "Motion sensor", log, option: "Motion.Detect" }), /The device logger failed\./);

    fo.logFeature({ device: devA, label: "Motion sensor", log, option: "Motion.Detect" });

    assert.deepEqual(devA.log.entries, [{ level: "info", message: "%s disabled.", params: ["Motion sensor"] }]);
    assert.deepEqual(log.entries, []);
  });

  test("re-arms every line at each rebuild of the catalog or the configuration, and at nothing else", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS,
      [ "Disable.Motion.Detect", "Enable.Motion.Sensitivity", "Enable.Audio.Volume.devA=60", "Enable.Audio.Volume.devB=70" ]);
    const log = capturingLog();

    // Announce the global Disable and answer how many lines the plugin's logger holds after it, so each step below reads as whether it re-armed the line.
    const announce = (): number => {

      fo.logFeature({ label: "Motion sensor", log, option: "Motion.Detect" });

      return log.entries.length;
    };

    const rearms = (step: () => unknown): boolean => {

      const before = log.entries.length;

      step();

      return announce() > before;
    };

    assert.equal(announce(), 1);
    assert.equal(announce(), 1, "a repeat with nothing rebuilt is silent");

    // Each mutator's reference-equal no-op leaves the configuration exactly as it was, so the lines measured against it stay written. Setting defaultReturnValue
    // is no reset point.
    const unchanged = fo.configuredOptions;

    assert.equal(rearms(() => fo.clearOption({ option: "Network.Mtu" })), false, "clearOption's no-op");
    assert.equal(rearms(() => fo.clearScope({ id: "devZ" })), false, "clearScope's no-op");
    assert.equal(rearms(() => fo.setOption({ enabled: true, id: "devZ", option: "Network.Mtu" })), false, "setOption's no-op");
    assert.equal(rearms(() => fo.moveScope({ from: "devZ", to: "devY" })), false, "moveScope's no-op");
    assert.equal(fo.configuredOptions, unchanged, "every mutation above was a reference-equal no-op");
    assert.equal(rearms(() => { fo.defaultReturnValue = true; }), false, "defaultReturnValue");

    // Each setter rebuilds even when handed back what it already holds, and so does every mutator that changes the configuration.
    const { categories, options } = fo;

    assert.equal(rearms(() => { fo.categories = categories; }), true, "the categories setter");
    assert.equal(rearms(() => { fo.options = options; }), true, "the options setter");
    assert.equal(rearms(() => { fo.configuredOptions = [...unchanged]; }), true, "the configuredOptions setter");
    assert.equal(rearms(() => fo.setOption({ enabled: true, option: "Network.Mtu" })), true, "a setOption that changes the configuration");
    assert.equal(rearms(() => fo.clearOption({ option: "Motion.Sensitivity" })), true, "a clearOption that changes the configuration");
    assert.equal(rearms(() => fo.clearScope({ id: "devA" })), true, "a clearScope that changes the configuration");
    assert.equal(rearms(() => fo.moveScope({ from: "devB", to: "devC" })), true, "a moveScope that changes the configuration");
    assert.deepEqual(log.entries, Array.from({ length: log.entries.length }, () => ({ level: "info", message: "%s disabled.", params: ["Motion sensor"] })),
      "every re-armed announcement is the same line");
  });

  test("stays silent at every logger when every level matches the default, and measures an unknown option against defaultReturnValue", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const log = capturingLog();
    const ctrl1 = owner("ctrl1");
    const devA = owner("devA");

    for(const option of [ "Audio.Volume", "Motion.Detect", "Motion.Sensitivity", "Network.Bandwidth", "Network.Mtu" ]) {

      fo.logFeature({ controller: ctrl1, device: devA, kindLabel: "Features", label: "Feature", log, option });
    }

    assert.deepEqual(log.entries, []);
    assert.deepEqual(ctrl1.log.entries, []);
    assert.deepEqual(devA.log.entries, []);

    // An option the catalog does not carry takes defaultReturnValue as its default at every level, so devB's Disable departs from it and devC's inherited state
    // matches it.
    const foUnknown = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Unknown.Option.devB"]);
    const unknownLog = capturingLog();
    const devB = owner("devB");
    const devC = owner("devC");

    foUnknown.defaultReturnValue = true;
    foUnknown.logFeature({ device: devB, label: "Mystery feature", log: unknownLog, option: "Unknown.Option" });
    foUnknown.logFeature({ device: devC, label: "Mystery feature", log: unknownLog, option: "Unknown.Option" });

    assert.deepEqual(devB.log.entries, [{ level: "info", message: "%s disabled.", params: ["Mystery feature"] }]);
    assert.deepEqual(devC.log.entries, []);
    assert.deepEqual(unknownLog.entries, []);
  });

  test("leaves a bare device enable of an option with no concrete value to the global value's line", () => {

    // A degenerate declaration: value-centric with `defaultValue: undefined`. The trailing dot enables the device without a value beneath a global value, so it could
    // only differ from the global level on the value axis, where it resolves nothing at all. A level resolving no value says nothing about that axis, so the device
    // restates the global setting and the global line is the one written.
    const categories: FeatureCategoryEntry[] = [{ description: "Audio Options", name: "Audio" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [{ default: false, defaultValue: undefined, description: "Free-form profile.", name: "Profile" }]
    };
    const fo = new FeatureOptions(categories, options, [ "Enable.Audio.Profile=studio", "Enable.Audio.Profile.devA." ]);
    const log = capturingLog();
    const devA = owner("devA");

    fo.logFeature({ device: devA, label: "Profile", log, option: "Audio.Profile" });

    assert.deepEqual(log.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Profile", "studio" ] }]);
    assert.deepEqual(devA.log.entries, []);
  });
});

describe("FeatureOptions - exists / isScopeGlobal / isScopeDevice", () => {

  test("exists returns true only when the option has an explicit configuration entry", () => {

    const configured = ["Enable.Motion.Detect"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.exists("Motion.Detect"), true);
    assert.equal(fo.exists("Motion.Sensitivity"), false, "an option with a default but no explicit entry must not exist");
  });

  test("exists respects the scope id", () => {

    // Global entry and device-scoped entry are separate keys.
    const configured = [ "Enable.Motion.Detect", "Disable.Motion.Detect.devA" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.exists("Motion.Detect"), true, "global entry exists");
    assert.equal(fo.exists("Motion.Detect", "devA"), true, "device entry exists");
    assert.equal(fo.exists("Motion.Detect", "devB"), false, "sibling device has no entry");
  });

  test("isScopeGlobal and isScopeDevice mirror exists at their respective scopes", () => {

    const configured = [ "Enable.Motion.Detect", "Disable.Motion.Detect.devA" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.isScopeGlobal("Motion.Detect"), true);
    assert.equal(fo.isScopeDevice("Motion.Detect", "devA"), true);
    assert.equal(fo.isScopeDevice("Motion.Detect", "devB"), false);
  });
});

describe("FeatureOptions - value resolution", () => {

  test("returns the registered default value when the option is unset but enabled by default", () => {

    // Mtu has defaultValue "1500" but default=false. With nothing configured, value() sees "not configured" and the option disabled by default, so it returns null.
    // Bandwidth has default=false too, so same result. To exercise the default-fallback path we need an option with default=true - construct a fixture for that.
    const options: Record<string, FeatureOptionEntry[]> = {

      Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Mtu" }]
    };
    const categories: FeatureCategoryEntry[] = [{ description: "Network", name: "Network" }];
    const fo = new FeatureOptions(categories, options);

    assert.equal(fo.value("Network.Mtu"), "9000", "default-on value-centric option must return its registered default");
  });

  test("returns null when the option is not value-centric", () => {

    // `Motion.Detect` has no defaultValue and therefore is not value-centric. value() must return null regardless of its enabled state.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.value("Motion.Detect"), null);
  });

  test("returns null when the option is explicitly disabled at any scope", () => {

    const configured = ["Disable.Network.Mtu"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.value("Network.Mtu"), null);
  });

  test("returns the configured value at global scope when the option is enabled with a value", () => {

    // "Enable.Network.Mtu.1500" - single trailing segment at global scope is the value.
    const configured = ["Enable.Network.Mtu.1500"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.value("Network.Mtu"), "1500");
  });

  test("returns the configured value at device scope when the option is enabled with a value", () => {

    // "Enable.Network.Mtu.devA.9000" - two trailing segments: scope id then value.
    const configured = ["Enable.Network.Mtu.devA.9000"];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, configured);

    assert.equal(fo.value("Network.Mtu", "devA"), "9000");
    assert.equal(fo.value("Network.Mtu"), null, "device-only configured value must not leak up to the global lookup");
  });

  test("returns undefined when the option is enabled at the device scope with no trailing value", () => {

    // "Enable.Network.Mtu.devA." - the trailing dot leaves an id followed by an empty value, which registers as a device-scope entry (`network.mtu.deva` -> enabled
    // with an empty value). Looking up the option with the matching device id resolves to that entry, which is enabled but carries no value - the "enabled, no value"
    // branch in value() returns undefined.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu.devA."]);

    assert.equal(fo.value("Network.Mtu", "devA"), undefined);
  });

  test("greedy longest-prefix match handles overlapping option names correctly", () => {

    // Construct a fixture where two value-centric options overlap - one name is a prefix of another. The index must prefer the longer name when both could match.
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [

        { default: false, defaultValue: 50, description: "Master audio volume.", name: "Volume" },
        { default: false, defaultValue: 100, description: "Volume peak cutoff.", name: "Volume.Peak" }
      ]
    };
    const categories: FeatureCategoryEntry[] = [{ description: "Audio", name: "Audio" }];

    // "Enable.Audio.Volume.Peak.77" must bind to the longer option name "audio.volume.peak" with value "77", not to "audio.volume" with a nonsense trailing value.
    const fo = new FeatureOptions(categories, options, ["Enable.Audio.Volume.Peak.77"]);

    assert.equal(fo.value("Audio.Volume.Peak"), "77");

    // And the shorter option must *not* be registered by the longer's entry - that would be a false positive from non-greedy matching.
    assert.equal(fo.value("Audio.Volume"), null, "the shorter overlapping option must not inherit the longer option's value");
  });

  test("preserves original casing of the stored value", () => {

    // Keys are lowercased for lookup, but the value portion is stored with its original casing - users set human-readable values and expect them back verbatim.
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [{ default: false, defaultValue: "Default", description: "Labelled audio profile.", name: "Profile" }]
    };
    const categories: FeatureCategoryEntry[] = [{ description: "Audio", name: "Audio" }];
    const fo = new FeatureOptions(categories, options, ["Enable.Audio.Profile.CinemaSurround"]);

    assert.equal(fo.value("Audio.Profile"), "CinemaSurround");
  });

  test("returns a list's stored empty selection verbatim, where an option storing a single value reads the same payload as unspecified", () => {

    // One stored shape, two readings. A list resolving to an empty payload was emptied on purpose, so the read answers it; on an option storing a single value
    // the same payload means nothing was given, and resolution carries on exactly as it always has.
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: true, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const list = new FeatureOptions(categories, options, [ "Enable.Motion.SmartDetect=", "Enable.Motion.SmartDetect.devA=" ]);

    assert.equal(list.value("Motion.SmartDetect"), "", "the global empty selection reads back as itself");
    assert.equal(list.value("Motion.SmartDetect", "devA"), "", "and so does the scoped one");
    assert.deepEqual(list.valueList({ device: "devA", option: "Motion.SmartDetect" }), [], "an empty selection names no members");

    const single = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume="]);

    assert.equal(single.value("Audio.Volume"), undefined, "an empty payload on a single-valued option is still enabled with no value to report");
  });
});

/* The boolean axis of the same one rule the value axis reads by, which is why these rows sit immediately ahead of consolidatedValue's own: both methods share a
 * single statement of the precedence, so what each block proves is how its own axis reads a resolved entry. Every row states a property contrary to what it
 * expects wherever something else is meant to win, so no row can pass by coinciding with the property it is there to outrank.
 */
describe("FeatureOptions - consolidatedFlag", () => {

  // Two boolean options with opposite defaults, both from the shared catalog: Motion.Sensitivity is default off and Motion.Detect is default on. A row that
  // expects a configured entry to win states the contrary default AND the contrary property, so neither can be what produced the answer.
  test("an enabled entry at device scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity.dev1"]);

    assert.equal(fo.consolidatedFlag({ device: "dev1", fallback: false, option: "Motion.Sensitivity" }), true,
      "what the user configured at the scope being asked about decides, over both a false property and a default-off catalog entry");
  });

  test("a disabled entry at device scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.dev1"]);

    assert.equal(fo.consolidatedFlag({ device: "dev1", fallback: true, option: "Motion.Detect" }), false,
      "a disable is a configured state like any other; reading only whether an entry exists would answer the property here");
  });

  test("an enabled entry at controller scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity.ctrl1"]);

    assert.equal(fo.consolidatedFlag({ controller: "ctrl1", fallback: false, option: "Motion.Sensitivity" }), true,
      "the controller level answers for the identity asked about exactly as the device level does");
  });

  test("a disabled entry at controller scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.ctrl1"]);

    assert.equal(fo.consolidatedFlag({ controller: "ctrl1", fallback: true, option: "Motion.Detect" }), false,
      "and the off state carries at that level too");
  });

  test("an enabled entry at global scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Sensitivity"]);

    assert.equal(fo.consolidatedFlag({ fallback: false, option: "Motion.Sensitivity" }), true,
      "a global entry is configured for every identity that inherits it");
  });

  test("a disabled entry at global scope beats a contrary property and a contrary default", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);

    assert.equal(fo.consolidatedFlag({ fallback: true, option: "Motion.Detect" }), false, "and the global off state does the same");
  });

  test("an unconfigured option answers a true property whatever the catalog default says", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    assert.equal(fo.consolidatedFlag({ fallback: true, option: "Motion.Sensitivity" }), true, "the property answers over a default-off option");
    assert.equal(fo.consolidatedFlag({ fallback: true, option: "Motion.Detect" }), true, "and over a default-on one, where it happens to agree with the default");
  });

  test("an unconfigured option answers a false property whatever the catalog default says", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    assert.equal(fo.consolidatedFlag({ fallback: false, option: "Motion.Detect" }), false, "the property answers over a default-on option");
    assert.equal(fo.consolidatedFlag({ fallback: false, option: "Motion.Sensitivity" }), false, "and over a default-off one");
  });

  test("an unconfigured option with no property answers the catalog default, on either side of it", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    assert.equal(fo.consolidatedFlag({ option: "Motion.Sensitivity" }), false, "a default-off option reads what the catalog registered");
    assert.equal(fo.consolidatedFlag({ option: "Motion.Detect" }), true, "and so does a default-on one");
    assert.equal(fo.consolidatedFlag({ option: "Motion.Detect" }), fo.test("Motion.Detect"), "which is the same answer test() gives, read through the same walk");
  });

  test("an entry written at a scope the option's declared scopes disallow is ignored", () => {

    const fo = new FeatureOptions(SCOPED_CATEGORIES, SCOPED_OPTIONS, ["Enable.Scoped.GlobalOnly.dev1"]);

    assert.equal(fo.test("Scoped.GlobalOnly", "dev1"), false, "pre-condition: the declared-scopes gate already refuses this entry for the boolean read");
    assert.equal(fo.consolidatedFlag({ device: "dev1", fallback: true, option: "Scoped.GlobalOnly" }), true,
      "so the option is unconfigured for this identity and the property answers, rather than the disallowed entry leaking through");
    assert.equal(fo.consolidatedFlag({ device: "dev1", option: "Scoped.GlobalOnly" }), false,
      "and with no property the catalog default closes the chain, exactly as test() does");
  });
});

/* The one rule for a setting a user can reach in two places: a configured option answers in every state it can be in, an unconfigured one yields to the
 * configuration property the plugin still carries, and the catalog's registered default closes the chain. The rows drive a real engine over a real catalog, and each
 * one builds its own instance, because the reads share a resolution walk with `scope`, `test`, and `value` and a leaked entry would be indistinguishable from a
 * resolution defect.
 */
describe("FeatureOptions - consolidatedValue", () => {

  // The configuration property every row supplies where it wants one. No catalog default in this block equals it, so a row expecting the property cannot pass by
  // coinciding with a registered default, and a row expecting a default cannot pass by coinciding with the property.
  const FALLBACK = "2500";

  /* The default-on companion to the shared `Network.Mtu` fixture, which is value-centric but default off. The unconfigured arm answers whatever `value` answers,
   * and that differs between the two defaults - null for one, the registered default for the other - so the rule needs a fixture of each.
   */
  const JUMBO_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];

  const JUMBO_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Network: [{ default: true, defaultValue: "9000", description: "Jumbo MTU.", name: "Jumbo" }]
  };

  test("a configured value answers, and the property does not", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu.1200"]);

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), "1200",
      "a configured entry carrying a value must answer it; reading the property first would let it outrank what the user configured");
  });

  test("a configured option that is disabled answers null, whatever the property carries", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Network.Mtu"]);

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), null,
      "a configured option rules in every state, so turning it off must turn the setting off rather than fall back to the property");
  });

  test("a configured option enabled with no value answers undefined, whatever the property carries", () => {

    // A bare enable persists at global scope and reads back as "enabled, no value", which is still the user speaking about the option.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu"]);

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), undefined,
      "an enable carrying nothing is a configured state, so the property must not answer over it");
  });

  test("an unconfigured option answers the property, whichever way its catalog default runs", () => {

    const off = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(off.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), FALLBACK,
      "an option nobody has configured must yield to the property the plugin still carries");

    const on = new FeatureOptions(JUMBO_CATEGORIES, JUMBO_OPTIONS);

    assert.equal(on.consolidatedValue({ fallback: FALLBACK, option: "Network.Jumbo" }), FALLBACK,
      "a default-on option resolves its registered default through value(), which must not outrank the property here");
  });

  test("an unconfigured option with no property answers exactly what value() answers", () => {

    const off = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(off.consolidatedValue({ option: "Network.Mtu" }), off.value("Network.Mtu"), "the default-off option must answer value()'s own reading");
    assert.equal(off.consolidatedValue({ option: "Network.Mtu" }), null, "and that reading is null, because a default-off option resolves to no value");

    const on = new FeatureOptions(JUMBO_CATEGORIES, JUMBO_OPTIONS);

    assert.equal(on.consolidatedValue({ option: "Network.Jumbo" }), on.value("Network.Jumbo"), "the default-on option must answer value()'s own reading");
    assert.equal(on.consolidatedValue({ option: "Network.Jumbo" }), "9000", "and that reading is the catalog's registered default");
  });

  test("a supplied empty property passes through as the caller's own statement", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.consolidatedValue({ fallback: "", option: "Network.Mtu" }), "",
      "what counts as an empty property is the caller's rule, so an empty string must answer rather than fall through to the catalog default");
  });

  test("configured-ness is read at the identity the option resolves for, and another identity's entry never reaches it", () => {

    const scoped = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu.devA.1200"]);

    assert.equal(scoped.consolidatedValue({ device: "devA", fallback: FALLBACK, option: "Network.Mtu" }), "1200", "the device that carries the entry reads it");
    assert.equal(scoped.consolidatedValue({ device: "devB", fallback: FALLBACK, option: "Network.Mtu" }), FALLBACK,
      "another device is unconfigured and must read the property");
    assert.equal(scoped.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), FALLBACK, "and so must a read carrying no device at all");

    /* The controller half needs its own fixture: the file's scoped fixtures declare exactly one value-centric option and it is device-scoped, so a
     * controller-scoped value option is built here. The stored value is one no other fixture in this block spells.
     */
    const controllerCategories: FeatureCategoryEntry[] = [{ description: "Scoped Options", name: "Scoped" }];
    const controllerOptions: Record<string, FeatureOptionEntry[]> = {

      Scoped: [{ default: false, defaultValue: "a", description: "Controller-only value option.", name: "ControllerValue", scopes: ["controller"] }]
    };
    const byController = new FeatureOptions(controllerCategories, controllerOptions, ["Enable.Scoped.ControllerValue.ctrlA.7"]);

    assert.equal(byController.consolidatedValue({ controller: "ctrlA", fallback: FALLBACK, option: "Scoped.ControllerValue" }), "7",
      "the controller that carries the entry reads it");
    assert.equal(byController.consolidatedValue({ controller: "ctrlB", fallback: FALLBACK, option: "Scoped.ControllerValue" }), FALLBACK,
      "another controller is unconfigured and must read the property");
    assert.equal(byController.consolidatedValue({ fallback: FALLBACK, option: "Scoped.ControllerValue" }), FALLBACK,
      "a controller-scoped option read with no controller resolves nowhere, so it is unconfigured and must read the property too");
  });

  test("an option that is not value-centric answers null, with a property supplied and without one", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Motion.Detect" }), null,
      "an option with no value to carry has nothing for a property to stand in for, so the property must not answer");
    assert.equal(fo.consolidatedValue({ option: "Motion.Detect" }), null, "and the answer is the same with no property supplied");
  });

  test("the read sees every write to the engine it is asked, with nothing to invalidate", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), FALLBACK, "the option is unconfigured to begin with, so the property answers");

    fo.setOption({ enabled: false, option: "Network.Mtu" });

    assert.equal(fo.consolidatedValue({ fallback: FALLBACK, option: "Network.Mtu" }), null,
      "the second read must see the write; a cached first answer would still be reporting the property");
  });
});

/* The accessor reports a declaration rather than resolving one, which is the whole distinction from `value()` beside it. The rows walk what that means where a
 * caller might expect the resolving to have already happened - the wildcard and the declared-empty default - and where the honest answer is an absence.
 */
describe("FeatureOptions - valueDefault", () => {

  const PICKER_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Picker Options", name: "Pick" }];

  const PICKER_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Pick: [

      { choices: [ { label: "A", value: "a" }, { label: "B", value: "b" } ], default: true, defaultValue: ALL_CHOICES, description: "Everything by default.",
        multiple: true, name: "Everything" },
      { choices: "sourced", default: true, defaultValue: "", description: "Nothing by default.", multiple: true, name: "Nothing" }
    ]
  };

  test("answers the registered default, with a numeric declaration in its string form and the lookup folding case", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.valueDefault("Network.Mtu"), "1500", "a string declaration answers itself");
    assert.equal(fo.valueDefault("Audio.Volume"), "50", "a numeric declaration answers the string form the value axis works in");
    assert.equal(fo.valueDefault("nEtWoRk.mTu"), "1500", "the lookup folds case exactly as every other option lookup does");
  });

  test("reports the wildcard and the declared-empty default verbatim rather than resolving either", () => {

    const fo = new FeatureOptions(PICKER_CATEGORIES, PICKER_OPTIONS);

    assert.equal(fo.valueDefault("Pick.Everything"), ALL_CHOICES, "the wildcard comes back as declared, since expanding it against a domain is valueList's job");
    assert.equal(fo.valueDefault("Pick.Nothing"), "", "a declared-empty default is the declaration as written, and not the absence of one");
  });

  test("answers undefined for an option that is not value-centric and for one the catalog does not carry", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.valueDefault("Motion.Detect"), undefined, "a boolean option registers no value-centric default");
    assert.equal(fo.valueDefault("Motion.Nonexistent"), undefined, "an option name the catalog does not carry");
  });
});

describe("FeatureOptions - getInteger and getFloat", () => {

  test("getInteger parses integer values and returns the number", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu.9000"]);

    assert.equal(fo.getInteger("Network.Mtu"), 9000);
  });

  test("getFloat parses the registered default value when unconfigured and default-enabled", () => {

    // Decimal values are not round-trippable through configuredOptions - the dot separator is also the scope / value delimiter - so we exercise getFloat via the
    // default-fallback path instead. A default-enabled value-centric option whose defaultValue is a decimal string surfaces that value through value() unchanged, and
    // getFloat parses it via parseFloat.
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [{ default: true, defaultValue: "1.5", description: "Gain multiplier.", name: "Gain" }]
    };
    const categories: FeatureCategoryEntry[] = [{ description: "Audio", name: "Audio" }];
    const fo = new FeatureOptions(categories, options);

    assert.equal(fo.getFloat("Audio.Gain"), 1.5);
  });

  test("returns null when disabled", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Network.Mtu"]);

    assert.equal(fo.getInteger("Network.Mtu"), null);
  });

  test("returns undefined when not configured and default is disabled", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    // Mtu default is false, so value() returns null and the numeric parser converts a null input to null. The integer contract says null for disabled.
    assert.equal(fo.getInteger("Network.Mtu"), null);
  });

  test("returns undefined when the stored value is non-numeric", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Network.Mtu.not-a-number"]);

    assert.equal(fo.getInteger("Network.Mtu"), undefined);
  });
});

describe("FeatureOptions - groups", () => {

  test("builds a forward index from group to children", () => {

    // In the fixture, Motion.Sensitivity declares `group: "Detect"`. The expanded group name is "Motion.Detect" (category + group).
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.deepEqual(fo.groups["Motion.Detect"], ["Motion.Sensitivity"]);
  });

  test("empty-string group lifts the child to the category level", () => {

    // `group: ""` is the "no sub-group, just the category" convention. The expanded group becomes just the category name.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.deepEqual(fo.groups["Audio"], ["Audio.Mute"]);
  });

  test("builds a reverse index from child to parent group (O(1) lookup)", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.groupParents["motion.sensitivity"], "Motion.Detect");
    assert.equal(fo.groupParents["audio.mute"], "Audio");
    assert.equal(fo.groupParents["motion.detect"], undefined, "an option without a group declaration must not appear in the reverse index");
  });
});

describe("FeatureOptions.isDependencyMet (SSOT predicate for dependency-hidden state)", () => {

  // Single source of truth for "is this grouped option's parent enabled at the current scope?" Replaces ad hoc parent-path reconstruction at every call site that
  // needs to know whether a grouped option's row is currently usable. The model owns the reverse index it builds at catalog rebuild and is the only place that
  // should derive a child option's parent.

  test("returns true for options that have no `group` declaration (no dependency to fail)", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.isDependencyMet("Motion.Detect"), true, "ungrouped option has no parent - the dependency rule trivially holds");
    assert.equal(fo.isDependencyMet("Network.Mtu"), true, "another ungrouped option - same trivial-true outcome");
  });

  test("returns true for a grouped option whose parent is enabled at the queried scope", () => {

    // Motion.Detect is on by default; Motion.Sensitivity's group is "Detect" so its parent is "Motion.Detect". With the parent enabled, the dependency holds.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.isDependencyMet("Motion.Sensitivity"), true, "parent Motion.Detect is enabled by default - the child's dependency is met");
  });

  test("returns false for a grouped option whose parent is explicitly disabled at global scope", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);

    assert.equal(fo.isDependencyMet("Motion.Sensitivity"), false, "parent Motion.Detect explicitly disabled - the child's dependency fails");
  });

  test("answers the same for any casing of the option name", () => {

    /* The reverse index is keyed on the lowercased canonical name, so the predicate folds the caller's spelling before reading it - the case-insensitive contract
     * the parameter documents and every other lookup on the model honors. Both directions are asserted, because a predicate that answered a fixed value for an
     * unrecognized spelling would satisfy either one alone.
     */
    const disabled = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);
    const enabled = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(disabled.isDependencyMet("motion.sensitivity"), false, "a lowercased name reaches the same disabled parent the catalog-cased spelling does");
    assert.equal(disabled.isDependencyMet("MOTION.SENSITIVITY"), false, "and so does an uppercased one, since the read folds the caller's spelling first");
    assert.equal(enabled.isDependencyMet("motion.sensitivity"), true, "and the same lowercased name reads true when that parent is enabled");
  });

  test("threads device + controller through `test()` for scope-aware dependency resolution", () => {

    // Parent disabled at the device scope only. From the global view the dependency is met (parent still enabled at global); from the device view it is not.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect.devA"]);

    assert.equal(fo.isDependencyMet("Motion.Sensitivity"), true,
      "from the global view, the parent's device-scope disable doesn't apply - dependency is met");
    assert.equal(fo.isDependencyMet("Motion.Sensitivity", "devA"), false,
      "from the device view, the parent's device-scope disable applies - dependency fails");
  });

  test("returns true for an option string that is not in the catalog at all (treated as having no dependency)", () => {

    // The predicate must not throw on stray strings (an exact-match miss on the reverse index returns undefined, which falls through to the "no parent" branch).
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.isDependencyMet("Unknown.Option"), true, "an unrecognized option has no parent in the reverse index - dependency trivially holds");
  });
});

describe("FeatureOptions - setters regenerate derived state", () => {

  test("assigning new configuredOptions rebuilds the lookup index", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    assert.equal(fo.test("Motion.Detect"), true, "default is enabled with no configured options");

    fo.configuredOptions = ["Disable.Motion.Detect"];

    assert.equal(fo.test("Motion.Detect"), false, "the new configuredOptions array must drive the lookup index");
    assert.equal(fo.exists("Motion.Detect"), true);
  });

  test("assigning a nullish configuredOptions falls back to an empty array", () => {

    // The setter tolerates a nullish input and reads it as no entries.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Disable.Motion.Detect"]);

    assert.equal(fo.test("Motion.Detect"), false);

    fo.configuredOptions = undefined;

    assert.deepEqual(fo.configuredOptions, []);
    assert.equal(fo.test("Motion.Detect"), true, "with an empty configured list the default is authoritative");
  });

  test("a setting that is not a list of strings is read for the strings it holds, by the constructor and the setter alike", () => {

    // A plugin's configuration arrives untyped, so each case is what a hand-edited file could hold, handed in as the setting the signature declares.
    const asSetting = (setting: unknown): string[] => setting as string[];
    const wellFormed = ["Disable.Motion.Detect"];

    assert.equal(new FeatureOptions(CATEGORIES, OPTIONS, wellFormed).configuredOptions, wellFormed, "a well-formed setting keeps its identity");

    for(const setting of [ "Disable.Motion.Detect", { options: ["Disable.Motion.Detect"] }, 5 ]) {

      const fo = new FeatureOptions(CATEGORIES, OPTIONS, asSetting(setting));

      assert.deepEqual(fo.configuredOptions, [], "a setting that is not a list holds no entries: " + JSON.stringify(setting));
      assert.equal(fo.test("Motion.Detect"), true, "so the default answers: " + JSON.stringify(setting));

      fo.configuredOptions = ["Disable.Motion.Detect"];
      fo.configuredOptions = asSetting(setting);

      assert.deepEqual(fo.configuredOptions, [], "and the setter reads it the same way: " + JSON.stringify(setting));
      assert.equal(fo.test("Motion.Detect"), true, "rebuilding the index from no entries: " + JSON.stringify(setting));
    }

    const mixed = asSetting([ null, "Disable.Motion.Detect", 5, {} ]);
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, mixed);

    assert.deepEqual(fo.configuredOptions, ["Disable.Motion.Detect"], "a list keeps its strings and drops everything else");
    assert.equal(fo.test("Motion.Detect"), false, "and the strings it keeps still mean what they say");

    fo.configuredOptions = [];
    fo.configuredOptions = mixed;

    assert.deepEqual(fo.configuredOptions, ["Disable.Motion.Detect"], "the setter keeps the same strings");
    assert.equal(fo.test("Motion.Detect"), false, "and indexes them");
  });

  test("assigning new options rebuilds defaults, value index, and groups", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const newCategories: FeatureCategoryEntry[] = [{ description: "Solo", name: "Solo" }];
    const newOptions: Record<string, FeatureOptionEntry[]> = {

      Solo: [{ default: true, defaultValue: 42, description: "Solo knob.", name: "Knob" }]
    };

    fo.categories = newCategories;
    fo.options = newOptions;

    assert.equal(fo.defaultValue("Solo.Knob"), true);
    assert.equal(fo.isValue("Solo.Knob"), true);
    assert.equal(fo.isValue("Motion.Detect"), false, "old options must be evicted from the value index");
  });

  test("assigning a nullish options map falls back to an empty record", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS);

    fo.options = undefined;

    assert.equal(fo.defaultValue("Motion.Detect"), false, "with no options defined the lookup resolves to the defaultReturnValue");
    assert.deepEqual({ ...fo.groups }, {});
  });
});

describe("FeatureOptions.setOption - encoded entry composition", () => {

  test("writes a global Enable entry for a non-value option and the lookup index reflects it immediately", () => {

    // Verifies the round-trip: setOption mutates the canonical configuredOptions array, and buildConfigIndex rebuilds the lookup so a subsequent test() reads
    // the new state without any caller-side index management.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect"]);
    assert.equal(fo.test("Motion.Detect"), true);
    assert.equal(fo.scope("Motion.Detect"), "global");
  });

  test("writes a Disable entry when enabled is false, and the value argument is silently dropped for disabled entries", () => {

    // The model encodes the resolution semantics: a disabled value-centric option has no meaningful value. The setter swallows the passed value rather than
    // emitting a malformed entry, so callers can hand whatever they have without pre-filtering.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: false, option: "Audio.Volume", value: 75 });

    assert.deepEqual(fo.configuredOptions, ["Disable.Audio.Volume"]);
    assert.equal(fo.value("Audio.Volume"), null, "value() on a disabled value-centric option returns null");
  });

  test("appends a value segment when enabled is true for a value-centric option", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Audio.Volume", value: 75 });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume=75"]);
    assert.equal(fo.value("Audio.Volume"), "75");
  });

  test("does not append a value segment when the option is not value-centric, even if a value is supplied", () => {

    // Defensive guard for callers that pass a value uniformly. The setter consults the model's own value-option registry to decide whether to emit the tail, so
    // the entry-format contract is honored from one place.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Motion.Detect", value: 999 });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect"]);
  });

  test("appends the scope id segment when id is supplied", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, id: "ABC123", option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect.ABC123"]);
    assert.equal(fo.test("Motion.Detect", "ABC123"), true);
    assert.equal(fo.scope("Motion.Detect", "ABC123"), "device");
  });

  test("emits both id and value segments for a scoped value-centric Enable entry", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, id: "ABC123", option: "Audio.Volume", value: 75 });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume.ABC123=75"]);
    assert.equal(fo.value("Audio.Volume", "ABC123"), "75");
  });

  test("replaces any prior entry for the same option-at-scope rather than accumulating duplicates", () => {

    // The set-as-replace semantic is core to why the renderer can stop tracking what was previously written. The model owns the prior-state drop end-to-end.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Audio.Volume.ABC123.10", "Disable.Audio.Volume.ABC123" ]);

    fo.setOption({ enabled: true, id: "ABC123", option: "Audio.Volume", value: 50 });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume.ABC123=50"], "prior scoped entries for the same option must be removed before the new one is written");
  });

  test("a prior entry at a different scope is preserved when setOption writes a different scope", () => {

    // The scope tag is part of the addressing - setting ABC123 must not affect XYZ789.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Detect.XYZ789"]);

    fo.setOption({ enabled: false, id: "ABC123", option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, [ "Enable.Motion.Detect.XYZ789", "Disable.Motion.Detect.ABC123" ]);
  });

  test("matching is case-insensitive when locating the prior entry to replace", () => {

    // The renderer composes entries from FeatureOptionEntry names whose casing varies by plugin; the model must match prior entries regardless of how they were
    // originally cased.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["enable.motion.detect.abc123"]);

    fo.setOption({ enabled: false, id: "ABC123", option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Disable.Motion.Detect.ABC123"]);
  });

  test("an empty id string is treated as global scope (no id segment emitted)", () => {

    // Defensive contract for callers that destructure a missing field into the empty string. The id is omitted from the entry when it has no length, matching
    // the encoded form for the global scope.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, id: "", option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect"]);
  });

  test("stores a list's supplied empty selection at either scope and reads it back as the selection it is", () => {

    // The round trip the empty selection has to survive: composed by the writer, decoded by the parser, and answered by the read - at the global scope and at a
    // device scope alike. Both entries are the bare-delimiter form, which is the spelling the grammar already had for "a value that is present and empty".
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: true, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const fo = new FeatureOptions(categories, options, []);

    fo.setOption({ enabled: true, option: "Motion.SmartDetect", value: "" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.SmartDetect="], "the global empty selection composes the bare-delimiter entry");
    assert.equal(fo.value("Motion.SmartDetect"), "", "and reads back as the empty selection rather than the registered default");

    fo.setOption({ enabled: true, id: "ABC123", option: "Motion.SmartDetect", value: "" });

    assert.deepEqual(fo.configuredOptions, [ "Enable.Motion.SmartDetect=", "Enable.Motion.SmartDetect.ABC123=" ],
      "the scoped empty selection composes the same way, alongside the global one");
    assert.equal(fo.value("Motion.SmartDetect", "ABC123"), "", "the scope carries its own empty selection");
    assert.deepEqual(fo.valueList({ device: "ABC123", option: "Motion.SmartDetect" }), [], "which selects no members");
  });

  test("a list asked to enable with no value at all composes exactly as every other option does", () => {

    // An omitted value says nothing about the selection, so the list gets the grammar's ordinary answers: the registered default where nothing is configured,
    // the bare entry globally, and a reduction to a clear at a scope.
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: true, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const fo = new FeatureOptions(categories, options, []);

    assert.equal(fo.value("Motion.SmartDetect"), "face,person", "an unconfigured list resolves the registered default");

    fo.setOption({ enabled: true, option: "Motion.SmartDetect" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.SmartDetect"], "the bare enable composes without a payload");
    assert.equal(fo.value("Motion.SmartDetect"), undefined, "which is enabled at an explicit scope with nothing given");

    const scoped = new FeatureOptions(categories, options, ["Enable.Motion.SmartDetect.ABC123=face"]);

    scoped.setOption({ enabled: true, id: "ABC123", option: "Motion.SmartDetect" });

    assert.deepEqual(scoped.configuredOptions, [], "and a scoped enable with no value still reduces to clearing the scope");
  });

  test("a supplied empty value on an option storing a single value persists nothing, at either scope", () => {

    // The parity boundary of the empty selection: only a list reads a supplied empty as something the user chose. Every other option answers the way it always
    // has - the bare entry globally, and a clear at a scope.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

    assert.deepEqual(applySetOption({ args: { enabled: true, option: "Audio.Volume", value: "" }, catalog, configuredOptions: [] }),
      ["Enable.Audio.Volume"], "the global write composes the bare form");
    assert.deepEqual(applySetOption({ args: { enabled: true, id: "ABC123", option: "Audio.Volume", value: "" }, catalog,
      configuredOptions: ["Enable.Audio.Volume.ABC123=50"] }), [], "the scoped write reduces to clearing the scope");
  });
});

describe("FeatureOptions.clearOption - addresses entries by intent", () => {

  test("removes the matching global entry and leaves unrelated entries intact", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Detect", "Disable.Audio.Mute" ]);

    fo.clearOption({ option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Disable.Audio.Mute"]);
    assert.equal(fo.exists("Motion.Detect"), false);
  });

  test("removes both bare and value-tail forms for a value-centric option at the same scope", () => {

    // The value-aware matcher must catch `Enable.Audio.Volume.ABC123.50` AND `Disable.Audio.Volume.ABC123` (the form without a value tail). Both lexically address
    // the same option-at-scope from the renderer's perspective.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [

      "Enable.Audio.Volume.ABC123.50",
      "Disable.Audio.Volume.ABC123",
      "Enable.Audio.Volume.XYZ789.30"
    ]);

    fo.clearOption({ id: "ABC123", option: "Audio.Volume" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume.XYZ789=30"], "only entries addressing the target scope are removed, and the survivor modernizes");
  });

  test("is a no-op fast path when no entry addresses the target - the configuredOptions reference is unchanged", () => {

    // Skipping the rebuild on no-match is an explicit optimization the implementation makes. Verifies the reference identity is preserved so the caller's snapshot
    // stays stable.
    const initial = [ "Enable.Motion.Detect", "Disable.Audio.Mute" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, initial);
    const before = fo.configuredOptions;

    fo.clearOption({ option: "Network.Mtu" });

    assert.equal(fo.configuredOptions, before, "no-match clear must not allocate a new array");
  });

  test("rejects entries that do not begin with Enable. or Disable. (defensive against external array tampering)", () => {

    // The configuredOptions array can be populated from user-edited JSON. A non-canonical prefix should be left alone rather than swept up by the matcher.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Motion.Detect", "Garbage.Motion.Detect" ]);

    fo.clearOption({ option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["Garbage.Motion.Detect"], "only canonical Enable/Disable entries are subject to removal");
  });

  test("matches across casing differences in both action prefix and option name", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "enable.motion.detect", "DISABLE.MOTION.DETECT.ABC123" ]);

    fo.clearOption({ option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, ["DISABLE.MOTION.DETECT.ABC123"], "the global clear removes only the global entry, regardless of casing");
  });

  test("does not match a non-value option that has a trailing segment - that segment must belong to a longer option name", () => {

    // For non-value options, any tail past the scope id implies a different option. The matcher must reject these to preserve the longer option's entry intact.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Motion.Detect.ABC123"]);

    // Motion is a category, not an option, and is not registered as value-centric. Clearing "Motion" must not subsume `Enable.Motion.Detect.ABC123`.
    fo.clearOption({ option: "Motion" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect.ABC123"]);
  });
});

describe("FeatureOptions - shared parser correctness", () => {

  // The matcher and the index builder both run entries through parseEntry, so a behavioral assertion that proves they agree on prefix-collision cases is the
  // black-box equivalent of testing the parser directly. Setup: a value-centric "Audio" option AND a value-centric "Audio.Volume" option in distinct categories,
  // verifying greedy longest-prefix matching picks the more specific option name.
  const COLLISION_CATEGORIES: FeatureCategoryEntry[] = [

    { description: "Audio (top-level)", name: "Audio" },
    { description: "Volume container", name: "Volume" }
  ];

  const COLLISION_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Audio: [{ default: false, defaultValue: 10, description: "Audio top-level value.", name: "" }],
    Volume: [{ default: false, defaultValue: 50, description: "Volume setting.", name: "" }]
  };

  // The two options expand to "Audio" and "Volume" respectively (a category with an empty-name option folds to just the category name). To create the genuine
  // prefix collision between "audio" and "audio.volume", we instead use a more direct setup with explicit option names.
  const NESTED_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Audio", name: "Audio" }];
  const NESTED_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Audio: [

      { default: false, defaultValue: 10, description: "Audio top-level value.", name: "" },
      { default: false, defaultValue: 50, description: "Audio volume sub-value.", name: "Volume" }
    ]
  };

  test("the greedy longest-prefix match prefers a more specific value-option name over a shorter prefix", () => {

    // Both "Audio" (expanded form: "audio") and "Audio.Volume" (expanded form: "audio.volume") are value-centric. An entry `Enable.Audio.Volume.50` must resolve
    // to the longer option (Audio.Volume = 50), not to the shorter option with a dotted value (Audio = "Volume.50").
    const fo = new FeatureOptions(NESTED_CATEGORIES, NESTED_OPTIONS, ["Enable.Audio.Volume.50"]);

    assert.equal(fo.value("Audio.Volume"), "50", "the longer value-option name wins: Audio.Volume resolves to 50");
    assert.equal(fo.value("Audio"), null, "Audio at the global scope is not explicitly enabled - the entry was claimed by Audio.Volume");
  });

  test("clearOption against a shorter prefix does not subsume entries whose tail belongs to a longer option", () => {

    // The reverse direction of the prior test: clearing Audio must not remove `Enable.Audio.Volume.50`, which addresses Audio.Volume.
    const fo = new FeatureOptions(NESTED_CATEGORIES, NESTED_OPTIONS, ["Enable.Audio.Volume.50"]);

    fo.clearOption({ option: "Audio" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume=50"], "the longer-option entry must survive a clear targeting the shorter prefix, modernized by it");
  });

  test("setOption replaces only entries that the shared parser resolves to the same target, not prefix collisions", () => {

    // setOption({ option: "Audio.Volume", id: undefined, value: 75 }) must overwrite `Enable.Audio.Volume.50` (same option) but leave any hypothetical entry that
    // resolves to a different option untouched. We mix the value-centric collision case with a sibling entry to confirm the matcher is precise.
    const fo = new FeatureOptions(COLLISION_CATEGORIES, COLLISION_OPTIONS, [ "Enable.Audio.10", "Enable.Volume.50" ]);

    // "Audio" and "Volume" both expand to bare category names; setOption against "Volume" must replace only the Volume entry.
    fo.setOption({ enabled: true, option: "Volume", value: 75 });

    assert.deepEqual(fo.configuredOptions, [ "Enable.Audio=10", "Enable.Volume=75" ],
      "the Audio entry survives, modernized by the save - it addresses a different lookup target than Volume");
  });

  test("first-write-wins on duplicate entries is preserved when the index is built through the shared parser", () => {

    // The shared parser must keep buildConfigIndex's first-write-wins semantic intact - the earliest entry in the array takes precedence over later duplicates.
    // This is the contract hand-edited configs rely on when an option is listed twice.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Disable.Motion.Detect", "Enable.Motion.Detect" ]);

    assert.equal(fo.test("Motion.Detect"), false, "the earliest entry (Disable) wins over the later duplicate (Enable)");
  });

  test("the index rebuild on a config-only mutation does not touch the catalog-derived state", () => {

    // Behavioral assertion that buildConfigIndex is the only thing that runs on setOption/clearOption/configuredOptions setter - the catalog (defaults, groups,
    // value options) does not change. We assert this indirectly by mutating a deep object the catalog rebuild would replace, then verifying it survives a config
    // mutation.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS);
    const groupsBefore = fo.groups;

    fo.setOption({ enabled: false, option: "Motion.Detect" });

    assert.equal(fo.groups, groupsBefore, "the groups reference must be the same object after a config mutation - the catalog was not rebuilt");
  });
});

// The payload delimiter gives a value its own separator, so dots are left to address and nothing else. These tests assert the reader and the writer against
// each other across both accepted forms: what the canonical "=" grammar decodes to, what the legacy dot grammar still decodes to for configurations authored
// before it, and what the composer writes.
describe("FeatureOptions - the value payload delimiter", () => {

  test("a global value round-trips verbatim with periods and spaces intact", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume=St. Andrews"]);

    assert.equal(fo.value("Audio.Volume"), "St. Andrews", "everything behind the delimiter is the value, punctuation and original casing preserved");
  });

  test("a scoped value round-trips verbatim, with the id read from the segment ahead of the delimiter", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.123=Mr. Smith's Garden"]);

    assert.equal(fo.value("Audio.Volume", "123"), "Mr. Smith's Garden");
    assert.equal(fo.value("Audio.Volume"), null, "a scoped value must not leak up to the global lookup");
  });

  test("only the first delimiter splits, so a value may contain further ones", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.Kitchen=EQ=flat"]);

    assert.equal(fo.value("Audio.Volume", "Kitchen"), "EQ=flat", "the address ends at the first delimiter and the rest is value, delimiters included");
  });

  test("an empty value behind the delimiter reads as unspecified", () => {

    // The engine already treats an empty value as "no value given" wherever it appears, and the delimiter form is no exception.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume="]);

    assert.equal(fo.test("Audio.Volume"), true, "the option is still explicitly enabled");
    assert.equal(fo.value("Audio.Volume"), undefined, "enabled at an explicit scope with no value to report");
  });

  test("the legacy global form reads a single trailing segment as the value", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.50"]);

    assert.equal(fo.value("Audio.Volume"), "50");
  });

  test("a legacy scoped value round-trips verbatim with periods, spaces, and apostrophes intact", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.Kitchen.St. Cecilia's 7.1 Mix"]);

    assert.equal(fo.value("Audio.Volume", "Kitchen"), "St. Cecilia's 7.1 Mix",
      "everything past the id segment is the value, with punctuation and original casing preserved");
  });

  test("a legacy trailing period and a legacy multi-dot value both survive the round-trip", () => {

    // Under the legacy form the value is whatever follows the id's dot, so neither a terminal period nor interior ones need escaping.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, [ "Enable.Audio.Volume.Kitchen.Zone 1.", "Enable.Network.Mtu.Attic.a.b.c" ]);

    assert.equal(fo.value("Audio.Volume", "Kitchen"), "Zone 1.");
    assert.equal(fo.value("Network.Mtu", "Attic"), "a.b.c");
  });

  test("a legacy dotted remainder reads as id-and-value rather than as a global value", () => {

    // The documented reading of the ambiguity the legacy form cannot settle: with no id segment to anchor on, a global value containing a period is
    // indistinguishable from a scope id followed by a value, and the scoped reading wins. Expressing that unambiguously is what the delimiter form is for. The
    // value keeps the space that trailed the period in the authored text.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.St. Andrews"]);

    assert.equal(fo.value("Audio.Volume", "St"), " Andrews", "the first segment is the scope id and the remainder is the value");
    assert.equal(fo.value("Audio.Volume"), null, "no global value is registered - Audio.Volume is default-off and unset at the global scope");
  });

  test("a dotted address ahead of the delimiter falls back to the legacy reading", () => {

    // The canonical grammar never writes a dotted address, so the delimiter cannot be claiming this entry. It reads under the legacy dot grammar instead, with
    // the "=" as ordinary value text - the reading a configuration authored before the delimiter existed meant: an id followed by a free-form value.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.a.b=x"]);

    assert.equal(fo.value("Audio.Volume", "a"), "b=x", "the first segment is the scope id and the delimiter lives inside the value");
    assert.equal(fo.value("Audio.Volume"), null, "no global value is registered");
  });

  test("the greedy longest-prefix match holds across the delimiter form", () => {

    // The same discipline the legacy form gets: with both "Audio" and "Audio.Volume" value-centric, `Enable.Audio.Volume=50` must bind to the longer option name
    // rather than to "Audio" carrying the value "Volume=50".
    const categories: FeatureCategoryEntry[] = [{ description: "Audio", name: "Audio" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Audio: [

        { default: false, defaultValue: 10, description: "Audio top-level value.", name: "" },
        { default: false, defaultValue: 50, description: "Audio volume sub-value.", name: "Volume" }
      ]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Audio.Volume=50"]);

    assert.equal(fo.value("Audio.Volume"), "50", "the longer value-option name wins");
    assert.equal(fo.value("Audio"), null, "the shorter option must not claim the entry");
  });

  test("the composer writes the delimiter form at both scopes, and the bare form when there is no value", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Audio.Volume", value: "St. Andrews" });
    fo.setOption({ enabled: true, id: "Kitchen", option: "Network.Mtu", value: "9000" });
    fo.setOption({ enabled: true, option: "Motion.Detect" });

    assert.deepEqual(fo.configuredOptions, [ "Enable.Audio.Volume=St. Andrews", "Enable.Network.Mtu.Kitchen=9000", "Enable.Motion.Detect" ]);
    assert.equal(fo.value("Audio.Volume"), "St. Andrews", "a free-form global value round-trips through the composer");
    assert.equal(fo.value("Network.Mtu", "Kitchen"), "9000");
  });

  test("the composer trims a value, and composes the bare form when nothing survives the trim", () => {

    // Trimming belongs to the writer, not the parser: this is the framework's only writer, while a hand-authored entry is taken exactly as the grammar reads it.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Audio.Volume", value: "  St. Andrews  " });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume=St. Andrews"], "surrounding whitespace is trimmed before composing");
    assert.equal(fo.value("Audio.Volume"), "St. Andrews");

    fo.setOption({ enabled: true, option: "Audio.Volume", value: "   " });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume"], "a value that is only whitespace composes the bare form, never an empty payload");
    assert.equal(fo.value("Audio.Volume"), undefined, "enabled at an explicit scope with no value to report");
  });

  test("whitespace around the delimiter is tolerated, and normalization emits the tight form", () => {

    // A hand-authored entry with the delimiter padded out reads exactly as the tight form the composer writes, at either scope. The address is right-trimmed and
    // the value trimmed; dots stay exact, so this tolerance never reaches the address separators.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const padded = [ "Enable.Audio.Volume = 50", "Enable.Network.Mtu.Kitchen = 9000" ];
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, padded);

    assert.equal(fo.value("Audio.Volume"), "50", "the padded global form resolves as the tight form does");
    assert.equal(fo.value("Network.Mtu", "Kitchen"), "9000", "the padded scoped form resolves as the tight form does");

    assert.deepEqual(normalizeConfiguredOptions(catalog, padded), [ "Enable.Audio.Volume=50", "Enable.Network.Mtu.Kitchen=9000" ],
      "saving converges the padded form on the tight canonical one");
  });

  test("a value-centric option set at a scope without a value persists nothing", () => {

    // The grammar has no scoped spelling for "enabled here, nothing given": the bare form would put the id where the legacy grammar reads a global value, and a
    // trailing delimiter is the shape base64 padding takes in a legacy entry. So the mutation reduces to clearing the scope, and resolution falls back to
    // inheritance - here, the catalog default.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);
    const before = fo.configuredOptions;

    fo.setOption({ enabled: true, id: "ABC123", option: "Audio.Volume" });

    assert.equal(fo.configuredOptions, before, "nothing to record and nothing to drop, so the array reference is unchanged");
    assert.equal(fo.test("Audio.Volume", "ABC123"), false, "resolution falls through to the catalog default");
    assert.equal(fo.scope("Audio.Volume", "ABC123"), "none", "no scope claims the option");
    assert.equal(fo.value("Audio.Volume"), null, "and no global value is invented out of the id");
  });

  test("the legacy bare-with-id form keeps its global-value reading", () => {

    // Locked in for configurations that predate the delimiter: on an option declaring no domain the single trailing segment is this option's global value and
    // nothing else, so a device named like it resolves against that global entry rather than one of its own.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.ABC123"]);

    assert.equal(fo.value("Audio.Volume"), "ABC123", "the trailing segment reads as the global value");
    assert.equal(fo.scope("Audio.Volume", "ABC123"), "global", "a device spelling the same text has no entry of its own");
    assert.equal(fo.value("Audio.Volume", "ABC123"), "ABC123", "so it reads the global value");
  });

  test("a legacy global value ending in base64 padding keeps its legacy reading", () => {

    // The field case the content rule exists for: a base64-encoded key ends in "=" padding, which puts a bare delimiter at the end of a legacy-form entry. A
    // contentless payload can never be canonical, so the entry stays a legacy global value with its padding intact - one or two padding characters alike.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="]);

    assert.equal(fo.value("Audio.Volume"), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "the padding is part of the value, not a payload delimiter");
    assert.equal(fo.test("Audio.Volume"), true, "the option reads as explicitly enabled at the global scope");

    const doublePadded = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.AAECAwQFBgcICQoLDA0ODw=="]);

    assert.equal(doublePadded.value("Audio.Volume"), "AAECAwQFBgcICQoLDA0ODw==", "double padding reads the same way");
  });

  test("a legacy scoped value ending in base64 padding keeps its legacy reading", () => {

    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.Kitchen.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="]);

    assert.equal(fo.value("Audio.Volume", "Kitchen"), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "the id-and-value reading survives the trailing padding");
    assert.equal(fo.value("Audio.Volume"), null, "and nothing leaks to the global scope");
  });

  test("a value with no content never persists, at either scope", () => {

    // The content rule, from the writer's side: a value that is empty or all "=" once trimmed sits outside the canonical value domain, per the hasValueContent
    // predicate the writer and the parser share. Globally the enable persists bare; at a scope the mutation reduces to a clear.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, []);

    fo.setOption({ enabled: true, option: "Audio.Volume", value: "==" });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume"], "an all-delimiter value composes the bare global form");

    fo.setOption({ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "  =  " });

    assert.deepEqual(fo.configuredOptions, ["Enable.Audio.Volume"], "an all-delimiter value at a scope persists nothing");
  });

  test("a global set replaces a legacy padding-form entry addressing the same option", () => {

    // The settling moment for the base64 legacy form: the user re-saves the option and the padding-form entry is replaced by the canonical spelling rather than
    // accumulating beside it. Cross-form replacement falls out of the shared parser, exactly as it does for every other legacy shape.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = ["Enable.Audio.Volume.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="];
    const after = applySetOption({ args: { enabled: true, option: "Audio.Volume", value: "50" }, catalog, configuredOptions: before });

    assert.deepEqual(after, ["Enable.Audio.Volume=50"], "one surviving entry in the canonical form");
  });

  test("a write replaces a legacy-form entry addressing the same scope, leaving one surviving entry", () => {

    // Cross-form replacement has to fall out of the shared parser rather than any special-casing: the matcher decodes the legacy entry to the same option-at-scope
    // the new write addresses, so a webUI edit overwrites it instead of leaving a duplicate behind.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = [ "Enable.Audio.Volume.Kitchen.St. Cecilia's 7.1 Mix", "Enable.Motion.Detect" ];
    const after = applySetOption({ args: { enabled: true, id: "Kitchen", option: "Audio.Volume", value: "Zone 1.2" }, catalog, configuredOptions: before });

    assert.deepEqual(after, [ "Enable.Motion.Detect", "Enable.Audio.Volume.Kitchen=Zone 1.2" ], "the legacy entry at that scope is replaced, not accumulated");
  });

  test("a scoped all-delimiter payload keeps its legacy reading on a list option too", () => {

    // The empty selection is spelled with the zero-length payload alone. An all-"=" payload is the shape base64 padding takes at the end of a legacy entry, so
    // the collision guard holds for every option: the whole tail reads as this option's global value and no scope is claimed.
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: false, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const fo = new FeatureOptions(categories, options, ["Enable.Motion.SmartDetect.ABC123=="]);

    assert.equal(fo.value("Motion.SmartDetect"), "ABC123==", "the tail reads as a legacy global value, padding intact");
    assert.equal(fo.scope("Motion.SmartDetect", "ABC123"), "global", "the id segment is value text here, so no device scope is claimed");
  });

  test("a zero-length scoped payload on an option storing a single value still reads under the legacy grammar", () => {

    // The carve-out's other boundary, and the constraint a plugin converting an option to a list accepts: without the list declaration this entry is exactly the
    // base64-padding shape, so the tail stays a legacy global value.
    const fo = new FeatureOptions(CATEGORIES, OPTIONS, ["Enable.Audio.Volume.Kitchen="]);

    assert.equal(fo.value("Audio.Volume"), "Kitchen=", "the tail reads as a legacy global value, delimiter intact");
    assert.equal(fo.scope("Audio.Volume", "Kitchen"), "global", "and no scoped entry is claimed");
  });
});

/* The legacy dot form's single trailing segment could spell this option's global value or an enable at a scope carrying that same name, and it gets one reading. An
 * option's declaration is what settles which - a segment naming one of the members the catalog declares inline is the value, a segment naming none of them but
 * spelling a legal identifier is the scope, a segment on a source name is the scope, and a segment on an option declaring no domain is the value. The rows below walk
 * those, the case fold the membership test matches on, and the forms beside them the reading must leave untouched.
 */
describe("FeatureOptions - the legacy dot form's trailing segment", () => {

  const PIN_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];

  const PIN_CHOICES = [ { label: "High", value: "High" }, { label: "Medium", value: "Medium" }, { label: "Low", value: "Low" } ];

  const PIN_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Video: [

      { choices: PIN_CHOICES, default: false, defaultValue: "Medium", description: "Stream quality selection.", name: "Only" },
      { choices: "streams", default: false, defaultValue: "Medium", description: "An option whose choices a webUI source derives.", name: "Sourced" },
      { default: false, defaultValue: 50, description: "A value option declaring no choices at all.", name: "Bitrate" }
    ]
  };

  const pinnedWith = (configured: string[]): FeatureOptions => new FeatureOptions(PIN_CATEGORIES, structuredClone(PIN_OPTIONS), configured);

  test("a segment naming a declared member is the option's value, and no enable at a scope spelling it", () => {

    // The value a configuration authored by hand carries: the segment is the domain's own text, so the entry says what the option is set to and nothing about any
    // device. Reading it as a scope as well would invent a device out of the value.
    const fo = pinnedWith(["Enable.Video.Only.High"]);

    assert.equal(fo.value("Video.Only"), "High", "the segment reads as the global value");
    assert.equal(fo.scope("Video.Only", "High"), "global", "a device named like the member resolves against that global entry rather than one of its own");
    assert.equal(fo.value("Video.Only", "High"), "High", "so it reads the fixed value, not the absence a bare scoped enable reports");

    const catalog = buildCatalogIndex(PIN_CATEGORIES, PIN_OPTIONS);
    const configIndex = buildConfigIndex(catalog, ["Enable.Video.Only.High"]);

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Video.Only.High"], option: "Video.Only" })],
      [{ enabled: true, id: "", value: "High" }], "the enumeration reports the value reading alone");
    assert.equal(optionExists({ catalog, configIndex, id: "High", option: "Video.Only" }), false, "and nothing is configured at a scope named like the member");
  });

  test("a scoped write at a name the member spells lands beside the existing entry rather than replacing it", () => {

    // The matcher decodes an entry through the same parse the index does, so an entry carrying no scope reading is not an entry a scoped write can claim.
    const fo = pinnedWith(["Enable.Video.Only.High"]);

    fo.setOption({ enabled: true, id: "High", option: "Video.Only", value: "Low" });

    assert.deepEqual(fo.configuredOptions, [ "Enable.Video.Only.High", "Enable.Video.Only.High=Low" ], "the earlier entry survives the write verbatim");
    assert.equal(fo.value("Video.Only"), "High", "and still answers globally");
    assert.equal(fo.value("Video.Only", "High"), "Low", "while the device that spells the member now carries a value of its own");
  });

  test("membership folds case, so a member named in any casing reads as the value", () => {

    // The fold is the engine's one matching policy for values, and the reading follows it rather than the spelling the catalog happens to declare.
    const fo = pinnedWith(["Enable.Video.Only.hIgH"]);

    assert.equal(fo.value("Video.Only"), "hIgH", "the value comes back in the casing the entry was written in");
    assert.equal(fo.scope("Video.Only", "hIgH"), "global", "and the case variant loses its scope reading exactly as the declared spelling does");
  });

  test("a segment naming no member but spelling a legal identifier is the scope, and registers no value", () => {

    // What its author meant: the option turned on for one device. Reading the identifier as a value as well would set the option to that device's serial for
    // every device that inherits from the global scope.
    const fo = pinnedWith(["Enable.Video.Only.ABCD1234"]);

    assert.equal(fo.scope("Video.Only", "ABCD1234"), "device", "the entry enables the option at the scope it names");
    assert.equal(fo.value("Video.Only", "ABCD1234"), undefined, "enabled there with nothing stored");
    assert.equal(fo.value("Video.Only"), null, "and no global value is registered - the option is default-off and unset at the global scope");
  });

  test("an option whose domain a source derives reads the segment as the scope, and one declaring no domain reads it as the global value", () => {

    // Neither offers members this side can compare against - a source's list lives on the page holding the device record - so the declaration itself decides. A
    // source name says the option has a domain, so a segment is no value it can vouch for and is the device its author addressed; no declaration leaves the value.
    const sourced = pinnedWith(["Enable.Video.Sourced.High"]);

    assert.equal(sourced.value("Video.Sourced"), null, "no global value registers on the source name");
    assert.equal(sourced.scope("Video.Sourced", "High"), "device", "the segment is the scope it names");

    const undeclared = pinnedWith(["Enable.Video.Bitrate.High"]);

    assert.equal(undeclared.value("Video.Bitrate"), "High", "an option declaring no choices reads the value");
    assert.equal(undeclared.scope("Video.Bitrate", "High"), "global", "and addresses no scope at all");
  });

  test("a segment the identifier rule turns away is the value, with its raw tail on the index beside it", () => {

    // A base64 value's padding is the field case: it carries the delimiter, so no composer could address a scope spelling it. The catalog has nothing to say
    // about this one - the grammar is what leaves the scope reading unwritable - so the raw tail stays on the index, where no address can reach it.
    const catalog = buildCatalogIndex(PIN_CATEGORIES, PIN_OPTIONS);
    const configIndex = buildConfigIndex(catalog, ["Enable.Video.Only.ABC123=="]);

    assert.deepEqual(configIndex.get("video.only"), { enabled: true, value: "ABC123==" }, "the value reading");
    assert.deepEqual(configIndex.get("video.only.abc123=="), { enabled: true }, "and the raw tail beside it, which no address reaches");
  });

  test("the delimiter form and a multi-segment tail read exactly as they always have", () => {

    // The reading reaches one shape and no other. A canonical scoped entry whose id spells a declared member is still that scope's entry, because the "=" says so
    // outright, and a dotted tail is still an id followed by a value.
    const canonical = pinnedWith(["Enable.Video.Only.High=Low"]);

    assert.equal(canonical.value("Video.Only", "High"), "Low", "the delimiter form addresses the scope its id names, member or not");
    assert.equal(canonical.value("Video.Only"), null, "and claims no global value");

    const legacy = pinnedWith(["Enable.Video.Only.High.Low"]);

    assert.equal(legacy.value("Video.Only", "High"), "Low", "a multi-segment tail is an id followed by a value");
    assert.equal(legacy.value("Video.Only"), null, "with nothing registered globally");

    const global = pinnedWith(["Enable.Video.Only=High"]);

    assert.equal(global.value("Video.Only"), "High", "and the global delimiter form is the unambiguous spelling of the same value");
    assert.equal(global.scope("Video.Only", "High"), "global", "which addresses no scope at all");
  });

  test("an option the catalog names exactly like the tail owns the entry, to the index and to the enumeration alike", () => {

    /* The catalog a plugin holds while it converts a set of boolean toggles into one value option and carries both through a deprecation window: the tail of a
     * legacy entry spells a declared member of the value option as well as the name of the boolean beside it. The dotted form is the only spelling the boolean's
     * entry has while the value has the "=" form, so the tail is the boolean's, and what this asserts is that every reader says so. A reader that went on
     * reporting the value would have the engine contradicting itself about one entry, which is the whole reason the parse result is shared.
     */
    const categories: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Video: [

        { choices: PIN_CHOICES, default: false, defaultValue: "Medium", description: "Stream quality selection.", name: "Stream" },
        { default: false, description: "The boolean option whose name a declared member also spells.", name: "Stream.High" }
      ]
    };
    const configured = ["Enable.Video.Stream.High"];
    const catalog = buildCatalogIndex(categories, options);
    const fo = new FeatureOptions(categories, structuredClone(options), [...configured]);

    assert.equal(fo.value("Video.Stream"), null, "the value option carries no value");
    assert.equal(fo.test("Video.Stream.High"), true, "because the boolean of that name is what the entry enables");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: configured, option: "Video.Stream" })], [],
      "and the enumeration reports nothing for the value option, which is what agreeing with the index means here");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: configured, option: "Video.Stream.High" })],
      [{ enabled: true, id: "" }], "the one record the entry yields is the boolean");
  });

  test("the deprecation-window catalog's scoped entry is the boolean's, not an id and a value for the option its name extends", () => {

    /* The same catalog one row up, asked about a scoped entry rather than a global one. The composer spells the boolean's scoped entry as the option name plus
     * one identifier, so `Enable.Video.Stream.High.ABC` is that boolean at the identity ABC and every reader says so. The same tail also spells the legacy
     * id-and-value pair Video.Stream at "High" carrying "ABC", and the boolean's reading is the one that stands, because the dotted form is the only spelling
     * its entry has...so a save leaves the entry exactly where the plugin's own writer put it.
     */
    const categories: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Video: [

        { choices: PIN_CHOICES, default: false, defaultValue: "Medium", description: "Stream quality selection.", name: "Stream" },
        { default: false, description: "The boolean option whose name a declared member also spells.", name: "Stream.High" }
      ]
    };
    const configured = ["Enable.Video.Stream.High.ABC"];
    const catalog = buildCatalogIndex(categories, options);
    const fo = new FeatureOptions(categories, structuredClone(options), [...configured]);

    assert.equal(normalizeConfiguredOptions(catalog, configured), configured, "a save finds nothing to rewrite, so the input reference comes back");
    assert.equal(fo.test("Video.Stream.High", "ABC"), true, "the boolean resolves at the identity the entry names");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: configured, option: "Video.Stream" })], [],
      "the value option the boolean's name extends has nothing configured");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: configured, option: "Video.Stream.High" })], [{ enabled: true, id: "ABC" }],
      "and the one record the entry yields is the boolean at that identity");
  });
});

/* Each row below holds one step of the order a legacy single trailing segment reads by, first match first: a segment carrying the delimiter, a tail naming a declared
 * option exactly, an option declaring scopes without the global level, an option declaring choices, and everything else, with a segment carrying no content outside
 * the order altogether. The rows read each entry through the lookup index, the enumerators, the normalizer and the transforms together, because the parse is the one
 * statement of what an entry means and each of them has to say the same thing.
 */
describe("FeatureOptions - the order a legacy single trailing segment reads by", () => {

  const ORDER_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Picker Options", name: "Pick" }];

  const ORDER_CHOICES = [ { label: "High", value: "High" }, { label: "Low", value: "Low" }, { label: "Padded", value: "E=" } ];

  const ORDER_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Pick: [

      { default: false, defaultValue: "", description: "No declared domain and no declared scopes.", name: "Free" },
      { default: false, defaultValue: "", description: "No declared domain, scopes carrying the global level.", name: "FreeGlobal", scopes: [ "device", "global" ] },
      { choices: "sourced", default: false, defaultValue: "", description: "A domain a webUI source derives.", name: "Sourced" },
      { choices: ORDER_CHOICES, default: false, defaultValue: "Low", description: "A domain declared inline.", name: "Inline" },
      { default: false, defaultValue: "", description: "Scopes without the global level.", name: "DeviceOnly", scopes: ["device"] },
      { choices: ORDER_CHOICES, default: false, defaultValue: "Low", description: "An inline domain without the global level.", name: "DeviceInline",
        scopes: ["device"] },
      { default: false, defaultValue: "", description: "A value option a boolean's name extends.", name: "Parent" },
      { default: false, description: "The boolean extending that name.", name: "Parent.Child" }
    ]
  };

  // One option per declaration the exclusions and the delimiter arm reach, with the lookup key each registers under.
  const DECLARATIONS = [ { key: "pick.free", option: "Pick.Free" }, { key: "pick.inline", option: "Pick.Inline" }, { key: "pick.sourced", option: "Pick.Sourced" },
    { key: "pick.deviceonly", option: "Pick.DeviceOnly" } ];

  const catalog = buildCatalogIndex(ORDER_CATEGORIES, ORDER_OPTIONS);

  const featureOptionsWith = (configured: readonly string[]): FeatureOptions => new FeatureOptions(ORDER_CATEGORIES, structuredClone(ORDER_OPTIONS), [...configured]);

  const indexOf = (entry: string): unknown[] => [...buildConfigIndex(catalog, [entry]).entries()];

  const recordsOf = (entry: string, option: string): unknown[] => [...enumerateConfiguredEntries({ catalog, configuredOptions: [entry], option })];

  const walkOf = (entry: string, id: string): unknown[] => [...enumerateScopeEntries({ catalog, configuredOptions: [entry], id })];

  // Assert everything that says an entry is a scoped enable alone, verbatim: the raw tail is its only key, a save leaves it as written, and each reader and transform
  // reads it at the identity it names and nowhere else.
  const assertScopedEnable = (entry: string, option: string, id: string): void => {

    const configuredOptions = [entry];
    const fo = featureOptionsWith([entry]);

    assert.deepEqual(indexOf(entry), [[ option.toLowerCase() + "." + id.toLowerCase(), { enabled: true } ]], "the raw tail is the entry's only key");
    assert.equal(normalizeConfiguredOptions(catalog, configuredOptions), configuredOptions, "a save leaves it as written");
    assert.equal(fo.scope(option, id), "device", "it resolves at the identity it names");
    assert.equal(fo.test(option, id), true, "enabled there");
    assert.equal(fo.value(option, id), undefined, "with nothing stored");
    assert.equal(fo.consolidatedValue({ device: id, option }), undefined, "and the consolidated read says the same");
    assert.equal(fo.isScopeDevice(option, id), true, "the device level holds it");
    assert.equal(fo.isScopeGlobal(option), false, "the global level does not");
    assert.equal(fo.exists(option), false, "so nothing exists at the global level");
    assert.deepEqual(recordsOf(entry, option), [{ enabled: true, id }], "the record carries the identity");
    assert.deepEqual(walkOf(entry, id), [{ enabled: true, id, option }], "and the scope walk reports it");
    assert.deepEqual(applyClearScope({ args: { id }, catalog, configuredOptions }), [], "forgetting the identity removes it");
    assert.deepEqual(applyMoveScope({ args: { from: id, to: "devZ" }, catalog, configuredOptions }), [], "moving the identity forgets it, there being no value to write");
    assert.deepEqual(applyClearOption({ args: { id, option }, catalog, configuredOptions }), [], "clearing the option at the identity removes it");
    assert.deepEqual(applyClearOption({ args: { option }, catalog, configuredOptions }), configuredOptions, "a global clear keeps it");
    assert.deepEqual(applySetOption({ args: { enabled: true, option, value: "x" }, catalog, configuredOptions }), [ entry, "Enable." + option + "=x" ],
      "and a global write lands beside it");
  };

  // Assert everything that says an entry is the global value alone: the option's own name is its only key, and nothing reads it at the identity it spells.
  const assertGlobalValue = (entry: string, option: string, segment: string): void => {

    const configuredOptions = [entry];
    const canonical = "Enable." + option + "=" + segment;
    const fo = featureOptionsWith([entry]);

    assert.deepEqual(indexOf(entry), [[ option.toLowerCase(), { enabled: true, value: segment } ]], "the option's own name is the entry's only key");
    assert.equal(fo.value(option), segment, "the segment is the global value");
    assert.equal(fo.value(option, segment), segment, "a device spelling it reads that global value");
    assert.equal(fo.scope(option, segment), "global", "and resolves against the global entry");
    assert.equal(fo.exists(option, segment), false, "because nothing exists at that identity");
    assert.equal(fo.isScopeDevice(option, segment), false, "so the device level holds nothing");
    assert.deepEqual(recordsOf(entry, option), [{ enabled: true, id: "", value: segment }], "the record is the global value");
    assert.deepEqual(walkOf(entry, segment), [], "and no scope walk reports it");
    assert.deepEqual(applyClearOption({ args: { option }, catalog, configuredOptions }), [], "a global clear removes it");
    assert.deepEqual(applyClearOption({ args: { id: segment, option }, catalog, configuredOptions }), [canonical], "a clear at the identity keeps it, modernized");
    assert.deepEqual(applyClearScope({ args: { id: segment }, catalog, configuredOptions }), [canonical], "and forgetting the identity keeps it too");
    assert.equal(applyMoveScope({ args: { from: segment, to: "devZ" }, catalog, configuredOptions }), configuredOptions, "moving the identity moves nothing");
    assert.deepEqual(applySetOption({ args: { enabled: true, id: segment, option, value: "V" }, catalog, configuredOptions }),
      [ canonical, "Enable." + option + "." + segment + "=V" ], "a write at the identity keeps the global beside the new entry");
  };

  test("a segment carrying the delimiter is the global value under every declaration, and a save rewrites it", () => {

    for(const { key, option } of DECLARATIONS) {

      const entry = "Enable." + option + ".ABC==";

      assert.deepEqual(indexOf(entry), [ [ key + ".abc==", { enabled: true } ], [ key, { enabled: true, value: "ABC==" } ] ],
        "the value key beside a raw tail nothing can address");
      assert.deepEqual(normalizeConfiguredOptions(catalog, [entry]), ["Enable." + option + "=ABC=="], "the rewrite states the value outright");
      assert.deepEqual(recordsOf(entry, option), [{ enabled: true, id: "", value: "ABC==" }], "and the record is the global value");
    }

    assert.deepEqual(indexOf("Enable.Pick.Inline.E="), [[ "pick.inline", { enabled: true, value: "E=" } ]],
      "an inline member carrying the delimiter is the value alone");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.Inline.E="]), ["Enable.Pick.Inline=E="], "and a save rewrites it too");
  });

  test("a tail naming a declared option exactly is that option's entry, primary key alone and verbatim", () => {

    const entry = "Enable.Pick.Parent.Child";
    const configuredOptions = [entry];
    const fo = featureOptionsWith([entry]);

    assert.deepEqual(indexOf(entry), [[ "pick.parent.child", { enabled: true } ]], "the tail's own key alone");
    assert.equal(normalizeConfiguredOptions(catalog, configuredOptions), configuredOptions, "a save leaves it as written");
    assert.equal(fo.test("Pick.Parent.Child"), true, "the option the tail names is what the entry enables");
    assert.equal(fo.value("Pick.Parent"), null, "the shorter value option carries no value");
    assert.deepEqual(recordsOf(entry, "Pick.Parent"), [], "and has nothing configured");
    assert.deepEqual(recordsOf(entry, "Pick.Parent.Child"), [{ enabled: true, id: "" }], "the one record is the named option's");
  });

  test("an option declaring scopes without the global level reads any segment as the scope it names", () => {

    assertScopedEnable("Enable.Pick.DeviceOnly.dev1", "Pick.DeviceOnly", "dev1");
  });

  test("a declared member on an option without the global level is the scope it names too, since the option has no global value to carry it", () => {

    assertScopedEnable("Enable.Pick.DeviceInline.High", "Pick.DeviceInline", "High");
    assertScopedEnable("Enable.Pick.DeviceInline.dev1", "Pick.DeviceInline", "dev1");
  });

  test("an inline member is the value alone, verbatim", () => {

    const entry = "Enable.Pick.Inline.High";
    const configuredOptions = [entry];

    assert.deepEqual(indexOf(entry), [[ "pick.inline", { enabled: true, value: "High" } ]], "the option's own name is the entry's only key");
    assert.equal(normalizeConfiguredOptions(catalog, configuredOptions), configuredOptions, "a save leaves it as written");
    assert.deepEqual(applyClearOption({ args: { id: "High", option: "Pick.Inline" }, catalog, configuredOptions }), configuredOptions,
      "a clear at the identity it spells keeps it");
    assert.deepEqual(applyClearOption({ args: { option: "Pick.Inline" }, catalog, configuredOptions }), [], "and a global clear removes it");
  });

  test("an inline non-member is a scoped enable alone, verbatim", () => {

    assertScopedEnable("Enable.Pick.Inline.dev1", "Pick.Inline", "dev1");
  });

  test("any segment on a source name is a scoped enable alone, verbatim, even one spelling a likely value", () => {

    assertScopedEnable("Enable.Pick.Sourced.dev1", "Pick.Sourced", "dev1");
    assertScopedEnable("Enable.Pick.Sourced.High", "Pick.Sourced", "High");
  });

  test("a source name registers no global value, so another device reads the default rather than the segment", () => {

    const fo = featureOptionsWith(["Enable.Pick.Sourced.dev1"]);

    assert.equal(fo.scope("Pick.Sourced", "other"), "none", "nothing configured applies to another device");
    assert.equal(fo.test("Pick.Sourced", "other"), false, "so it reads the catalog default");
    assert.equal(fo.value("Pick.Sourced", "other"), null, "and no value at all");
  });

  test("a segment on an option declaring no domain is the global value alone, and a save rewrites it", () => {

    assertGlobalValue("Enable.Pick.Free.dev1", "Pick.Free", "dev1");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.Free.dev1"]), ["Enable.Pick.Free=dev1"], "the rewrite states the value outright");
  });

  test("a scopes list carrying the global level reads the same way as no list at all", () => {

    assertGlobalValue("Enable.Pick.FreeGlobal.dev1", "Pick.FreeGlobal", "dev1");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.FreeGlobal.dev1"]), ["Enable.Pick.FreeGlobal=dev1"], "and a save rewrites it the same way");
  });

  test("the rewrite re-reads as the entry it rewrites", () => {

    const entry = ["Enable.Pick.Free.dev1"];
    const rewritten = normalizeConfiguredOptions(catalog, entry);
    const before = featureOptionsWith(entry);
    const after = featureOptionsWith(rewritten);

    assert.deepEqual(rewritten, ["Enable.Pick.Free=dev1"], "the canonical spelling");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: rewritten, option: "Pick.Free" })],
      [...enumerateConfiguredEntries({ catalog, configuredOptions: entry, option: "Pick.Free" })], "the spellings enumerate alike");
    assert.equal(after.value("Pick.Free"), before.value("Pick.Free"), "the global value is the same");
    assert.equal(after.value("Pick.Free", "dev1"), before.value("Pick.Free", "dev1"), "a device spelling it reads the same");
    assert.equal(after.scope("Pick.Free", "dev1"), before.scope("Pick.Free", "dev1"), "and resolves at the same level");
  });

  test("an undeclared name spelling the raw tail of a global value enumerates nothing", () => {

    assert.deepEqual(recordsOf("Enable.Pick.Free.dev1", "Pick.Free.dev1"), [], "the entry has no scope reading to yield against a name it merely spells");
  });

  test("the feature's line goes to the global logger when the segment is the global value", () => {

    const deviceLog = capturingLog();
    const pluginLog = capturingLog();

    featureOptionsWith(["Enable.Pick.Free.dev1"]).logFeature({ device: { id: "dev1", log: deviceLog }, label: "Free", log: pluginLog, option: "Pick.Free" });

    assert.deepEqual(pluginLog.entries, [{ level: "info", message: "%s enabled at %s.", params: [ "Free", "dev1" ] }], "the global level is what made the setting");
    assert.deepEqual(deviceLog.entries, [], "and the device restates it");
  });

  test("an empty segment stands outside the order, under every declaration", () => {

    for(const { key, option } of DECLARATIONS) {

      const entry = "Enable." + option + ".";
      const configuredOptions = [entry];

      assert.deepEqual(indexOf(entry), [ [ key + ".", { enabled: true } ], [ key, { enabled: true, value: "" } ] ], "the raw tail and the empty value each register");
      assert.equal(normalizeConfiguredOptions(catalog, configuredOptions), configuredOptions, "and a save leaves it as written");
    }
  });

  test("a segment of whitespace alone stands outside the order, under every declaration", () => {

    for(const { key, option } of DECLARATIONS.filter((declaration) => declaration.option !== "Pick.Inline")) {

      const entry = "Enable." + option + ". ";
      const configuredOptions = [entry];

      assert.deepEqual(indexOf(entry), [ [ key + ". ", { enabled: true } ], [ key, { enabled: true, value: " " } ] ], "the raw tail and the value each register");
      assert.equal(normalizeConfiguredOptions(catalog, configuredOptions), configuredOptions, "and a save leaves it as written");
    }

    const inline = "Enable.Pick.Inline. ";
    const configuredInline = [inline];

    assert.deepEqual(indexOf(inline), [[ "pick.inline. ", { enabled: true } ]], "an inline list reads it as the non-member it is");
    assert.equal(normalizeConfiguredOptions(catalog, configuredInline), configuredInline, "and a save leaves that as written too");
  });

  test("a walk at the id a whitespace segment spells reports nothing, where the per-option clear at that id drops the entry", () => {

    const entry = "Enable.Pick.Free. ";
    const configuredOptions = [entry];

    assert.deepEqual(walkOf(entry, " "), [], "the value key claims the option the raw tail decodes under, so the walk reads the global value");
    assert.equal(applyClearScope({ args: { id: " " }, catalog, configuredOptions }), configuredOptions, "forgetting the identity keeps the entry");
    assert.deepEqual(applyClearOption({ args: { id: " ", option: "Pick.Free" }, catalog, configuredOptions }), [],
      "while the per-option clear removes what the index holds there");
  });

  test("the trailing dot, the multi-segment tail, a disable and the global delimiter form stay outside the order", () => {

    assert.deepEqual(indexOf("Enable.Pick.Free.dev1."), [ [ "pick.free.dev1.", { enabled: true } ], [ "pick.free.dev1", { enabled: true, value: "" } ] ],
      "an id and an empty value");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.Free.dev1."]), ["Enable.Pick.Free.dev1."], "which a save leaves as written");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.Free.dev1.V"]), ["Enable.Pick.Free.dev1=V"], "an id and a value rewrites to the scoped form");
    assert.deepEqual(indexOf("Disable.Pick.Free.dev1"), [[ "pick.free.dev1", { enabled: false } ]], "a disable carries no value");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Disable.Pick.Free.dev1"]), ["Disable.Pick.Free.dev1"], "and stays as written");
    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Pick.Free="]), ["Enable.Pick.Free="], "the empty global payload stays as written");
  });

  test("the first entry wins between a rewritten and a canonical entry, whichever leads, before and after a save", () => {

    const legacyFirst = [ "Enable.Pick.Free.X", "Enable.Pick.Free=Y" ];
    const canonicalFirst = [ "Enable.Pick.Free=Y", "Enable.Pick.Free.X" ];
    const savedLegacyFirst = normalizeConfiguredOptions(catalog, legacyFirst);
    const savedCanonicalFirst = normalizeConfiguredOptions(catalog, canonicalFirst);

    assert.equal(featureOptionsWith(legacyFirst).value("Pick.Free"), "X", "the legacy entry ahead of a canonical one answers");
    assert.deepEqual(savedLegacyFirst, [ "Enable.Pick.Free=X", "Enable.Pick.Free=Y" ], "a save keeps the array's order");
    assert.equal(featureOptionsWith(savedLegacyFirst).value("Pick.Free"), "X", "and the same entry answers after it");

    assert.equal(featureOptionsWith(canonicalFirst).value("Pick.Free"), "Y", "the canonical entry ahead of a legacy one answers");
    assert.deepEqual(savedCanonicalFirst, [ "Enable.Pick.Free=Y", "Enable.Pick.Free=X" ], "a save keeps the array's order here too");
    assert.equal(featureOptionsWith(savedCanonicalFirst).value("Pick.Free"), "Y", "and the same entry answers after it");
  });
});

// Saving a configuration also modernizes it. The mutation transforms run their results through the normalizer, so entries still in the legacy form are rewritten
// into the canonical one as part of a save the user already asked for - and never merely because something read the configuration.
describe("FeatureOptions - normalization on save", () => {

  test("an edit to one option modernizes a legacy value entry for another", () => {

    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = [ "Enable.Audio.Volume.Kitchen.St. Cecilia's Mix", "Disable.Motion.Detect", "Enable.Network.Mtu = 9000" ];
    const after = applySetOption({ args: { enabled: true, option: "Motion.Sensitivity" }, catalog, configuredOptions: before });

    assert.deepEqual(after, [

      "Enable.Audio.Volume.Kitchen=St. Cecilia's Mix",
      "Disable.Motion.Detect",
      "Enable.Network.Mtu=9000",
      "Enable.Motion.Sensitivity"
    ], "value entries modernize, the boolean entry is untouched, and the caller's own edit lands last");

    assert.deepEqual(before, [ "Enable.Audio.Volume.Kitchen.St. Cecilia's Mix", "Disable.Motion.Detect", "Enable.Network.Mtu = 9000" ],
      "the input array is never mutated");
  });

  test("the legacy single-trailing-segment form modernizes into the global value it reads as", () => {

    // On an option declaring no domain the trailing segment is the option's global value alone, so one canonical entry says exactly what it says and a save
    // rewrites it along with everything around it.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = [ "Enable.Audio.Volume.ABC123", "Enable.Network.Mtu.Attic.1500" ];
    const after = applySetOption({ args: { enabled: true, option: "Motion.Detect" }, catalog, configuredOptions: before });

    assert.deepEqual(after, [ "Enable.Audio.Volume=ABC123", "Enable.Network.Mtu.Attic=1500", "Enable.Motion.Detect" ],
      "the single-segment entry modernizes beside the scoped one");

    // The rewrite re-reads as the entry it rewrites.
    assert.equal(new FeatureOptions(CATEGORIES, OPTIONS, [...after]).value("Audio.Volume"), "ABC123", "the global value survives the save");
    assert.equal(new FeatureOptions(CATEGORIES, OPTIONS, [...after]).scope("Audio.Volume", "ABC123"), "global", "and no scope appears beside it");
  });

  test("entries the parser cannot fully account for pass through byte-verbatim", () => {

    // Boolean options, options absent from the catalog, disabled entries, and outright malformed strings are a user's own text. We only reshape what we can state
    // the meaning of exactly.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = [

      "Enable.Motion.Detect",
      "Disable.Audio.Volume.ABC123",
      "Enable.Unknown.Option.50",
      "Garbage.Motion.Detect",
      "NoDotsAtAll"
    ];

    assert.equal(normalizeConfiguredOptions(catalog, before), before, "nothing needed rewriting, so the input reference comes back unchanged");
  });

  test("normalizing an already-normalized array changes nothing", () => {

    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const once = normalizeConfiguredOptions(catalog, [ "Enable.Audio.Volume.Kitchen.St. Cecilia's Mix", "Enable.Network.Mtu = 9000" ]);

    assert.deepEqual(once, [ "Enable.Audio.Volume.Kitchen=St. Cecilia's Mix", "Enable.Network.Mtu=9000" ]);
    assert.equal(normalizeConfiguredOptions(catalog, once), once, "a second pass finds nothing to change and returns the same reference");
  });

  test("legacy values carrying the delimiter modernize into the canonical form on save", () => {

    // A base64 value's padding rules the scope reading out - the composer cannot address an id containing "=" - so both legacy shapes are unambiguous here and
    // both modernize: the single-segment form to a global value, the dotted form to a scoped one. The rewritten entries re-read to exactly the values the
    // originals carried, padding included.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const before = [ "Enable.Audio.Volume.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "Enable.Network.Mtu.Attic.SGVsbG8=" ];
    const after = normalizeConfiguredOptions(catalog, before);

    assert.deepEqual(after, [ "Enable.Audio.Volume=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "Enable.Network.Mtu.Attic=SGVsbG8=" ]);
    assert.equal(normalizeConfiguredOptions(catalog, after), after, "a second pass finds nothing to change and returns the same reference");

    const reread = new FeatureOptions(CATEGORIES, OPTIONS, [...after]);

    assert.equal(reread.value("Audio.Volume"), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "the modernized global entry re-reads to the same value");
    assert.equal(reread.value("Network.Mtu", "Attic"), "SGVsbG8=", "the modernized scoped entry re-reads to the same value");
  });

  test("a legacy entry read as an id plus a value is rewritten to say so", () => {

    // The disclosure that makes normalization worth doing: `Enable.Audio.Volume.St. Andrews` resolves as the id "St" carrying the value " Andrews", and rewriting
    // it in the canonical form puts that reading in front of the user instead of leaving it latent. The value arrives trimmed, since the canonical value domain
    // has no room for edge whitespace.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

    assert.deepEqual(normalizeConfiguredOptions(catalog, ["Enable.Audio.Volume.St. Andrews"]), ["Enable.Audio.Volume.St=Andrews"]);
  });

  test("a list's stored empty selection is already canonical at either scope and survives a save untouched", () => {

    // Normalization rewrites an entry only into something that re-reads as exactly what it replaced, so the spelling the writer composes for an empty selection
    // has to be the spelling the parser answers - at both scopes. A save moves neither entry, and a second pass finds nothing to do.
    const categories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const options: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: true, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };
    const catalog = buildCatalogIndex(categories, options);
    const stored = [ "Enable.Motion.SmartDetect=", "Enable.Motion.SmartDetect.ABC123=" ];
    const once = normalizeConfiguredOptions(catalog, stored);

    assert.deepEqual(once, [ "Enable.Motion.SmartDetect=", "Enable.Motion.SmartDetect.ABC123=" ], "both empty-selection entries are already canonical");
    assert.equal(normalizeConfiguredOptions(catalog, once), once, "a second pass finds nothing to change and returns the same reference");
  });

  test("a boolean nested under a value option's name keeps its scoped entry across a save", () => {

    /* The round trip a plugin's own writer makes through the storage format, over the catalog it holds while converting boolean toggles into one value option:
     * the composer spells the boolean's scoped entry as the option name plus one identifier, and the parser reads that tail back as the boolean at that
     * identifier. Were the legacy id-and-value reading of the same tail taken instead - Network.Mtu at "Foo" carrying "B" - the save would rewrite what the
     * writer had just composed, the engine contradicting itself about an entry it wrote.
     */
    const mtuCategories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const mtuOptions: Record<string, FeatureOptionEntry[]> = {

      Network: [ { default: false, defaultValue: "1500", description: "Override MTU size.", name: "Mtu" },
        { default: false, description: "A boolean option nested under the value option's name.", name: "Mtu.Foo" } ]
    };
    const catalog = buildCatalogIndex(mtuCategories, mtuOptions);
    const written = applySetOption({ args: { enabled: true, id: "B", option: "Network.Mtu.Foo" }, catalog, configuredOptions: [] });

    assert.deepEqual(written, ["Enable.Network.Mtu.Foo.B"], "the writer composes the boolean's scoped entry as the option name plus the identifier");
    assert.equal(normalizeConfiguredOptions(catalog, written), written, "a save finds nothing to rewrite in it, so the input reference comes back");

    const fo = new FeatureOptions(mtuCategories, structuredClone(mtuOptions), [...written]);

    assert.equal(fo.test("Network.Mtu.Foo", "B"), true, "the boolean resolves at the identity it was written at");
    assert.equal(fo.test("Network.Mtu.Foo"), false, "and nowhere else");
    assert.equal(fo.value("Network.Mtu"), null, "while the value option whose name it extends carries no value at all");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: written, option: "Network.Mtu.Foo" })], [{ enabled: true, id: "B" }],
      "the enumeration reports the one record against the boolean");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: written, option: "Network.Mtu" })], [],
      "and nothing against the value option, which is what agreeing with the index means here");
  });

  test("a dotted tail that is a declared option's own name is that option's global entry", () => {

    // The other address the arbitration assigns: the whole tail is a declared option's name, so the entry is that option enabled globally rather than a shorter
    // value option carrying an id and a value. Two trailing segments make it a shape only the address grammar can settle.
    const mtuCategories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const mtuOptions: Record<string, FeatureOptionEntry[]> = {

      Network: [ { default: false, defaultValue: "1500", description: "Override MTU size.", name: "Mtu" },
        { default: false, description: "A boolean option two segments below the value option's name.", name: "Mtu.Foo.Bar" } ]
    };
    const catalog = buildCatalogIndex(mtuCategories, mtuOptions);
    const configured = ["Enable.Network.Mtu.Foo.Bar"];
    const fo = new FeatureOptions(mtuCategories, structuredClone(mtuOptions), [...configured]);

    assert.equal(normalizeConfiguredOptions(catalog, configured), configured, "a save leaves the entry as written, so the input reference comes back");
    assert.equal(fo.test("Network.Mtu.Foo.Bar"), true, "the boolean the tail names is what the entry enables");
    assert.equal(fo.value("Network.Mtu", "Foo"), null, "so the value option's identity named Foo carries nothing");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: configured, option: "Network.Mtu" })], [],
      "and the value option has nothing configured at all");
  });

  test("a value option whose name extends another value option's reads and saves as an id and a value", () => {

    // The greedy walk matches the longest value-option name first, so a value option nested under a value option reaches the legacy reading under its own name
    // and its dotted tail is an id followed by a value. Each entry modernizes into the canonical spelling exactly as any value option's legacy entry does.
    const occupancyCategories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const occupancyOptions: Record<string, FeatureOptionEntry[]> = {

      Motion: [ { default: false, defaultValue: "1", description: "Occupancy sensor.", name: "Occupancy" },
        { default: false, defaultValue: "300", description: "Occupancy sensor duration.", name: "Occupancy.Duration" } ]
    };
    const catalog = buildCatalogIndex(occupancyCategories, occupancyOptions);
    const configured = [ "Enable.Motion.Occupancy.Duration.devA.600", "Enable.Motion.Occupancy.devB.5" ];
    const fo = new FeatureOptions(occupancyCategories, structuredClone(occupancyOptions), [...configured]);

    assert.equal(fo.value("Motion.Occupancy.Duration", "devA"), "600", "the longer value option reads its own id and value");
    assert.equal(fo.value("Motion.Occupancy", "devB"), "5", "and the shorter one reads its own");
    assert.deepEqual(normalizeConfiguredOptions(catalog, configured), [ "Enable.Motion.Occupancy.Duration.devA=600", "Enable.Motion.Occupancy.devB=5" ],
      "so a save modernizes both into the canonical spelling rather than leaving either to the address grammar");
  });
});

// The pure functional core exposes the same semantics as the class but with an immutable-state contract: inputs are never mutated, fresh allocations are returned
// by transforms, no-op transforms preserve reference identity for change-detection consumers. The class tests above cover the semantics; these tests cover the
// contract that the pure form adds on top - the part reducer-driven consumers (the webUI store) rely on for memoization and structural-sharing correctness.
describe("FeatureOptions - pure functional core", () => {

  describe("buildCatalogIndex", () => {

    test("derives defaults, value-options, groups, group parents, and sorted-value-option-names from raw inputs", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.equal(catalog.defaults["motion.detect"], true, "boolean default from catalog");
      assert.equal(catalog.defaults["audio.volume"], false, "value-centric default from catalog");
      assert.equal(catalog.valueOptions["audio.volume"], 50, "value-centric default value indexed");
      assert.equal(catalog.valueOptions["network.mtu"], "1500", "string-typed default value indexed");
      assert.deepEqual({ ...catalog.groupParents }, { "audio.mute": "Audio", "motion.sensitivity": "Motion.Detect" }, "child-to-parent reverse index");
      assert.deepEqual(catalog.groups["Motion.Detect"], ["Motion.Sensitivity"], "parent-to-children forward index");
      assert.deepEqual(catalog.sortedValueOptionNames, [...catalog.sortedValueOptionNames].sort((a, b) => b.length - a.length), "sorted longest-first");
    });

    test("preserves the input categories and options references on the resulting index", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.equal(catalog.categories, CATEGORIES, "categories reference preserved verbatim");
      assert.equal(catalog.options, OPTIONS, "options reference preserved verbatim");
    });

    test("throws at index-build time when a render declaration names an unknown built-in formatter", () => {

      const bad: Record<string, FeatureOptionEntry[]> = {

        Motion: [{ default: false, defaultValue: 0, description: "Bad formatter.", name: "Detect", render: "bogus" as FeatureOptionFormatter }]
      };

      assert.throws(() => buildCatalogIndex(CATEGORIES, bad), /unknown built-in formatter "bogus"/);
    });

    test("keys the raw-entry lookup by the lowercased expanded name, as every other registry here is keyed", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const volume = (OPTIONS["Audio"] ?? []).find((option) => option.name === "Volume");

      assert.ok(volume, "fixture sanity check");
      assert.equal(catalog.optionsByName["audio.volume"], volume, "the raw entry, by identity, under the lowercased name");
      assert.equal(catalog.optionsByName["motion.detect"]?.name, "Detect", "a boolean option is registered exactly as a value option is");
      assert.equal(Object.keys(catalog.optionsByName).length, Object.keys(catalog.defaults).length, "every option the defaults map carries has an entry here");
      assert.equal(catalog.optionsByName["unknown.option"], undefined, "an option the catalog does not declare has no entry");
    });

    test("every registry the index carries starts from no prototype, so a membership test answers only for what the catalog registered", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const registries = [ catalog.defaults, catalog.groupParents, catalog.groups, catalog.optionsByName, catalog.renderers, catalog.scopes,
        catalog.valueOptions ];

      // The scope-address arbitration and the value-option probe both ask a registry for membership directly, so a registry built as a plain literal would answer
      // yes for every name Object.prototype carries and read those as options the catalog had declared.
      for(const registry of registries) {

        assert.equal(Object.getPrototypeOf(registry), null, "the registry carries no prototype");
        assert.equal("constructor" in registry, false, "so a name every plain object inherits is not a member of it");
        assert.equal("toString" in registry, false, "nor is any other inherited name");
      }

      assert.equal("motion.detect" in catalog.defaults, true, "and a name the catalog registered is a member");
      assert.equal("motion.sensitivity" in catalog.groupParents, true, "including in the reverse index, keyed on the lowercased name every registry here shares");
    });

    test("refuses a second entry that expands onto a name an earlier entry already registered, whatever category or casing it arrives from", () => {

      /* The collision arrives from inside a category, where the duplicate differs only in case, and from across categories, where the expansions meet in the
       * middle - `A` + `B.C` and `A.B` + `C` both spell `A.B.C`. Either way the registries are keyed on the lowercased name, so the second entry would take the
       * first one's place in every derived view. The message names that lowercased name rather than either spelling, since the name is what the entries collide on.
       */
      const caseVariant: Record<string, FeatureOptionEntry[]> = {

        Motion: [

          { default: true, description: "Enable motion detection.", name: "Detect" },
          { default: false, description: "The same option in another casing.", name: "detect" }
        ]
      };

      const nestedCategories: FeatureCategoryEntry[] = [ { description: "A Options", name: "A" }, { description: "A.B Options", name: "A.B" } ];
      const nestedOptions: Record<string, FeatureOptionEntry[]> = {

        "A": [{ default: false, description: "An option whose name carries the dot.", name: "B.C" }],
        "A.B": [{ default: false, description: "The same expansion, reached from the other side.", name: "C" }]
      };

      assert.throws(() => buildCatalogIndex(CATEGORIES, caseVariant),
        /the name "motion\.detect", which an earlier entry already registered, declared on option "Motion\.detect"/);
      assert.throws(() => buildCatalogIndex(nestedCategories, nestedOptions),
        /the name "a\.b\.c", which an earlier entry already registered, declared on option "A\.B\.C"/);
    });

    test("the duplicate-name refusal reaches a plugin through the constructor exactly as it does through the builder", () => {

      // The class builds its catalog index while constructing, so a catalog carrying a collision fails to construct rather than yielding an instance whose derived
      // views quietly lost an option. A plugin sees the same sentence either way.
      const categories: FeatureCategoryEntry[] = [{ description: "Stream Options", name: "Stream" }];
      const options: Record<string, FeatureOptionEntry[]> = {

        Stream: [

          { default: false, description: "Bandwidth budget.", name: "Bandwidth" },
          { default: true, description: "The same name in another casing.", name: "BANDWIDTH" }
        ]
      };

      assert.throws(() => new FeatureOptions(categories, options),
        /FeatureOptions: the name "stream\.bandwidth", which an earlier entry already registered, declared on option "Stream\.BANDWIDTH"\./);
    });

    // The picker declarations are catalog data the engine itself never reads, so the one thing that can go wrong with them is a plugin declaring a combination
    // nothing downstream can honor. Each case gets its own single-fault fixture, and each assertion matches the case's own detail phrase plus the entry name, so a
    // check that starts firing for the wrong reason fails here rather than in whatever consumer the wrong entry reached.
    describe("picker declaration validation", () => {

      const withOption = (option: FeatureOptionEntry): Record<string, FeatureOptionEntry[]> => ({ Motion: [option] });

      const CHOICE_LIST = [ { label: "High", value: "high" }, { label: "Low", value: "low" } ];

      test("rejects a choice or list declared without a default value", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption({ choices: CHOICE_LIST, default: false, description: "No default.", name: "Tier" })),
          /a choice or list without a default value declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption({ default: false, description: "No default.", multiple: true, name: "Plates" })),
          /a choice or list without a default value declared on option "Motion\.Plates"/);
      });

      test("rejects a secret choice or list", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: "high", description: "Masked picker.", name: "Tier", secret: true })),
        /a secret choice or list declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { default: false, defaultValue: "a,b", description: "Masked list.", multiple: true, name: "Plates", secret: true })),
        /a secret choice or list declared on option "Motion\.Plates"/);
      });

      test("rejects an empty choices declaration in either spelling", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption({ choices: [], default: false, defaultValue: "", description: "Empty list.", name: "Tier" })),
          /an empty choices declaration declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption({ choices: "", default: false, defaultValue: "", description: "Empty source.", name: "Tier" })),
          /an empty choices declaration declared on option "Motion\.Tier"/);
      });

      test("rejects an inline choice that fails the shared validity rule", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: [{ label: "", value: "high" }], default: false, defaultValue: "high", description: "Unlabelled.", name: "Tier" })),
        /an invalid choice declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: [{ label: "Both", value: "a,b" }], default: false, defaultValue: "a,b", description: "Delimited value.", name: "Tier" })),
        /an invalid choice declared on option "Motion\.Tier"/);
      });

      test("rejects a non-string default on a choice or list", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: 5, description: "Numeric default.", name: "Tier" })),
        /a non-string default on a choice or list declared on option "Motion\.Tier"/);
      });

      test("rejects an all-choices default outside a multiple choice", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: ALL_CHOICES, description: "Single picker.", name: "Tier" })),
        /an all-choices default outside a multiple choice declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { default: false, defaultValue: ALL_CHOICES, description: "No list to expand.", multiple: true, name: "Plates" })),
        /an all-choices default outside a multiple choice declared on option "Motion\.Plates"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { default: false, defaultValue: ALL_CHOICES, description: "An ordinary value option.", name: "Mtu" })),
        /an all-choices default outside a multiple choice declared on option "Motion\.Mtu"/);
      });

      test("rejects a default naming a value the inline list does not offer", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: "medium", description: "Absent default.", name: "Tier" })),
        /a default outside the declared choices declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: "high,medium", description: "One absent entry.", multiple: true, name: "Tier" })),
        /a default outside the declared choices declared on option "Motion\.Tier"/);
      });

      /* The declaration check is deliberately exact where value matching folds case, and this row is what asserts that. A case-variant default admitted here would
       * answer two different strings for the life of a defaults-only install: value() and every reader built on it are handed no domain and answer the declared
       * casing verbatim, while valueList and the picker read through selectValues and answer the list's spelling. The declaration is the one spelling the engine
       * can check when the catalog is built, and holding it exact is what keeps every accessor answering one string for a validated catalog.
       */
      test("rejects a default the declared choices carry only under another casing", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: "High", description: "A case-variant default.", name: "Tier" })),
        /a default outside the declared choices declared on option "Motion\.Tier"/);
      });

      test("rejects a presentation style with nothing to present", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { default: false, defaultValue: "high", description: "A style with no list behind it.", name: "Tier", style: "radio" })),
        /a presentation style without choices declared on option "Motion\.Tier"/);
        assert.throws(() => buildCatalogIndex(CATEGORIES, withOption(
          { choices: CHOICE_LIST, default: false, defaultValue: "high,low", description: "A styled list.", multiple: true, name: "Tier", style: "radio" })),
        /a presentation style on a multiple choice declared on option "Motion\.Tier"/);
      });

      test("accepts every legal declaration, including the ones the checks above come closest to catching", () => {

        const legal: Record<string, FeatureOptionEntry[]> = {

          Motion: [

            { choices: CHOICE_LIST, default: false, defaultValue: "high", description: "A single picker.", name: "Tier" },
            { choices: CHOICE_LIST, default: false, defaultValue: "", description: "A picker starting with no value.", name: "TierUnset" },
            { choices: CHOICE_LIST, default: false, defaultValue: "high", description: "A picker held to a dropdown.", name: "TierDropdown", style: "dropdown" },
            { choices: CHOICE_LIST, default: false, defaultValue: "high", description: "A picker held to a radio group.", name: "TierRadio", style: "radio" },
            { choices: CHOICE_LIST, default: false, defaultValue: ALL_CHOICES, description: "Everything by default.", multiple: true, name: "Tiers" },
            { choices: CHOICE_LIST, default: false, defaultValue: "high,low", description: "An explicit list default.", multiple: true, name: "TierList" },
            { choices: "smartDetectTypes", default: false, defaultValue: "person", description: "A source-backed picker.", multiple: true, name: "Detected" },
            { default: false, defaultValue: "", description: "A free-form list.", multiple: true, name: "Plates" },
            { default: false, defaultValue: "", description: "A masked value option, which offers nothing on screen to mask.", name: "ApiKey", secret: true },
            { default: false, defaultValue: 50, description: "An ordinary value option, untouched by any of this.", name: "Volume" },
            { default: true, description: "An ordinary boolean, untouched by any of this.", name: "Detect" }
          ]
        };

        const catalog = buildCatalogIndex(CATEGORIES, legal);

        assert.equal(catalog.optionsByName["motion.detected"]?.choices, "smartDetectTypes", "a source name passes through as declared");
        assert.equal(catalog.optionsByName["motion.tierradio"]?.style, "radio", "a declared style passes through as the editor vocabulary it is");
        assert.equal(catalog.valueOptions["motion.tiers"], ALL_CHOICES, "an all-choices default is registered like any other value default");
        assert.equal(catalog.optionsByName["motion.apikey"]?.secret, true, "a secret value option with no editor to spell it out is registered as declared");
      });
    });

    describe("group parent existence validation", () => {

      // A child's `group` names a parent by its own name within the category, so the parent has to be an option the catalog registers. The check runs after the
      // whole catalog has registered, which is what makes declaration order irrelevant, and these rows prove both halves of that: the order-independence and
      // the refusal itself.
      const withOptions = (options: FeatureOptionEntry[]): Record<string, FeatureOptionEntry[]> => ({ Motion: options });

      test("a parent declared earlier in the same category resolves", () => {

        assert.doesNotThrow(() => buildCatalogIndex(CATEGORIES, withOptions([

          { default: true, description: "The parent.", name: "Detect" },
          { default: false, description: "The child.", group: "Detect", name: "Sensitivity" }
        ])), "the ordinary declaration order resolves, as it always has");
      });

      test("a parent declared later in the same category resolves", () => {

        assert.doesNotThrow(() => buildCatalogIndex(CATEGORIES, withOptions([

          { default: false, description: "The child.", group: "Detect", name: "Sensitivity" },
          { default: true, description: "The parent.", name: "Detect" }
        ])), "the check runs once the whole catalog has registered, so a parent the loop had not reached yet is not a missing parent");
      });

      test("an empty-string group resolves against the category-level option and is refused without one", () => {

        assert.doesNotThrow(() => buildCatalogIndex(CATEGORIES, withOptions([

          { default: false, description: "The category-level option.", name: "" },
          { default: true, description: "The child.", group: "", name: "Mute" }
        ])), "group: \"\" names the category's own option, which is a registered option like any other when one is declared");

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOptions([{ default: true, description: "The child.", group: "", name: "Mute" }])),
          /a group naming the parent "Motion", which no option registers, declared on option "Motion\.Mute"/);
      });

      test("a misspelled parent is refused, naming both the child and the parent nothing registers", () => {

        assert.throws(() => buildCatalogIndex(CATEGORIES, withOptions([

          { default: true, description: "The parent.", name: "Detect" },
          { default: false, description: "The child.", group: "Detekt", name: "Sensitivity" }
        ])), /a group naming the parent "Motion\.Detekt", which no option registers, declared on option "Motion\.Sensitivity"/);
      });

      test("a parent whose declared casing differs from the child's spelling of it resolves", () => {

        assert.doesNotThrow(() => buildCatalogIndex(CATEGORIES, withOptions([

          { default: true, description: "The parent, declared lowercase.", name: "detect" },
          { default: false, description: "The child, naming it capitalized.", group: "Detect", name: "Sensitivity" }
        ])), "the parent lookup folds case exactly as every other registry on the index is keyed");
      });
    });
  });

  describe("buildConfigIndex", () => {

    test("constructs an immutable Map of lookup keys to enabled/value records", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const index = buildConfigIndex(catalog, [ "Enable.Motion.Detect.dev1", "Disable.Motion.Sensitivity" ]);

      assert.equal(index.get("motion.detect.dev1")?.enabled, true);
      assert.equal(index.get("motion.sensitivity")?.enabled, false);
    });

    test("returns a fresh Map on each call so memoization consumers see a new reference per config snapshot", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const a = buildConfigIndex(catalog, ["Enable.Motion.Detect"]);
      const b = buildConfigIndex(catalog, ["Enable.Motion.Detect"]);

      assert.notEqual(a, b, "different invocations return different Map references");
    });
  });

  describe("applySetOption", () => {

    test("returns a fresh array - the input is not mutated", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before: readonly string[] = ["Enable.Audio.Mute"];
      const after = applySetOption({ args: { enabled: true, option: "Motion.Detect" }, catalog, configuredOptions: before });

      assert.notEqual(after, before, "fresh array reference");
      assert.deepEqual(before, ["Enable.Audio.Mute"], "input array contents preserved verbatim");
    });

    test("preserves the caller's casing on the appended entry's option and id segments", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const after = applySetOption({ args: { enabled: true, id: "ABC123", option: "Audio.Volume", value: 75 }, catalog, configuredOptions: [] });

      assert.deepEqual(after, ["Enable.Audio.Volume.ABC123=75"]);
    });

    test("drops any prior entry addressing the same option-at-scope before appending the new entry", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Enable.Audio.Volume.ABC123.50", "Enable.Motion.Detect" ];
      const after = applySetOption({ args: { enabled: false, id: "ABC123", option: "Audio.Volume" }, catalog, configuredOptions: before });

      assert.deepEqual(after, [ "Enable.Motion.Detect", "Disable.Audio.Volume.ABC123" ]);
    });

    test("returns the SAME input reference when a scoped enable without value content finds nothing to drop", () => {

      // The scoped-enable-without-content reduction delegates to applyClearOption, so it inherits the reference-stable no-op: change-detection consumers see
      // the mutation wrote nothing without comparing contents.
      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = ["Enable.Motion.Detect"];
      const after = applySetOption({ args: { enabled: true, id: "ABC123", option: "Audio.Volume" }, catalog, configuredOptions: before });

      assert.equal(after, before, "reference-stable on no-op so change-detection consumers can compare by ===");
    });

    test("reduces a scoped enable without value content to clearing the scope", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Enable.Audio.Volume.ABC123=50", "Enable.Motion.Detect" ];
      const after = applySetOption({ args: { enabled: true, id: "ABC123", option: "Audio.Volume", value: "  " }, catalog, configuredOptions: before });

      assert.deepEqual(after, ["Enable.Motion.Detect"], "the scope's entry is dropped and nothing replaces it");
    });
  });

  describe("hasValueContent", () => {

    test("accepts any trimmed text carrying a non-delimiter character and rejects the rest", () => {

      // The shared definition of "carries a value": whitespace-only and all-"=" payloads sit outside the canonical value domain, which is exactly the shape of
      // base64 terminal padding - while padding attached to real content passes through like any other character.
      assert.equal(hasValueContent("50"), true, "ordinary text carries content");
      assert.equal(hasValueContent("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="), true, "a full base64 value carries content, padding included");
      assert.equal(hasValueContent(""), false, "the empty string carries nothing");
      assert.equal(hasValueContent("   "), false, "whitespace alone carries nothing");
      assert.equal(hasValueContent("="), false, "a lone delimiter carries nothing");
      assert.equal(hasValueContent(" == "), false, "delimiters and edge whitespace together still carry nothing");
    });
  });

  // The grammar is a contract two sides read: the browser editor composing a list and a plugin splitting it back apart. Each row is therefore checked in both
  // directions - what the text parses to, and what formatting that parse composes - so the normalization a stored value settles into is asserted, not just the
  // split.
  describe("the greedy-prefix discipline", () => {

    test("an option name that is merely a PREFIX of a longer token does not claim that token's value", () => {

      // "Audio.Volume" is a prefix of "Audio.Volumes", which no option declares. The parser has to recognize that the candidate ran out mid-token and keep trying
      // shorter names rather than reading the tail as this option carrying a value - a leak that would have an entry for one option silently configure another.
      // The rule is documented as the greedy-prefix discipline and is asserted here rather than left to whichever fixture happens to exercise it.
      const options = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), ["Enable.Audio.Volumes=5"]);

      assert.equal(options.scope("Audio.Volume"), "none", "nothing was configured for this option at any scope");
      assert.equal(options.test("Audio.Volume"), false, "so it keeps its default-off state rather than being enabled by the entry beside it");
      assert.equal(options.value("Audio.Volume"), null, "and carries no value - reading 5 here would be the longer token's value leaking into it");
    });
  });

  describe("the list grammar", () => {

    const LIST_ROWS: readonly { input: string; parsed: readonly string[]; formatted: string }[] = [

      { formatted: "", input: "", parsed: [] },
      { formatted: "", input: "   ", parsed: [] },
      { formatted: "a", input: "a", parsed: ["a"] },
      { formatted: "a,b", input: "a,b", parsed: [ "a", "b" ] },
      { formatted: "a,b", input: " a , b ", parsed: [ "a", "b" ] },
      { formatted: "a,b", input: "a,,b", parsed: [ "a", "b" ] },
      { formatted: "a", input: ",a,", parsed: ["a"] },
      { formatted: "a,b,c", input: "a, b,,c ", parsed: [ "a", "b", "c" ] },
      { formatted: "ABC123,XYZ789", input: "ABC123,XYZ789", parsed: [ "ABC123", "XYZ789" ] },
      { formatted: "a,a", input: "a,a", parsed: [ "a", "a" ] },
      { formatted: "*", input: "*", parsed: ["*"] }
    ];

    test("parses every row to its entries and formats that parse back to the canonical text", () => {

      for(const { formatted, input, parsed } of LIST_ROWS) {

        assert.deepEqual(parseValueList(input), parsed, "parse of " + JSON.stringify(input));
        assert.equal(formatValueList(parseValueList(input)), formatted, "format of the parse of " + JSON.stringify(input));
      }
    });

    test("a parse followed by a format is stable under a second pass", () => {

      // Stability is what lets a value be re-written on every save without drifting: the canonical text has to parse to the same entries the raw text did.
      for(const { input } of LIST_ROWS) {

        const canonical = formatValueList(parseValueList(input));

        assert.equal(formatValueList(parseValueList(canonical)), canonical, "second pass over " + JSON.stringify(input));
      }
    });

    test("the grammar preserves duplicates, leaving de-duplication to the selection derivation", () => {

      assert.deepEqual(parseValueList("a,a"), [ "a", "a" ], "the grammar reports what the text says");
      assert.deepEqual(selectValues({ domain: [ "a", "b" ], multiple: true, value: "a,a" }).selected, ["a"], "the selection is where a repeat collapses");
    });
  });

  describe("isValidChoice", () => {

    test("accepts a labelled, addressable value and rejects every shape that is not one", () => {

      assert.equal(isValidChoice({ label: "High", value: "high" }), true, "a label and an addressable value");
      assert.equal(isValidChoice({ label: "", value: "high" }), false, "an empty label shows the user nothing");
      assert.equal(isValidChoice({ label: "High", value: "" }), false, "an empty value stores nothing");
      assert.equal(isValidChoice({ label: "High", value: "a,b" }), false, "a value carrying the delimiter would come back as two entries");
      assert.equal(isValidChoice({ label: "Everything", value: "*" }), false, "a value spelling the all-choices default would be read as the wildcard");
      assert.equal(isValidChoice({ value: "high" }), false, "no label at all");
      assert.equal(isValidChoice({ label: "High" }), false, "no value at all");
      assert.equal(isValidChoice({ label: "High", value: 5 }), false, "a value that is not text cannot be stored");
      assert.equal(isValidChoice("high"), false, "a bare string is not a choice");
      assert.equal(isValidChoice(null), false, "null is an object by typeof and is excluded explicitly");
    });
  });

  describe("selectValues", () => {

    const DOMAIN = [ "a", "b", "c" ];

    test("reads a list value against the domain, expanding the wildcard and preserving what the domain lacks", () => {

      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: undefined }), { selected: [], unknown: [] }, "nothing stored");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: "" }), { selected: [], unknown: [] }, "an empty value names no entries");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: "b,a" }), { selected: [ "a", "b" ], unknown: [] }, "selected read in domain order");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: "b,zzz" }), { selected: ["b"], unknown: ["zzz"] }, "an absent entry is reported");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: ALL_CHOICES }), { selected: DOMAIN, unknown: [] }, "the wildcard is the whole domain");
      assert.deepEqual(selectValues({ domain: [ "a", "a", "b" ], multiple: true, value: ALL_CHOICES }), { selected: [ "a", "b" ], unknown: [] },
        "a repeated domain member is selected once");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: true, value: "a,a,zzz,zzz" }), { selected: ["a"], unknown: ["zzz"] }, "both sides de-duplicate");
    });

    test("reads a single-valued option as one candidate, with no wildcard reading", () => {

      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: false, value: "b" }), { selected: ["b"], unknown: [] }, "a member of the domain");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: false, value: "zzz" }), { selected: [], unknown: ["zzz"] }, "a value the domain lacks");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: false, value: "" }), { selected: [], unknown: [] }, "an empty value is not an unknown one");
      assert.deepEqual(selectValues({ domain: DOMAIN, multiple: false, value: ALL_CHOICES }), { selected: [], unknown: [ALL_CHOICES] },
        "the wildcard has no meaning off a multiple option and reads as an ordinary unknown value");
    });

    // The casing rows use a domain that spells its members with capitals, because that is the shape the question actually arises in: a device reports "Medium"
    // and a configuration written by hand, by an earlier release, or by a user says "medium". Both arms match the same way, and what comes back is the domain's
    // spelling on the selected side and the stored spelling on the unknown side.
    const CASED = [ "Medium", "Large" ];

    test("matches a stored value against the domain case-insensitively and answers in the domain's spelling", () => {

      assert.deepEqual(selectValues({ domain: CASED, multiple: false, value: "medium" }), { selected: ["Medium"], unknown: [] },
        "a single value stored in another casing selects, and reads back as the domain spells it");
      assert.deepEqual(selectValues({ domain: CASED, multiple: false, value: "LARGE" }), { selected: ["Large"], unknown: [] },
        "the fold runs on both sides, so a stored value shouted in capitals matches a domain that is not");
      assert.deepEqual(selectValues({ domain: CASED, multiple: true, value: "LARGE,medium" }), { selected: [ "Medium", "Large" ], unknown: [] },
        "list entries fold the same way and still read in domain order");
      assert.deepEqual(selectValues({ domain: CASED, multiple: false, value: "Small" }), { selected: [], unknown: ["Small"] },
        "a value no member folds to is unknown in the text it was stored as");
      assert.deepEqual(selectValues({ domain: CASED, multiple: true, value: "zzz,ZZZ" }), { selected: [], unknown: ["zzz"] },
        "stored casings of one unknown are one unknown, in the first spelling stored");
    });

    test("keeps the domain's first spelling when a member is declared twice, and leaves the wildcard an exact spelling", () => {

      const DUPLICATED = [ "Medium", "medium", "Large" ];

      assert.deepEqual(selectValues({ domain: DUPLICATED, multiple: true, value: "MEDIUM" }), { selected: ["Medium"], unknown: [] },
        "a domain declaring one member under two casings answers the first spelling, once");
      assert.deepEqual(selectValues({ domain: DUPLICATED, multiple: true, value: ALL_CHOICES }), { selected: [ "Medium", "Large" ], unknown: [] },
        "the wildcard expands through the same folded de-duplication");
      assert.deepEqual(selectValues({ domain: CASED, multiple: true, value: ALL_CHOICES }), { selected: CASED, unknown: [] },
        "and expands a cased domain to every member as the domain spells it");
    });
  });

  describe("applyClearOption", () => {

    test("returns the SAME input reference as a no-op when nothing addresses the target", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = ["Enable.Motion.Detect"];
      const after = applyClearOption({ args: { option: "Audio.Volume" }, catalog, configuredOptions: before });

      assert.equal(after, before, "reference-stable on no-op so change-detection consumers can compare by ===");
    });

    test("returns a fresh array when entries match, leaving the input untouched", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before: readonly string[] = [ "Enable.Motion.Detect", "Enable.Audio.Volume.50" ];
      const after = applyClearOption({ args: { option: "Audio.Volume" }, catalog, configuredOptions: before });

      assert.notEqual(after, before, "fresh array reference");
      assert.deepEqual(before, [ "Enable.Motion.Detect", "Enable.Audio.Volume.50" ], "input array contents preserved verbatim");
      assert.deepEqual(after, ["Enable.Motion.Detect"]);
    });
  });

  describe("applyClearScope", () => {

    test("forgets every entry reading at the identity, across options and forms, and leaves the rest verbatim", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before: readonly string[] = [ "Enable.Motion.Detect", "Disable.Motion.Detect.ABC123", "Enable.Audio.Volume.abc123=75", "Enable.Audio.Mute.Other",
        "Enable.Network.Mtu.ABC123.9000", "ABC123 is not an entry" ];
      const after = applyClearScope({ args: { id: "abc123" }, catalog, configuredOptions: before });

      assert.notEqual(after, before, "fresh array reference");
      assert.deepEqual(after, [ "Enable.Motion.Detect", "Enable.Audio.Mute.Other", "ABC123 is not an entry" ],
        "the global entry and the other identity's entry survive, every form at the identity is gone, and text the parser cannot account for is left alone");
      assert.deepEqual(before, [ "Enable.Motion.Detect", "Disable.Motion.Detect.ABC123", "Enable.Audio.Volume.abc123=75", "Enable.Audio.Mute.Other",
        "Enable.Network.Mtu.ABC123.9000", "ABC123 is not an entry" ], "input array contents preserved verbatim");
    });

    test("returns the SAME input reference when nothing is at the identity and no survivor needs rewriting", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Enable.Motion.Detect", "Enable.Audio.Volume.Kitchen=50" ];

      assert.equal(applyClearScope({ args: { id: "Nobody" }, catalog, configuredOptions: before }), before,
        "reference-stable on no-op so change-detection consumers can compare by ===");
      assert.equal(applyClearScope({ args: { id: "" }, catalog, configuredOptions: before }), before, "and an empty identifier addresses nothing at all");
    });

    test("a survivor still in the legacy form modernizes even when nothing was at the identity", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.deepEqual(applyClearScope({ args: { id: "Nobody" }, catalog, configuredOptions: [ "Enable.Motion.Detect", "Enable.Audio.Volume.Kitchen.50" ] }),
        [ "Enable.Motion.Detect", "Enable.Audio.Volume.Kitchen=50" ], "the same upgrade-on-save a per-option clear performs");
    });

    test("a bare segment read as a global value survives this clear and the per-option clear at that identity alike", () => {

      // `Enable.Audio.Volume.ABC` is that option's global value rather than anything at ABC, so neither verb has an entry to forget there, and each modernizes it as
      // the survivor it is.
      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = ["Enable.Audio.Volume.ABC"];

      assert.deepEqual(applyClearScope({ args: { id: "ABC" }, catalog, configuredOptions: before }), ["Enable.Audio.Volume=ABC"],
        "the scope clear leaves a global value in place");
      assert.deepEqual(applyClearOption({ args: { id: "ABC", option: "Audio.Volume" }, catalog, configuredOptions: before }), ["Enable.Audio.Volume=ABC"],
        "and so does the per-option clear, faithful to the index it writes");
    });

    test("an entry the arbitration assigns to a longer declared option is forgotten at the identity that option's entry names", () => {

      // The raw entry is the unit here exactly as it is for the per-option clear. The tail spells the boolean's scoped address, so the entry is that boolean at
      // Def whatever shorter value option's name prefixes it, and forgetting Def forgets the entry whole.
      const mtuCategories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
      const mtuOptions: Record<string, FeatureOptionEntry[]> = {

        Network: [ { default: false, defaultValue: "1500", description: "Override MTU size.", name: "Mtu" },
          { default: false, description: "A boolean option whose name extends the value option's.", name: "Mtu.Override.Abc" } ]
      };

      assert.deepEqual(applyClearScope({ args: { id: "Def" }, catalog: buildCatalogIndex(mtuCategories, mtuOptions),
        configuredOptions: ["Enable.Network.Mtu.Override.Abc.Def"] }), [],
      "the entry reads at Def as the boolean its tail names, so forgetting Def forgets the entry");
    });
  });

  describe("applyMoveScope", () => {

    test("the destination outranks the source: an option it already carries keeps the entry it has", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before: readonly string[] = [ "Disable.Motion.Detect.A", "Enable.Motion.Detect.B", "Enable.Audio.Volume.A=75" ];

      assert.deepEqual(applyMoveScope({ args: { from: "A", to: "B" }, catalog, configuredOptions: before }),
        [ "Enable.Motion.Detect.B", "Enable.Audio.Volume.B=75" ],
        "the settings built against the identity in use win, and the source's entry for that option is forgotten rather than moved");
      assert.deepEqual(before, [ "Disable.Motion.Detect.A", "Enable.Motion.Detect.B", "Enable.Audio.Volume.A=75" ], "input array contents preserved verbatim");
    });

    test("every form moves in the destination's canonical spelling, and everything else is left where it is", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Disable.Motion.Detect.A", "Enable.Motion.Sensitivity.A", "Enable.Audio.Volume.A.75", "Enable.Network.Mtu.A=9000", "Enable.Motion.Detect",
        "Enable.Motion.Detect.C" ];

      assert.deepEqual(applyMoveScope({ args: { from: "A", to: "B" }, catalog, configuredOptions: before }), [ "Enable.Motion.Detect", "Enable.Motion.Detect.C",
        "Disable.Motion.Detect.B", "Enable.Motion.Sensitivity.B", "Enable.Audio.Volume.B=75", "Enable.Network.Mtu.B=9000" ],
      "a disable moves as a disable and a value with its value, the legacy spelling arriving canonical, while the global entry and the third identity stay put");
    });

    test("a list's empty selection moves as the empty selection", () => {

      const listCategories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
      const listOptions: Record<string, FeatureOptionEntry[]> = {

        Motion: [{ default: false, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
      };

      assert.deepEqual(applyMoveScope({ args: { from: "ABC", to: "B" }, catalog: buildCatalogIndex(listCategories, listOptions),
        configuredOptions: ["Enable.Motion.SmartDetect.ABC="] }), ["Enable.Motion.SmartDetect.B="],
      "\"on, with nothing selected\" survives the move as the state it is, rather than collapsing to the bare enable");
    });

    test("a move onto the same identity, in any casing, is a no-op rather than a deletion", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Enable.Motion.Detect.abc", "Enable.Audio.Volume.abc=75" ];

      assert.equal(applyMoveScope({ args: { from: "abc", to: "ABC" }, catalog, configuredOptions: before }), before,
        "the case a save whose identity did not change hits every time - reading it as a sweep would delete the user's settings");
    });

    test("a source carrying nothing answers the input reference, with no normalization pass", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = [ "Enable.Motion.Detect", "Enable.Audio.Volume.Kitchen.50" ];

      assert.equal(applyMoveScope({ args: { from: "Nobody", to: "B" }, catalog, configuredOptions: before }), before,
        "\"nothing moved\" is exactly \"the array is the same reference\", so a legacy survivor is not rewritten either");
    });

    test("where the source carries two entries for one option, the one the lookup index resolves is the one that moves", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.deepEqual(applyMoveScope({ args: { from: "A", to: "B" }, catalog, configuredOptions: [ "Enable.Audio.Volume.A=1", "Enable.Audio.Volume.A=2" ] }),
        ["Enable.Audio.Volume.B=1"], "the array's own first-write-wins rule carries over, and the later duplicate is forgotten with the source");
    });

    test("a bare segment read as a global value stays where it is, because the source carries nothing to move", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = ["Enable.Audio.Volume.ABC"];

      assert.equal(applyMoveScope({ args: { from: "ABC", to: "B" }, catalog, configuredOptions: before }), before,
        "a global value is not an identity's configuration, so moving that identity moves nothing at all");
    });

    test("a destination that cannot address a scope is refused before anything is read", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const before = ["Enable.Motion.Detect.A"];

      assert.throws(() => applyMoveScope({ args: { from: "A", to: "" }, catalog, configuredOptions: before }), /cannot address a scope/);
      assert.throws(() => applyMoveScope({ args: { from: "A", to: "10.0.0.1" }, catalog, configuredOptions: before }), /cannot address a scope/);
      assert.throws(() => applyMoveScope({ args: { from: "Nobody", to: "10.0.0.1" }, catalog, configuredOptions: before }), /cannot address a scope/);
    });

    test("a destination the catalog claims as an option in its own right is refused by the write the move composes", () => {

      /* The refusal applySetOption already raises, propagating unchanged: writing Video.Stream at an identity named High composes the Video.Stream.High option's
       * own global address. The inline choices matter to the fixture - without them the segment A reads as a global value, the source carries nothing, and no
       * write is ever composed to refuse.
       */
      const collideCategories: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];
      const collideOptions: Record<string, FeatureOptionEntry[]> = {

        Video: [ { choices: [ { label: "High", value: "High" }, { label: "Low", value: "Low" } ], default: false, defaultValue: "Low",
          description: "Stream quality selection.", name: "Stream" },
        { default: false, description: "The boolean option whose name a declared member also spells.", name: "Stream.High" } ]
      };
      const collideCatalog = buildCatalogIndex(collideCategories, collideOptions);
      const before = ["Enable.Video.Stream.A"];

      assert.throws(() => applyMoveScope({ args: { from: "A", to: "High" }, catalog: collideCatalog, configuredOptions: before }),
        /"Video.Stream.High" is a feature option in its own right/);
      assert.deepEqual(before, ["Enable.Video.Stream.A"], "and the transform is pure, so a refusal leaves nothing half-applied");
    });
  });

  describe("resolveScope", () => {

    test("walks the device -> controller -> global precedence and reports the resolved scope", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const configIndex = buildConfigIndex(catalog, [ "Enable.Motion.Detect.dev1", "Disable.Motion.Detect.ctrl1" ]);

      assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", device: "dev1", option: "Motion.Detect" }).scope, "device");
      assert.equal(resolveScope({ catalog, configIndex, controller: "ctrl1", option: "Motion.Detect" }).scope, "controller");
      assert.equal(resolveScope({ catalog, configIndex, option: "Motion.Detect" }).scope, "none", "falls back to catalog default when no explicit entry matches");
    });

    test("returns enabled + optionValue together for value-centric options resolved at any scope", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const configIndex = buildConfigIndex(catalog, ["Enable.Audio.Volume.dev1.75"]);
      const resolved = resolveScope({ catalog, configIndex, device: "dev1", option: "Audio.Volume" });

      assert.equal(resolved.scope, "device");
      assert.equal(resolved.enabled, true);
      assert.equal(resolved.optionValue, "75");
    });

    test("honors defaultReturnValue for options not in the catalog's defaults map", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const configIndex = buildConfigIndex(catalog, []);

      assert.equal(resolveScope({ catalog, configIndex, defaultReturnValue: true, option: "Unknown.Option" }).enabled, true);
      assert.equal(resolveScope({ catalog, configIndex, defaultReturnValue: false, option: "Unknown.Option" }).enabled, false);
    });
  });

  describe("pure query helpers", () => {

    test("expandOption composes category.option, with edge cases for empty inputs", () => {

      const [motionCategory] = CATEGORIES;
      const [motionDetect] = OPTIONS["Motion"] ?? [];

      assert.ok(motionCategory && motionDetect, "fixture sanity check");
      assert.equal(expandOption("Motion", "Detect"), "Motion.Detect");
      assert.equal(expandOption(motionCategory, motionDetect), "Motion.Detect", "accepts entry objects as well as raw strings");
      assert.equal(expandOption("", "Detect"), "", "empty category collapses to empty string");
      assert.equal(expandOption("Motion", ""), "Motion", "empty option returns category alone");
    });

    test("getDefaultValue reads the catalog index and falls back to the supplied default", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.equal(getDefaultValue({ catalog, option: "Motion.Detect" }), true);
      assert.equal(getDefaultValue({ catalog, defaultReturnValue: true, option: "Unknown.Option" }), true);
      assert.equal(getDefaultValue({ catalog, option: "Unknown.Option" }), false, "fallback defaults to false when not supplied");
    });

    test("isValueOption recognizes value-centric options regardless of casing", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

      assert.equal(isValueOption(catalog, "Audio.Volume"), true);
      assert.equal(isValueOption(catalog, "audio.volume"), true);
      assert.equal(isValueOption(catalog, "Motion.Detect"), false, "boolean option");
      assert.equal(isValueOption(catalog, ""), false, "empty string");
    });

    test("optionExists answers explicit-presence questions over the config index", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const configIndex = buildConfigIndex(catalog, ["Enable.Motion.Detect.dev1"]);

      assert.equal(optionExists({ catalog, configIndex, id: "dev1", option: "Motion.Detect" }), true);
      assert.equal(optionExists({ catalog, configIndex, option: "Motion.Detect" }), false, "device-scoped entry does not satisfy global-scope existence");
      assert.equal(optionExists({ catalog, configIndex, id: "dev2", option: "Motion.Detect" }), false);
    });

    test("isDependencyMet returns true for ungrouped options and resolves the parent's state for grouped options", () => {

      const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
      const enabledParent = buildConfigIndex(catalog, ["Enable.Motion.Detect"]);
      const disabledParent = buildConfigIndex(catalog, ["Disable.Motion.Detect"]);

      assert.equal(isDependencyMet({ catalog, configIndex: enabledParent, option: "Motion.Detect" }), true, "ungrouped option has no dependency");
      assert.equal(isDependencyMet({ catalog, configIndex: enabledParent, option: "Motion.Sensitivity" }), true, "grouped option with enabled parent");
      assert.equal(isDependencyMet({ catalog, configIndex: disabledParent, option: "Motion.Sensitivity" }), false, "grouped option with disabled parent");
    });
  });
});

/* A picker's `choices` and `style` declarations are editor data, with the one exception stated below. Storage, scope resolution, and value() read neither, which
 * is the property that lets a plugin attach a picker to an existing option, or restyle one it already has, while every configuration already written goes on
 * resolving to what it always did. The `multiple` declaration beside them is the one that does reach the engine, at the empty selection alone: "on, with nothing
 * selected" is a state a list can be in, so the grammar gives it the bare-delimiter spelling a scoped entry stores and a read answers as the empty list. Away
 * from that one point a list resolves like any other value option, which is the ground the rows below stand on - every value they store or read carries content.
 *
 * The exception is the legacy dot form's single trailing segment, which consults the declaration to settle whether it names this option's value or a scope of
 * it. It is confined to the one shape that has nothing else to settle it, and what it trades away is bounded: a hand-authored legacy entry reads one way against
 * the catalog that declares a domain and another against one that does not. The engine owes such an entry graceful degradation and no more - one sensible reading,
 * with the "=" form as the spelling that states a reading outright - and a row below asserts that difference as designed.
 *
 * The guard proves it by building the same catalog twice, once with the declarations and once without, and comparing every DERIVED map. The three members that
 * are not derived are excluded by construction rather than by exception: `categories` and `options` are the raw inputs preserved verbatim, and `optionsByName`
 * holds those same raw entries, so all three necessarily carry whatever the plugin declared.
 */
describe("FeatureOptions - the choices declarations are inert to the engine", () => {

  const PLAIN: Record<string, FeatureOptionEntry[]> = {

    Motion: [

      { default: true, description: "Enable motion detection.", name: "Detect" },
      { default: false, defaultValue: "high", description: "Detection tier.", group: "Detect", name: "Tier" },
      { default: false, defaultValue: "high", description: "Detection quality.", name: "Quality" }
    ]
  };

  const PICKERS: Record<string, FeatureOptionEntry[]> = {

    Motion: [

      { default: true, description: "Enable motion detection.", name: "Detect" },
      { choices: [ { label: "High", value: "high" }, { label: "Low", value: "low" } ], default: false, defaultValue: "high", description: "Detection tier.",
        group: "Detect", multiple: true, name: "Tier" },
      { choices: [ { label: "High", value: "high" }, { label: "Low", value: "low" } ], default: false, defaultValue: "high", description: "Detection quality.",
        name: "Quality", style: "radio" }
    ]
  };

  const MOTION_CATEGORY: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];

  test("every derived map of the catalog index reads identically with and without the declarations", () => {

    const plain = buildCatalogIndex(MOTION_CATEGORY, PLAIN);
    const pickers = buildCatalogIndex(MOTION_CATEGORY, PICKERS);

    assert.deepEqual(pickers.defaults, plain.defaults, "defaults");
    assert.deepEqual(pickers.followedOptions, plain.followedOptions, "followedOptions");
    assert.deepEqual(pickers.groupParents, plain.groupParents, "groupParents");
    assert.deepEqual(pickers.groups, plain.groups, "groups");
    assert.deepEqual(pickers.includedOptions, plain.includedOptions, "includedOptions");
    assert.deepEqual(pickers.renderers, plain.renderers, "renderers");
    assert.deepEqual(pickers.scopes, plain.scopes, "scopes");
    assert.deepEqual(pickers.sortedValueOptionNames, plain.sortedValueOptionNames, "sortedValueOptionNames");
    assert.deepEqual(pickers.tableColumns, plain.tableColumns, "tableColumns");
    assert.deepEqual(pickers.valueOptions, plain.valueOptions, "valueOptions");
  });

  test("resolution, storage, and value() answer identically with and without the declarations", () => {

    const configured = [ "Enable.Motion.Tier.dev1=low", "Disable.Motion.Detect" ];
    const plain = new FeatureOptions(MOTION_CATEGORY, structuredClone(PLAIN), [...configured]);
    const pickers = new FeatureOptions(MOTION_CATEGORY, structuredClone(PICKERS), [...configured]);

    assert.equal(pickers.value("Motion.Tier", "dev1"), plain.value("Motion.Tier", "dev1"), "a scoped value resolves the same");
    assert.equal(pickers.value("Motion.Tier"), plain.value("Motion.Tier"), "the global fallback resolves the same");
    assert.equal(pickers.scope("Motion.Tier", "dev1"), plain.scope("Motion.Tier", "dev1"), "the resolved scope is the same");
    assert.equal(pickers.test("Motion.Detect"), plain.test("Motion.Detect"), "a boolean beside it resolves the same");

    // The storage path is the other half: the entry a write composes reads the grammar alone, so a list value is one string to it like any other.
    pickers.setOption({ enabled: true, id: "dev2", option: "Motion.Tier", value: "high,low" });
    plain.setOption({ enabled: true, id: "dev2", option: "Motion.Tier", value: "high,low" });

    assert.deepEqual(pickers.configuredOptions, plain.configuredOptions, "the composed entries are identical");
  });

  test("the legacy dot form's trailing segment is the one reading a declaration settles", () => {

    // The stated exception, locked in as a design fact rather than left to contradict the rows above. The same entry resolves one way against a catalog that
    // declares a domain and another against one that does not, which is what a plugin accepts when it attaches a picker to an option its users configured by
    // hand under the legacy grammar.
    const configured = ["Enable.Motion.Quality.dev1"];
    const plain = new FeatureOptions(MOTION_CATEGORY, structuredClone(PLAIN), [...configured]);
    const pickers = new FeatureOptions(MOTION_CATEGORY, structuredClone(PICKERS), [...configured]);

    assert.equal(pickers.scope("Motion.Quality", "dev1"), "device", "with the declaration a segment naming no member is the scope it names");
    assert.equal(plain.scope("Motion.Quality", "dev1"), "global", "without one the same entry is the global value");
  });
});

/* The list read is the Node-side counterpart of the browser's checkbox group: one call answers "what did the user pick here", with the wildcard expanded and the
 * device's own vocabulary applied. The rows below walk the three ways a domain can be settled - supplied by the caller, taken from an inline catalog list, or
 * absent entirely - because each one answers a different question about the same stored text.
 */
describe("FeatureOptions - valueList", () => {

  const LIST_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Picker Options", name: "Pick" }];

  const INLINE_CHOICES = [ { label: "A", value: "a" }, { label: "B", value: "b" }, { label: "C", value: "c" } ];

  const LIST_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Pick: [

      { choices: "sourced", default: true, defaultValue: "", description: "A source-backed multi-select.", multiple: true, name: "Sourced" },
      { choices: "sourced", default: true, defaultValue: "", description: "A source-backed single choice.", name: "SourcedSingle" },
      { choices: INLINE_CHOICES, default: true, defaultValue: "", description: "An inline multi-select.", multiple: true, name: "Inline" },
      { choices: INLINE_CHOICES, default: true, defaultValue: "", description: "An inline single choice.", name: "Single" },
      { choices: INLINE_CHOICES, default: true, defaultValue: ALL_CHOICES, description: "Everything by default.", multiple: true, name: "Everything" },
      { default: false, description: "An ordinary boolean.", name: "Toggle" },

      /* The substitution rows need a default that is neither empty nor the wildcard, since either of those reads the same whether the substitution happened or
       * not. The entries below declare a concrete one - a member of the inline list, a single choice, and a free-form comma list - so each row's expected value
       * could only have come from the default being substituted.
       */
      { choices: INLINE_CHOICES, default: true, defaultValue: "b", description: "An inline multi-select defaulting to one member.", multiple: true,
        name: "InlineDefault" },
      { choices: INLINE_CHOICES, default: true, defaultValue: "c", description: "An inline single choice with a default.", name: "SingleDefault" },
      { default: true, defaultValue: "x,y", description: "A free-form list with a default.", multiple: true, name: "FreeDefault" }
    ]
  };

  const DOMAIN = [ "a", "b", "c" ];

  const featureOptionsWith = (configured: string[]): FeatureOptions => new FeatureOptions(LIST_CATEGORIES, structuredClone(LIST_OPTIONS), configured);

  test("reads the empty list for an option that resolves to no value at all", () => {

    const disabled = featureOptionsWith(["Disable.Pick.Sourced"]);

    assert.deepEqual(disabled.valueList({ domain: DOMAIN, option: "Pick.Sourced" }), [], "a disabled option has no value to read");

    const bare = featureOptionsWith(["Enable.Pick.Sourced.dev1"]);

    assert.deepEqual(bare.valueList({ device: "dev1", domain: DOMAIN, option: "Pick.Sourced" }), [], "enabled at a scope with no value carries nothing");
    assert.deepEqual(bare.valueList({ domain: DOMAIN, option: "Pick.Nonexistent" }), [], "an option name the catalog does not carry");
    assert.deepEqual(bare.valueList({ domain: DOMAIN, option: "Pick.Toggle" }), [], "a boolean option is not value-centric");
  });

  test("reads a supplied domain in domain order, dropping what the device no longer offers", () => {

    const options = featureOptionsWith([ "Enable.Pick.Sourced.dev1=b,a", "Enable.Pick.Sourced.dev2=b,zzz" ]);

    assert.deepEqual(options.valueList({ device: "dev1", domain: DOMAIN, option: "Pick.Sourced" }), [ "a", "b" ], "domain order, not stored order");
    assert.deepEqual(options.valueList({ device: "dev2", domain: DOMAIN, option: "Pick.Sourced" }), ["b"], "a value outside the domain does not read as selected");
  });

  test("expands the all-choices default against the supplied domain when nothing is configured", () => {

    const options = featureOptionsWith([]);

    assert.deepEqual(options.valueList({ domain: DOMAIN, option: "Pick.Everything" }), DOMAIN, "the catalog default stands for the whole domain");
  });

  test("takes an inline catalog list as the domain when the caller supplies none", () => {

    const options = featureOptionsWith([ "Enable.Pick.Inline.dev1=b,a", "Enable.Pick.Single.dev1=b", "Enable.Pick.Single.dev2=zzz" ]);

    assert.deepEqual(options.valueList({ device: "dev1", option: "Pick.Inline" }), [ "a", "b" ], "the inline list answers as the domain");
    assert.deepEqual(options.valueList({ device: "dev1", option: "Pick.Single" }), ["b"], "a single choice reads as the one member it names");
    assert.deepEqual(options.valueList({ device: "dev2", option: "Pick.Single" }), [], "a single choice outside the list selects nothing");
  });

  test("reads a source-backed value as typed when no domain is available to read it against", () => {

    const options = featureOptionsWith([ "Enable.Pick.Sourced.dev1=b,a", "Enable.Pick.SourcedSingle.dev1=b" ]);

    assert.deepEqual(options.valueList({ device: "dev1", option: "Pick.Sourced" }), [ "b", "a" ], "stored order, since nothing here can reorder it");
    assert.deepEqual(options.valueList({ device: "dev1", option: "Pick.SourcedSingle" }), ["b"], "a single choice is the one value it stores");
  });

  test("substitutes the registered default for an option enabled with nothing stored, and only when the caller asks for it", () => {

    const options = featureOptionsWith([ "Enable.Pick.InlineDefault.dev1", "Enable.Pick.SingleDefault.dev1" ]);

    assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: "dev1", option: "Pick.InlineDefault" }), ["b"],
      "the substituted default reads against the inline list exactly as a stored value would");
    assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: "dev1", option: "Pick.SingleDefault" }), ["c"],
      "a single-valued option answers its default as the one member it names");
    assert.deepEqual(options.valueList({ device: "dev1", option: "Pick.InlineDefault" }), [],
      "the same read without the flag is the empty list, which is what every caller that does not ask still gets");
  });

  test("expands a substituted all-choices default against the supplied domain", () => {

    const options = featureOptionsWith(["Enable.Pick.Everything.dev1"]);

    assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: "dev1", domain: DOMAIN, option: "Pick.Everything" }), DOMAIN,
      "a substituted wildcard runs the same expansion a stored one would");
    assert.deepEqual(options.valueList({ device: "dev1", domain: DOMAIN, option: "Pick.Everything" }), [],
      "and without the flag the scope's silence still names nothing");
  });

  test("the substitution reaches neither an emptied selection nor a disabled option", () => {

    // The resolutions that are not "enabled here, nothing given". An emptied list is a selection the user made rather than a value they omitted, so handing it
    // the default would hand back the one thing they said they did not want; a disabled option has no value to substitute for at all.
    const emptied = featureOptionsWith(["Enable.Pick.InlineDefault.dev1="]);

    assert.deepEqual(emptied.valueList({ defaultWhenUnset: true, device: "dev1", option: "Pick.InlineDefault" }), [],
      "an emptied selection stays empty with the flag set");

    const disabled = featureOptionsWith(["Disable.Pick.InlineDefault.dev1"]);

    assert.deepEqual(disabled.valueList({ defaultWhenUnset: true, device: "dev1", option: "Pick.InlineDefault" }), [],
      "a disabled option reads as nothing selected with the flag set");
  });

  test("substitutes a free-form list default and reads it through the list grammar", () => {

    const options = featureOptionsWith(["Enable.Pick.FreeDefault"]);

    assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: "dev1", option: "Pick.FreeDefault" }), [ "x", "y" ],
      "with no domain to read it against, the substituted default parses as the list it is written as");
  });

  // The case-insensitive match is defined once, at selectValues, and this read inherits it by delegating there. The row proves the whole path: a value stored in
  // one casing, a domain reporting another, and the domain's spelling coming back out of the public accessor a plugin actually calls.
  test("matches a stored value against the supplied domain case-insensitively, answering in the domain's spelling", () => {

    const CASED = [ "Alpha", "Beta" ];
    const options = featureOptionsWith([ "Enable.Pick.Sourced.dev1=beta,ALPHA", "Enable.Pick.SourcedSingle.dev1=alpha" ]);

    assert.deepEqual(options.valueList({ device: "dev1", domain: CASED, option: "Pick.Sourced" }), [ "Alpha", "Beta" ],
      "list entries stored in any casing select, and read back as the device spells them");
    assert.deepEqual(options.valueList({ device: "dev1", domain: CASED, option: "Pick.SourcedSingle" }), ["Alpha"],
      "and a single choice answers the domain's spelling of the value it names");
  });
});

/* Links between choice options. A followed default changes what an option's value is, so every read answering a default answers it - the list read, the single
 * value read, and the consolidated read alike - while the declaration read keeps answering what the catalog wrote. An included selection is a rule the plugin
 * enforces, so no read applies it, and the list read answers exactly what it answers without the link.
 */
describe("FeatureOptions - linked choices", () => {

  const QUALITIES = [ { label: "High", value: "high" }, { label: "Medium", value: "medium" }, { label: "Low", value: "low" } ];

  const STREAM: FeatureCategoryEntry[] = [{ description: "Stream Options", name: "Stream" }];

  const LINKED: Record<string, FeatureOptionEntry[]> = {

    Stream: [

      { choices: QUALITIES, default: true, defaultValue: "high", description: "The recorded quality.", name: "Recorded" },
      { choices: QUALITIES, default: true, defaultValue: ALL_CHOICES, description: "The available qualities.", includes: "Recorded", multiple: true,
        name: "Available" },
      { choices: QUALITIES, default: true, defaultFrom: "Recorded", defaultValue: "low", description: "The buffered qualities.", multiple: true, name: "Buffered" },
      { choices: QUALITIES, default: true, defaultFrom: "Recorded", defaultValue: "medium", description: "The preview quality.", name: "Preview" },
      { choices: QUALITIES, default: false, defaultFrom: "Recorded", defaultValue: "low", description: "The spare qualities.", multiple: true, name: "Spare" }
    ]
  };

  const linked = (configured: string[] = []): FeatureOptions => new FeatureOptions(STREAM, structuredClone(LINKED), configured);

  describe("link declaration validation", () => {

    // Each row is a single-fault catalog beside a legal option to name, and each assertion matches the refusal's own phrase and the declaring option, so a check
    // firing for the wrong reason fails here rather than in a consumer.
    const withOptions = (options: FeatureOptionEntry[]): Record<string, FeatureOptionEntry[]> => ({ Stream: options });
    const recorded: FeatureOptionEntry = { choices: QUALITIES, default: true, defaultValue: "high", description: "Recorded.", name: "Recorded" };
    const list = (fields: Partial<FeatureOptionEntry>): FeatureOptionEntry => ({ choices: QUALITIES, default: true, defaultValue: "low", description: "A list.",
      multiple: true, name: "Linked", ...fields });

    test("refuses a link naming no option, through each field", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ recorded, list({ defaultFrom: "Recordd" }) ])),
        /FeatureOptions: a defaultFrom naming "Stream\.Recordd", which no option registers, declared on option "Stream\.Linked"\./);
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ recorded, list({ includes: "Recordd" }) ])),
        /FeatureOptions: an includes naming "Stream\.Recordd", which no option registers, declared on option "Stream\.Linked"\./);
    });

    test("refuses an option naming itself", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([list({ defaultFrom: "Linked" })])),
        /a defaultFrom naming the option itself declared on option "Stream\.Linked"/);
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([list({ includes: "linked" })])),
        /an includes naming the option itself declared on option "Stream\.Linked"/);
    });

    test("refuses a link declared on an option without choices", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ recorded, { default: true, defaultFrom: "Recorded", defaultValue: "low", description: "Free.",
        multiple: true, name: "Linked" } ])), /a defaultFrom on an option without choices declared on option "Stream\.Linked"/);
    });

    test("refuses a link naming an option without choices", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ { default: true, defaultValue: "high", description: "Text.", name: "Recorded" },
        list({ includes: "Recorded" }) ])), /an includes naming "Stream\.Recorded", which declares no choices, declared on option "Stream\.Linked"/);
    });

    test("refuses a link between options whose choices differ in value, label, order, or source", () => {

      const relabelled = QUALITIES.map((choice) => ((choice.value === "low") ? { ...choice, label: "Lowest" } : choice));
      const reordered = [...QUALITIES].reverse();

      for(const choices of [ QUALITIES.slice(0, 2), relabelled, reordered, "qualities" ]) {

        assert.throws(() => buildCatalogIndex(STREAM, withOptions([ { ...recorded, choices }, list({ defaultFrom: "Recorded" }) ])),
          /a defaultFrom naming "Stream\.Recorded", whose choices differ, declared on option "Stream\.Linked"/);
      }

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ { ...recorded, choices: "qualities" }, list({ choices: "others", defaultFrom: "Recorded" }) ])),
        /a defaultFrom naming "Stream\.Recorded", whose choices differ/);
    });

    test("refuses an includes on an option that is not a multiple choice", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ recorded, list({ defaultValue: "low", includes: "Recorded", multiple: false }) ])),
        /an includes outside a multiple choice declared on option "Stream\.Linked"/);
    });

    test("refuses a single choice following a multiple choice", () => {

      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ list({ name: "Offered" }), list({ defaultFrom: "Offered", multiple: false }) ])),
        /a defaultFrom on a single choice naming the multiple choice "Stream\.Offered" declared on option "Stream\.Linked"/);
    });

    test("refuses a cycle over the links, whichever field each step follows", () => {

      // Options naming each other through different fields, and a chain that closes the loop only at its last step, so a walk that followed a single field, or
      // looked a single step ahead, would let one of them through.
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ list({ defaultFrom: "Second", name: "First" }), list({ includes: "First", name: "Second" }) ])),
        /a link cycle through "Stream\.First" declared on option "Stream\.Second"/);
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ list({ defaultFrom: "Second", name: "First" }), list({ defaultFrom: "Third", name: "Second" }),
        list({ defaultFrom: "First", name: "Third" }) ])), /a link cycle through "Stream\.First" declared on option "Stream\.Third"/);
    });

    test("refuses a cycle wherever the links declare it, one no walk from the first declared link reaches included", () => {

      // The first link declared is legal and leads straight out of the links, so a walk begun from it alone would end before reaching the options that follow
      // each other.
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ recorded, list({ defaultFrom: "Recorded", name: "First" }), list({ defaultFrom: "Third",
        name: "Second" }), list({ defaultFrom: "Second", name: "Third" }) ])), /a link cycle through "Stream\.Second" declared on option "Stream\.Third"/);
    });

    test("names the declaring option's own fault before any fault of the option it names", () => {

      // Each link below also names an option with a fault of its own, a list of other choices or no option at all, so a check reading the named option first
      // would report that one and leave the declaring option's fault for the next build to find.
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([ list({ choices: QUALITIES.slice(0, 2), defaultValue: "high", name: "Offered" }),
        list({ defaultValue: "low", includes: "Offered", multiple: false }) ])), /an includes outside a multiple choice declared on option "Stream\.Linked"/);
      assert.throws(() => buildCatalogIndex(STREAM, withOptions([{ default: true, defaultFrom: "Missing", defaultValue: "low", description: "Free.",
        name: "Linked" }])), /a defaultFrom on an option without choices declared on option "Stream\.Linked"/);
    });

    test("accepts every legal link, including a chain, a name in another casing, and an option declared after the link", () => {

      assert.doesNotThrow(() => buildCatalogIndex(STREAM, withOptions([ list({ defaultFrom: "recorded", includes: "Recorded", name: "Linked" }),
        list({ defaultFrom: "Linked", name: "Chained" }), { ...recorded, defaultFrom: "Single", name: "Recorded" }, { ...recorded, name: "Single" },
        { ...recorded, choices: "qualities", name: "Sourced" }, list({ choices: "qualities", includes: "Sourced", name: "SourcedList" }) ])));
    });
  });

  test("an option nobody configured reads the followed selection, and the declared default where the followed option selects nothing", () => {

    assert.deepEqual(linked(["Enable.Stream.Recorded=medium"]).valueList({ option: "Stream.Buffered" }), ["medium"], "the followed selection, with no flag asked");
    assert.deepEqual(linked().valueList({ option: "Stream.Buffered" }), ["high"], "the followed option's own default when it is unset too");
    assert.deepEqual(linked(["Disable.Stream.Recorded"]).valueList({ option: "Stream.Buffered" }), ["low"], "a disabled followed option hands back the declaration");
    assert.deepEqual(linked(["Enable.Stream.Recorded=medium"]).valueList({ domain: [ "high", "low" ], option: "Stream.Buffered" }), ["low"],
      "and so does one whose selection the caller's domain does not offer");
  });

  test("a category-level option follows an option of its own category, named from the category it expands to", () => {

    // An option with an empty name expands to its category's name alone, so the category the link is composed against is that whole name rather than what is
    // left after taking a name and a dot off the end.
    const options = new FeatureOptions(STREAM, { Stream: [ { choices: QUALITIES, default: true, defaultValue: "high", description: "Recorded.", name: "Recorded" },
      { choices: QUALITIES, default: true, defaultFrom: "Recorded", defaultValue: "low", description: "The category.", multiple: true, name: "" } ] },
    ["Enable.Stream.Recorded=medium"]);

    assert.deepEqual(options.valueList({ option: "Stream" }), ["medium"]);
  });

  test("a follower whose own name holds a dot follows, through the value read and the list read alike", () => {

    // A name holding a dot expands to a key whose category its name cannot tell apart from the rest, so what the follower follows has to be the name the catalog
    // build composed rather than one recovered from the follower's key.
    const options = new FeatureOptions([{ description: "Video Options", name: "Video" }], { Video: [
      { choices: QUALITIES, default: true, defaultValue: "high", description: "The recorded quality.", name: "Recording.Quality" },
      { choices: QUALITIES, default: true, defaultFrom: "Recording.Quality", defaultValue: "medium", description: "The preview quality.", name: "Recording.Preview" }
    ] }, ["Enable.Video.Recording.Quality=low"]);

    assert.equal(options.value("Video.Recording.Preview"), "low");
    assert.deepEqual(options.valueList({ option: "Video.Recording.Preview" }), ["low"]);
  });

  test("registers each link's expanded name under the declaring option's lowercased name, in the registry of the field declaring it", () => {

    const catalog = buildCatalogIndex(STREAM, LINKED);
    const unlinked = buildCatalogIndex(CATEGORIES, OPTIONS);

    assert.deepEqual({ ...catalog.followedOptions }, { "stream.buffered": "Stream.Recorded", "stream.preview": "Stream.Recorded", "stream.spare": "Stream.Recorded" },
      "each follower, keyed as every registry is, to the option it follows in the catalog's own casing");
    assert.deepEqual({ ...catalog.includedOptions }, { "stream.available": "Stream.Recorded" }, "and each including option to the option it includes");
    assert.deepEqual(Object.keys(unlinked.followedOptions), [], "a catalog declaring no link registers no follower");
    assert.deepEqual(Object.keys(unlinked.includedOptions), [], "and no including option");
  });

  test("a bare enable reads the followed selection only when the caller asks for the default", () => {

    const options = linked([ "Enable.Stream.Recorded=medium", "Enable.Stream.Buffered.dev1" ]);

    assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: "dev1", option: "Stream.Buffered" }), ["medium"]);
    assert.deepEqual(options.valueList({ device: "dev1", option: "Stream.Buffered" }), [], "the same read without the flag is the empty list it always was");
  });

  test("a stored selection is the option's own, whatever it follows", () => {

    assert.deepEqual(linked([ "Enable.Stream.Recorded=medium", "Enable.Stream.Buffered=high,low" ]).valueList({ option: "Stream.Buffered" }), [ "high", "low" ]);
    assert.deepEqual(linked([ "Enable.Stream.Recorded=medium", "Enable.Stream.Buffered=" ]).valueList({ defaultWhenUnset: true, option: "Stream.Buffered" }), [],
      "an emptied selection stays empty rather than following");
  });

  test("value and consolidatedValue answer the followed selection for an unconfigured single choice, while valueDefault answers the declaration", () => {

    const options = linked(["Enable.Stream.Recorded=low"]);

    assert.equal(options.value("Stream.Preview"), "low", "the single value read follows");
    assert.equal(options.consolidatedValue({ option: "Stream.Preview" }), "low", "and so does the consolidated read, with no property beside it");
    assert.equal(options.consolidatedValue({ fallback: "high", option: "Stream.Preview" }), "high", "a property still answers before the default");
    assert.equal(options.valueDefault("Stream.Preview"), "medium", "the declaration read reports the catalog as written");
    assert.equal(linked(["Disable.Stream.Recorded"]).value("Stream.Preview"), "medium", "a followed option selecting nothing hands back the declaration");
    assert.equal(options.value("Stream.Preview", "dev1"), "low", "a device with no entry of its own follows at its own identity");
  });

  test("consolidatedValue follows at the device it is asked about, where the followed option holds a selection of that device's own", () => {

    const options = linked([ "Enable.Stream.Recorded=low", "Enable.Stream.Recorded.dev1=high" ]);

    assert.equal(options.value("Stream.Preview", "dev1"), "high", "precondition: the value read follows at the device");
    assert.equal(options.consolidatedValue({ device: "dev1", option: "Stream.Preview" }), "high", "the consolidated read follows at the same identity");
    assert.equal(options.consolidatedValue({ option: "Stream.Preview" }), "low", "and reads the global selection at the global identity");
  });

  test("includes leaves the list read exactly as it reads without the link, and a disabled option reads empty", () => {

    const unlinked = structuredClone(LINKED);

    delete unlinked["Stream"]?.find((option) => option.name === "Available")?.includes;

    for(const configured of [ [], ["Enable.Stream.Available=low"], [ "Enable.Stream.Available=", "Enable.Stream.Recorded=medium" ], ["Disable.Stream.Available"] ]) {

      const withLink = linked([...configured]).valueList({ defaultWhenUnset: true, option: "Stream.Available" });
      const withoutLink = new FeatureOptions(STREAM, structuredClone(unlinked), [...configured]).valueList({ defaultWhenUnset: true, option: "Stream.Available" });

      assert.deepEqual(withLink, withoutLink, "the read is the option's own for " + JSON.stringify(configured));
    }

    assert.deepEqual(linked(["Disable.Stream.Available"]).valueList({ option: "Stream.Available" }), [], "the included selection does not survive a disable");
    assert.deepEqual(linked(["Enable.Stream.Available=low"]).valueList({ option: "Stream.Available" }), ["low"], "nor is it added to a stored selection");
  });

  test("logFeature compares each level against the default the reads answer, so an unconfigured follower is silent and a bare enable names what it follows", () => {

    const silent = capturingLog();

    linked(["Enable.Stream.Recorded=low"]).logFeature({ label: "Preview quality", log: silent, option: "Stream.Preview" });

    assert.deepEqual(silent.entries, [], "a follower nobody configured made no setting of its own");

    const enabled = capturingLog();

    linked([ "Enable.Stream.Recorded=medium", "Enable.Stream.Spare" ]).logFeature({ label: "Spare qualities", log: enabled, option: "Stream.Spare" });

    assert.deepEqual(enabled.entries, [{ level: "info", message: "%s enabled for %s.", params: [ "Spare qualities", "medium" ] }],
      "a bare enable announces the selection the option follows, which is what the plugin's own default read answers");
  });

  // The shared case table: the page's suite reads the same rows through its projection, and each row answers one selection on the engine's side and the page's
  // alike.
  describe("the followed-default case table, read through the list read", () => {

    for(const row of FOLLOWED_CASES) {

      test(row.name, () => {

        const options = new FeatureOptions(FOLLOWED_CATEGORIES, structuredClone(FOLLOWED_OPTIONS), [...row.configuredOptions]);

        assert.deepEqual(options.valueList({ defaultWhenUnset: true, device: row.device, option: row.option }), row.expected);
      });
    }
  });
});

/* Option tables. A table is layout the settings page reads, so what the engine owes it is a catalog that cannot declare one the page could not lay out, and a
 * registry pairing each laid-out option with its column and its table. Each refusal row below is a single-fault declaration beside legal columns, and each
 * assertion matches the refusal's own phrase and the option it names, so a check firing for the wrong reason, or naming the wrong option, fails here.
 */
describe("FeatureOptions - option tables", () => {

  const QUALITIES = [ { label: "High", value: "high" }, { label: "Medium", value: "medium" }, { label: "Low", value: "low" } ];

  const VIDEO_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Video: [

      { choices: QUALITIES, default: true, defaultValue: ALL_CHOICES, description: "The available qualities.", multiple: true, name: "Available" },
      { choices: QUALITIES, default: false, defaultValue: "", description: "The buffered qualities.", multiple: true, name: "Buffered" },
      { default: true, description: "A plain toggle.", name: "Toggle" },
      { default: true, defaultValue: "text", description: "A free-text value.", name: "Text" },
      { choices: QUALITIES, default: true, defaultValue: "high", description: "A styled quality.", name: "Styled", style: "radio" },
      { choices: QUALITIES.slice(0, 2), default: true, defaultValue: "high", description: "A shorter list.", name: "Shorter" },
      { choices: QUALITIES, default: true, defaultValue: "high", description: "The recorded quality.", name: "Recorded" }
    ],

    "Video.HKSV": [

      { choices: QUALITIES, default: true, defaultValue: "high", description: "Another category's quality.", name: "Recording.Quality" }
    ]
  };

  // A legal table over three of the options, declared in an order of its own; each refusal row replaces one field of it.
  const table = (fields: Partial<FeatureOptionTable> = {}): FeatureOptionTable => ({

    columns: [ { label: "HKSV records", option: "Recorded" }, { label: "Available", option: "Available" }, { label: "Timeshift", option: "Buffered" } ],
    description: "Native streaming qualities.",
    rowLabel: "Quality",
    ...fields
  });

  const withTables = (...tables: FeatureOptionTable[]): FeatureCategoryEntry[] => [ { description: "Video Options", name: "Video", tables },
    { description: "HKSV Options", name: "Video.HKSV" } ];

  test("refuses a column naming no option of its category, whether no option registers the name or another category's option does", () => {

    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: "Missing", option: "Missing" } ] })),
      VIDEO_OPTIONS), /FeatureOptions: a table column naming no option of its category declared on option "Video\.Missing"\./);

    // The column composes the same expanded name the other category's option registers, which is a different place on the page and in the docs.
    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [{ label: "HKSV", option: "HKSV.Recording.Quality" }] })), VIDEO_OPTIONS),
      /a table column naming no option of its category declared on option "Video\.HKSV\.Recording\.Quality"/);
  });

  test("refuses an option laid out twice, in one table or across two, naming the column that repeats it", () => {

    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: "Again", option: "available" } ] })),
      VIDEO_OPTIONS), /a table column naming an option another column already lays out declared on option "Video\.available"/);
    assert.throws(() => buildCatalogIndex(withTables(table(), table({ columns: [{ label: "Again", option: "Buffered" }] })), VIDEO_OPTIONS),
      /a table column naming an option another column already lays out declared on option "Video\.Buffered"/);
  });

  test("refuses a column whose option declares no choices, a toggle and a free-text value alike", () => {

    for(const option of [ "Toggle", "Text" ]) {

      assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: option, option } ] })), VIDEO_OPTIONS),
        new RegExp("a table column without choices declared on option \"Video\\." + option + "\""));
    }
  });

  test("refuses a column whose option declares a presentation style", () => {

    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: "Styled", option: "Styled" } ] })),
      VIDEO_OPTIONS), /a table column with a presentation style declared on option "Video\.Styled"/);
  });

  test("refuses columns whose choices differ from the first column's, naming the column that differs", () => {

    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: "Shorter", option: "Shorter" } ] })),
      VIDEO_OPTIONS), /a table column whose choices differ from the first column's declared on option "Video\.Shorter"/);
  });

  test("refuses an empty column label, naming its column, and an empty caption or row label, naming the first column", () => {

    assert.throws(() => buildCatalogIndex(withTables(table({ columns: [ { label: "Available", option: "Available" }, { label: "", option: "Buffered" } ] })),
      VIDEO_OPTIONS), /a table column with an empty label declared on option "Video\.Buffered"/);
    assert.throws(() => buildCatalogIndex(withTables(table({ description: "" })), VIDEO_OPTIONS),
      /a table with an empty description declared on option "Video\.Recorded"/);
    assert.throws(() => buildCatalogIndex(withTables(table({ rowLabel: "" })), VIDEO_OPTIONS), /a table with an empty row label declared on option "Video\.Recorded"/);
  });

  test("registers each laid-out option with its own column and table by reference, keyed as every registry is, and nothing else", () => {

    const declared = table({ columns: [ { label: "HKSV records", option: "recorded" }, { label: "Available", option: "Available" } ] });
    const catalog = buildCatalogIndex(withTables(declared), VIDEO_OPTIONS);

    assert.deepEqual(Object.keys(catalog.tableColumns), [ "video.recorded", "video.available" ], "one key per column, lowercased whatever casing the column used");
    assert.equal(catalog.tableColumns["video.recorded"]?.column, declared.columns[0], "the column is the declaration itself");
    assert.equal(catalog.tableColumns["video.available"]?.column, declared.columns[1]);
    assert.equal(catalog.tableColumns["video.available"]?.table, declared, "and so is the table");
    assert.deepEqual(Object.keys(buildCatalogIndex([{ description: "Video Options", name: "Video" }], VIDEO_OPTIONS).tableColumns), [],
      "a catalog declaring no table registers nothing");
  });

  test("accepts columns sharing one source name, and an engine built over a table reads every option as it does without one", () => {

    const sourced: Record<string, FeatureOptionEntry[]> = { Video: [ { choices: "qualities", default: true, defaultValue: "", description: "A sourced list.",
      multiple: true, name: "Available" }, { choices: "qualities", default: true, defaultValue: "", description: "A sourced choice.", name: "Recorded" } ] };

    assert.doesNotThrow(() => buildCatalogIndex(withTables(table({ columns: [ { label: "A", option: "Available" }, { label: "R", option: "Recorded" } ] })), sourced));

    const configured = [ "Enable.Video.Available=low", "Enable.Video.Recorded.dev1=medium", "Disable.Video.Buffered" ];
    const laidOut = new FeatureOptions(withTables(table()), structuredClone(VIDEO_OPTIONS), [...configured]);
    const plain = new FeatureOptions([ { description: "Video Options", name: "Video" }, { description: "HKSV Options", name: "Video.HKSV" } ],
      structuredClone(VIDEO_OPTIONS), [...configured]);

    for(const option of [ "Video.Available", "Video.Recorded", "Video.Buffered" ]) {

      assert.deepEqual(laidOut.valueList({ defaultWhenUnset: true, device: "dev1", option }), plain.valueList({ defaultWhenUnset: true, device: "dev1", option }),
        "the list read of " + option);
      assert.equal(laidOut.test(option, "dev1"), plain.test(option, "dev1"), "the enabled read of " + option);
    }
  });
});

// The enumeration is the supported alternative to a plugin scanning the configured-options array itself, so what it must prove is that it reads the SAME grammar
// the engine reads. These tests therefore walk the grammar's boundaries rather than its happy path: where the greedy prefix match lands, where the canonical form
// stops and the legacy form takes over, what case folding does and does not touch, and how much whitespace the delimiter tolerates.
describe("FeatureOptions - enumerateConfiguredEntries", () => {

  const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

  // Fixture objects for the category-plus-entry composition path, written out rather than indexed off CATEGORIES / OPTIONS so the test reads without a non-null
  // assertion under noUncheckedIndexedAccess.
  const audioCategory: FeatureCategoryEntry = { description: "Audio Options", name: "Audio" };
  const volumeOption: FeatureOptionEntry = { default: false, defaultValue: 50, description: "Audio volume level.", name: "Volume" };

  test("yields one record per addressing entry, global and scoped, in the array's own order", () => {

    const configuredOptions = [ "Enable.Motion.Detect", "Enable.Audio.Mute", "Disable.Motion.Detect.ABC123" ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Motion.Detect" })], [

      { enabled: true, id: "" },
      { enabled: false, id: "ABC123" }
    ], "the global entry, then the scoped one, with the unrelated option's entry skipped");
  });

  test("a boolean option yields no value while a value option yields the value it carries", () => {

    const configuredOptions = [ "Enable.Motion.Detect.dev1", "Enable.Audio.Volume.dev1=75" ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Motion.Detect" })], [{ enabled: true, id: "dev1" }],
      "a boolean option's record carries no value property at all");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Audio.Volume" })], [{ enabled: true, id: "dev1", value: "75" }],
      "a value option's record carries the value beside the scope");
  });

  test("reads the legacy dotted forms and the delimiter form alike", () => {

    const legacy = [ "Enable.Audio.Volume.50", "Enable.Audio.Volume.Kitchen.60" ];
    const canonical = [ "Enable.Audio.Volume=50", "Enable.Audio.Volume.Kitchen=60" ];
    const expected = [ { enabled: true, id: "", value: "50" }, { enabled: true, id: "Kitchen", value: "60" } ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: legacy, option: "Audio.Volume" })], expected,
      "the legacy dot grammar reads as a global value and an id-plus-value pair");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: canonical, option: "Audio.Volume" })], expected,
      "the canonical delimiter form reads identically - one grammar, two spellings");
  });

  test("matching folds case while the yielded records keep the casing the entry was written in", () => {

    const configuredOptions = ["ENABLE.audio.VOLUME.KiTcHeN=Loud"];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "AuDiO.vOlUmE" })], [{ enabled: true, id: "KiTcHeN", value: "Loud" }],
      "the option lookup folds case, and the identifier and value come back exactly as the user typed them");
  });

  test("whitespace around the delimiter is tolerated, exactly as the engine tolerates it", () => {

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Audio.Volume.Kitchen = 50"], option: "Audio.Volume" })],
      [{ enabled: true, id: "Kitchen", value: "50" }], "a hand-spaced entry reads as the tight form the composer writes");
  });

  test("an empty payload yields an empty value, distinct from a bare enable that yields none", () => {

    // The canonical / legacy boundary. `Enable.Audio.Volume=` is the shape whose payload carries nothing, which the engine registers as an empty value; a bare
    // `Enable.Audio.Volume` never reaches the value grammar at all; and a legacy dotted tail is a value like any other. Three spellings, three distinct records.
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Audio.Volume="], option: "Audio.Volume" })],
      [{ enabled: true, id: "", value: "" }], "an empty payload is a value that happens to be empty");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Audio.Volume"], option: "Audio.Volume" })],
      [{ enabled: true, id: "" }], "a bare enable carries no value property");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Audio.Volume.50"], option: "Audio.Volume" })],
      [{ enabled: true, id: "", value: "50" }], "a legacy dotted tail is the value");
  });

  test("the greedy longest-prefix match decides which option an entry belongs to", () => {

    // Both "Audio" and "Audio.Volume" are value-centric here, so `Enable.Audio.Volume.50` is ambiguous on its face. The engine resolves it to the longer option,
    // and the enumeration must agree: the entry is Audio.Volume carrying 50, and it says nothing whatsoever about Audio - not even Audio at a scope named
    // "Volume", which is the reading a naive prefix scan would invent.
    const nested = buildCatalogIndex([{ description: "Audio", name: "Audio" }], {

      Audio: [

        { default: false, defaultValue: 10, description: "Audio top-level value.", name: "" },
        { default: false, defaultValue: 50, description: "Audio volume sub-value.", name: "Volume" }
      ]
    });
    const configuredOptions = ["Enable.Audio.Volume.50"];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog: nested, configuredOptions, option: "Audio.Volume" })], [{ enabled: true, id: "", value: "50" }],
      "the longer option name claims the entry");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog: nested, configuredOptions, option: "Audio" })], [],
      "the shorter option is not configured by an entry the longer one claimed");
  });

  test("a raw tail carrying the delimiter never reads as a scope", () => {

    // The composer ends an address at the first "=", so no id it writes can hold the delimiter. That decides what the raw tail of a canonical value entry says
    // about a shorter option: `Enable.Device.Name=Foo` is the Device.Name option carrying "Foo", and it is not the Device option at a scope named "Name=Foo",
    // because no configuration can express that scope in the first place.
    const deviceCatalog = buildCatalogIndex([{ description: "Device Options", name: "Device" }], {

      Device: [

        { default: false, description: "Device top-level toggle.", name: "" },
        { default: false, defaultValue: "unnamed", description: "Device name override.", name: "Name" }
      ]
    });

    assert.deepEqual([...enumerateConfiguredEntries({ catalog: deviceCatalog, configuredOptions: ["Enable.Device.Name=Foo"], option: "Device" })], [],
      "a delimiter-bearing raw tail is not a scope of the shorter option");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog: deviceCatalog, configuredOptions: ["Enable.Device.Name=Foo"], option: "Device.Name" })],
      [{ enabled: true, id: "", value: "Foo" }], "the entry is the value option's global value");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog: deviceCatalog, configuredOptions: ["Enable.Device.Name.SERIAL=Foo"], option: "Device" })], [],
      "the scoped value form says nothing about the shorter option either");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog: deviceCatalog, configuredOptions: ["Enable.Device.Name.SERIAL=Foo"], option: "Device.Name" })],
      [{ enabled: true, id: "SERIAL", value: "Foo" }], "the scoped value form still yields the id it carries");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Motion.Detect.abc=def"], option: "Motion.Detect" })], [],
      "a delimiter-bearing tail on a boolean option is an address the composer cannot write either");
  });

  test("a catalog option name is never read as a scope of a shorter option", () => {

    // "Motion.Detect" is an option in its own right, so `Enable.Motion.Detect` cannot be the "Motion" option at a scope named "Detect" - and there is no "Motion"
    // option here at all, which is the ordinary case a plugin hits when its category name is a prefix of its option names.
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Motion.Detect"], option: "Motion" })], [],
      "the catalog settles the ambiguity that the raw string alone cannot");
  });

  test("an option nobody configured, an unparseable entry, and an empty option name each yield nothing", () => {

    const configuredOptions = [ "Enable.Motion.Detect", "Toggle.Audio.Volume", "NotAnEntry" ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Network.Mtu" })], [], "an unconfigured option yields no records");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Audio.Volume" })], [],
      "an unknown action and a dotless string are not entries the grammar accepts");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "" })], [], "an empty option name addresses nothing");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, category: "", configuredOptions, option: "Volume" })], [],
      "an empty category composes to an empty option name, which addresses nothing");
  });

  test("a category composes with an option exactly as expandOption composes them", () => {

    const configuredOptions = ["Enable.Audio.Volume.Kitchen=50"];
    const expected = [{ enabled: true, id: "Kitchen", value: "50" }];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, category: "Audio", configuredOptions, option: "Volume" })], expected,
      "category and option as plain strings");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, category: audioCategory, configuredOptions, option: volumeOption })], expected,
      "category and option as catalog entry objects");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: expandOption(audioCategory, volumeOption) })], expected,
      "the expanded name on its own, with no category supplied");
  });

  test("without a category, an option entry is read as the expanded name it is not", () => {

    // The trap on the composition path, worth stating because it fails quietly: omitting the category means whatever `option` carries IS the expanded name, and a
    // catalog entry's name is the bare option name rather than the expanded one. Supply the category, or expand first.
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions: ["Enable.Audio.Volume=50"], option: volumeOption })], [],
      "a bare \"Volume\" addresses nothing - the catalog names this option \"Audio.Volume\"");
  });

  test("duplicate entries each yield a record - precedence is resolveScope's question, not this one", () => {

    const configuredOptions = [ "Disable.Motion.Detect", "Enable.Motion.Detect" ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Motion.Detect" })], [

      { enabled: false, id: "" },
      { enabled: true, id: "" }
    ], "both entries the user wrote are reported; the first-write-wins rule belongs to the lookup index");
  });
});

/* The entry grammar's one writer, exported so a consumer composing an entry of its own spells it the way the engine does. What it composes is what the readers read
 * back, which is the pairing the rows below hold fixed.
 */
describe("FeatureOptions - composeEntry", () => {

  test("composes the canonical action, the option, an optional scope, and a value behind the payload delimiter", () => {

    assert.equal(composeEntry({ enabled: true, option: "Audio.Volume", value: "50" }), "Enable.Audio.Volume=50", "a global value");
    assert.equal(composeEntry({ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "50" }), "Enable.Audio.Volume.Kitchen=50", "a scoped value");
    assert.equal(composeEntry({ enabled: false, option: "Motion.Detect" }), "Disable.Motion.Detect", "a global disable carries no payload");
    assert.equal(composeEntry({ enabled: false, id: "ABC123", option: "Motion.Detect" }), "Disable.Motion.Detect.ABC123", "and neither does a scoped one");
  });

  test("an empty scope is the global address, and the option keeps the casing it was handed", () => {

    assert.equal(composeEntry({ enabled: true, id: "", option: "motion.DETECT" }), "Enable.motion.DETECT", "an empty id names no scope");
  });

  test("trims the value, and composes an empty one as the bare delimiter", () => {

    assert.equal(composeEntry({ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "  50 " }), "Enable.Audio.Volume.Kitchen=50",
      "edge whitespace is outside the canonical value domain");
    assert.equal(composeEntry({ enabled: true, option: "Motion.Zones", value: "" }), "Enable.Motion.Zones=", "an empty value is the bare delimiter");
  });

  test("what it composes, the enumerator reads back as the parts it was handed", () => {

    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const configuredOptions = [ composeEntry({ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "St. Cecilia's Mix" }),
      composeEntry({ enabled: false, id: "ABC123", option: "Motion.Detect" }) ];

    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Audio.Volume" })],
      [{ enabled: true, id: "Kitchen", value: "St. Cecilia's Mix" }]);
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Motion.Detect" })], [{ enabled: false, id: "ABC123" }]);
  });
});

/* The address reader for a caller holding an entry rather than an option. It shares the grammar and the arbitration every other reader uses, and it reads only
 * addresses: an entry carrying a value, behind the delimiter or in the legacy dot form, is the value reading's to report, so it answers nothing here.
 */
describe("FeatureOptions - decodeEntryAddress", () => {

  const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);

  test("reads a global and a scoped address, the option lowered and the scope in the casing the entry carried", () => {

    assert.deepEqual(decodeEntryAddress(catalog, "Enable.Motion.Detect"), { enabled: true, id: "", option: "motion.detect" });
    assert.deepEqual(decodeEntryAddress(catalog, "Disable.Motion.Detect.AbC123"), { enabled: false, id: "AbC123", option: "motion.detect" });
    assert.deepEqual(decodeEntryAddress(catalog, "ENABLE.motion.DETECT.Dev1"), { enabled: true, id: "Dev1", option: "motion.detect" },
      "the action and the option fold case, and the scope keeps what the user typed");
  });

  test("an address that is itself a declared option is that option, never a shorter one at a scope", () => {

    assert.deepEqual(decodeEntryAddress(catalog, "Enable.Audio.Mute"), { enabled: true, id: "", option: "audio.mute" },
      "the catalog declares Audio.Mute, so the address is that option rather than Audio at a scope named Mute");
    assert.deepEqual(decodeEntryAddress(catalog, "Enable.Audio"), { enabled: true, id: "", option: "audio" }, "while Audio alone is the category's own option");
  });

  test("a bare enable of a value option is an address like any other", () => {

    assert.deepEqual(decodeEntryAddress(catalog, "Enable.Audio.Volume"), { enabled: true, id: "", option: "audio.volume" });
  });

  test("an entry carrying a value, behind the delimiter or in the legacy dot form, answers undefined", () => {

    for(const entry of [ "Enable.Audio.Volume=50", "Enable.Audio.Volume.Kitchen=60", "Enable.Motion.Detect=on", "Enable.Audio.Volume.50",
      "Enable.Audio.Volume.Kitchen.60", "Enable.Audio.Volume. " ]) {

      assert.equal(decodeEntryAddress(catalog, entry), undefined, "a value entry's meaning is its value reading: " + JSON.stringify(entry));
    }
  });

  test("a non-canonical entry, or one addressing no option the catalog declares, answers undefined", () => {

    for(const entry of [ "", "Motion.Detect", "Toggle.Motion.Detect", "Enable", "Enable.Nobody.Declares.This", "Enable.Motion.Detect.a.b" ]) {

      assert.equal(decodeEntryAddress(catalog, entry), undefined, "nothing to address: " + JSON.stringify(entry));
    }
  });
});

/* The scope walk is the enumeration's other axis: the per-option walk asks what one option says everywhere, this one asks what one identity has configured across
 * the whole catalog. What the rows below prove is that the two read the SAME grammar - the same case folding, the same casing handed back, the same arbitration
 * over which option a key belongs to, and above all the same rule about which of an entry's readings count - because the sweep a consumer runs through this walk
 * and the scope transforms beside it have to agree with that sweep entry for entry.
 */
describe("FeatureOptions - enumerateScopeEntries", () => {

  const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
  const STREAM_CHOICES = [ { label: "High", value: "High" }, { label: "Medium", value: "Medium" }, { label: "Low", value: "Low" } ];

  test("yields every option configured at the identity, in the array's own order, folding case on the match alone", () => {

    const configuredOptions = [ "Enable.Motion.Detect", "Disable.Motion.Detect.ABC123", "Enable.Audio.Volume.abc123=75", "Enable.Audio.Mute.Other" ];

    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions, id: "abc123" })], [

      { enabled: false, id: "ABC123", option: "Motion.Detect" },
      { enabled: true, id: "abc123", option: "Audio.Volume", value: "75" }
    ], "both entries at the identity, each in the casing it was written in, with the global entry and the other identity's entry skipped");
  });

  test("the legacy id-and-value form reads exactly as its canonical spelling does", () => {

    const legacy = [...enumerateScopeEntries({ catalog, configuredOptions: ["Enable.Audio.Volume.Kitchen.50"], id: "kitchen" })];

    assert.deepEqual(legacy, [{ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "50" }], "the legacy tail decodes to the identity and the value behind it");
    assert.deepEqual(legacy, [...enumerateScopeEntries({ catalog, configuredOptions: ["Enable.Audio.Volume.Kitchen=50"], id: "kitchen" })],
      "and the canonical spelling of the same configuration yields the identical record");
  });

  test("an entry whose trailing segment reads as a global value is at no identity, so no walk reports it", () => {

    // `Enable.Audio.Volume.ABC` reads as that option's global value here, exactly as the per-option enumeration reads it, so a walk of the identity ABC has nothing
    // to report.
    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions: ["Enable.Audio.Volume.ABC"], id: "ABC" })], [],
      "the segment is the option's value rather than an identity the user configured");
  });

  test("a segment the option's own choices claim as a value addresses no identity at all", () => {

    const choiceCategories: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];
    const choiceOptions: Record<string, FeatureOptionEntry[]> = {

      Video: [{ choices: STREAM_CHOICES, default: false, defaultValue: "Medium", description: "Stream quality selection.", name: "Stream" }]
    };
    const choiceCatalog = buildCatalogIndex(choiceCategories, choiceOptions);
    const configuredOptions = ["Enable.Video.Stream.High"];

    assert.deepEqual([...enumerateScopeEntries({ catalog: choiceCatalog, configuredOptions, id: "High" })], [],
      "the declaration settles the segment as the value, so the entry carrying the mark has no identity reading to report");
    assert.deepEqual([...enumerateScopeEntries({ catalog: choiceCatalog, configuredOptions, id: "Medium" })], [],
      "and it reports nothing at any other identity either");
  });

  test("a key the catalog claims as an option in its own right is that option's entry rather than an identity of a shorter name", () => {

    const collideCategories: FeatureCategoryEntry[] = [{ description: "Video Options", name: "Video" }];
    const collideOptions: Record<string, FeatureOptionEntry[]> = {

      Video: [ { choices: STREAM_CHOICES, default: false, defaultValue: "Medium", description: "Stream quality selection.", name: "Stream" },
        { default: false, description: "The boolean option whose name a declared member also spells.", name: "Stream.High" } ]
    };

    assert.deepEqual([...enumerateScopeEntries({ catalog: buildCatalogIndex(collideCategories, collideOptions), configuredOptions: ["Enable.Video.Stream.High"],
      id: "High" })], [], "the arbitration assigns the key to Video.Stream.High outright, so nothing is configured at an identity named High");
    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions: ["Enable.Nothing.Declared.ABC123"], id: "ABC123" })], [],
      "and an entry of an option the catalog does not declare claims no key at all");
  });

  test("an empty identifier and a dotted one each address nothing", () => {

    const configuredOptions = [ "Enable.Motion.Detect", "Enable.Audio.Volume=50", "Enable.Audio.Mute" ];

    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions, id: "" })], [],
      "the global level is addressed one option at a time, never as the empty identity - a consumer's unset variable must not walk the whole configuration");
    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions: ["Enable.Motion.Detect.a.b"], id: "a.b" })], [],
      "and an identifier the address grammar has no spelling for matches nothing rather than throwing");
  });

  test("a string the entry grammar does not claim, and a tail of a single segment, each address nothing", () => {

    // What reaches the walk with no address to decode: a string the parser accounts for not at all, and a one-segment tail, which is an option's own global
    // address where the catalog declares it and nothing whatsoever where it does not.
    assert.deepEqual([...enumerateScopeEntries({ catalog, configuredOptions: [ "NotAnEntry", "Maybe.Motion.Detect.ABC123", "Enable.Something" ],
      id: "ABC123" })], [], "a malformed string and an unknown action are not entries at all, and a bare tail names no identity");
  });

  test("a list option's scoped empty selection yields the empty value it stores", () => {

    const listCategories: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];
    const listOptions: Record<string, FeatureOptionEntry[]> = {

      Motion: [{ default: false, defaultValue: "face,person", description: "Smart detection types.", multiple: true, name: "SmartDetect" }]
    };

    assert.deepEqual([...enumerateScopeEntries({ catalog: buildCatalogIndex(listCategories, listOptions),
      configuredOptions: ["Enable.Motion.SmartDetect.ABC="], id: "abc" })], [{ enabled: true, id: "ABC", option: "Motion.SmartDetect", value: "" }],
    "\"on, with nothing selected\" is a state the list can be in, and it reads back at the identity as one");
  });

  test("a tail the arbitration assigns to a longer declared option is that option's entry at the identity its last segment names", () => {

    /* The shape a catalog produces when one option's expanded name extends a value option's. The composer spells the boolean's scoped entry as its own name plus
     * one identifier, which is exactly what this tail is, so the entry is Network.Mtu.Override.Abc at "Def". The same tail also spells the legacy id-and-value
     * pair Network.Mtu at "Override" carrying "Abc.Def", and the declared option's reading is the one the engine takes, so nothing reads at Override at all. The
     * scope verbs follow that reading: a move from Def carries the boolean to the destination, while a move or a clear at Override finds nothing to do.
     */
    const mtuCategories: FeatureCategoryEntry[] = [{ description: "Network Options", name: "Network" }];
    const mtuOptions: Record<string, FeatureOptionEntry[]> = {

      Network: [ { default: false, defaultValue: "1500", description: "Override MTU size.", name: "Mtu" },
        { default: false, description: "A boolean option whose name extends the value option's.", name: "Mtu.Override.Abc" } ]
    };
    const mtuCatalog = buildCatalogIndex(mtuCategories, mtuOptions);
    const configuredOptions = ["Enable.Network.Mtu.Override.Abc.Def"];

    assert.deepEqual([...enumerateScopeEntries({ catalog: mtuCatalog, configuredOptions, id: "def" })],
      [{ enabled: true, id: "Def", option: "Network.Mtu.Override.Abc" }], "the raw tail is the longer option at the identity its last segment names");
    assert.deepEqual([...enumerateScopeEntries({ catalog: mtuCatalog, configuredOptions, id: "override" })], [],
      "and the value option whose name that one extends has nothing configured at the identity ahead of the rest");

    assert.deepEqual(applyMoveScope({ args: { from: "Def", to: "B" }, catalog: mtuCatalog, configuredOptions }), ["Enable.Network.Mtu.Override.Abc.B"],
      "a move from the identity the entry reads at carries the boolean to the destination in its own spelling");
    assert.equal(applyMoveScope({ args: { from: "Override", to: "B" }, catalog: mtuCatalog, configuredOptions }), configuredOptions,
      "a move from an identity the entry says nothing at answers the input reference");
    assert.equal(applyClearScope({ args: { id: "Override" }, catalog: mtuCatalog, configuredOptions }), configuredOptions,
      "and a clear there leaves the entry exactly as the user wrote it");
  });
});

/* The two-snapshot question the enumerators above cannot answer on their own: what left a list between one configuration and the next. The rows drive a
 * dedicated catalog rather than the shared one, because the shared fixture declares no list option at all, let alone one configured at two scopes at once, and
 * every distinction this function draws - free-form against checkbox group, membership against counting, first entry against a later duplicate - needs a
 * catalog that can express it.
 */
describe("FeatureOptions - removedListEntries", () => {

  const LIST_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Plate Options", name: "Plates" }];

  // Three shapes in declaration order: a free-form list valid at two scopes, a checkbox group over a fixed domain, and a value option that stores a single
  // value. The order matters to the rows below - records come back in the catalog's own declaration order, so Manual precedes Tiers whatever order a
  // configuration happens to list them in.
  const LIST_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Plates: [

      { default: false, defaultValue: "", description: "Addresses managed by hand.", multiple: true, name: "Manual", scopes: [ "device", "global" ] },
      { choices: [ { label: "High", value: "High" }, { label: "Low", value: "Low" } ], default: false, defaultValue: "", description: "Tiers watched.",
        multiple: true, name: "Tiers" },
      { default: false, defaultValue: 50, description: "Reader confidence threshold.", name: "Confidence" }
    ]
  };

  const catalog = buildCatalogIndex(LIST_CATEGORIES, LIST_OPTIONS);

  const ROWS: { after: string[]; before: string[]; description: string; expected: RemovedListEntry[] }[] = [

    {

      after: ["Enable.Plates.Manual=a"],
      before: ["Enable.Plates.Manual=a,b"],
      description: "one entry removed from a global list is reported on its own",
      expected: [{ entries: ["b"], id: "", option: "Plates.Manual" }]
    },
    {

      after: ["Enable.Plates.Manual=c"],
      before: ["Enable.Plates.Manual=a,b,c,d"],
      description: "several entries removed at once come back in one record, in the list's own order",
      expected: [{ entries: [ "a", "b", "d" ], id: "", option: "Plates.Manual" }]
    },
    {

      after: ["Enable.Plates.Manual=a,b"],
      before: ["Enable.Plates.Manual=a"],
      description: "an entry added and none removed contributes no record",
      expected: []
    },
    {

      after: ["Enable.Plates.Manual=c,a,b"],
      before: ["Enable.Plates.Manual=a,b,c"],
      description: "a reorder with the same members contributes no record",
      expected: []
    },
    {

      after: [],
      before: ["Enable.Plates.Manual=a,b"],
      description: "a list that vanished between the snapshots reports every entry it held",
      expected: [{ entries: [ "a", "b" ], id: "", option: "Plates.Manual" }]
    },
    {

      after: ["Enable.Plates.Manual"],
      before: ["Enable.Plates.Manual=a,b"],
      description: "a global entry left enabled but carrying no value at all decodes to an empty list, so every entry the list held before is reported removed",
      expected: [{ entries: [ "a", "b" ], id: "", option: "Plates.Manual" }]
    },
    {

      after: [ "Enable.Plates.Manual.dev1=x", "Enable.Plates.Manual=a" ],
      before: [ "Enable.Plates.Manual.dev1=x,y", "Enable.Plates.Manual=a,b" ],
      description: "one option losing entries at two scopes reports one record per scope, ordered as the before snapshot first names them",
      expected: [ { entries: ["y"], id: "dev1", option: "Plates.Manual" }, { entries: ["b"], id: "", option: "Plates.Manual" } ]
    },
    {

      after: ["Enable.Plates.Confidence=70"],
      before: ["Enable.Plates.Confidence=50"],
      description: "a value option that is not a list contributes no record however its value moved",
      expected: []
    },
    {

      after: ["Enable.Plates.Tiers=High"],
      before: ["Enable.Plates.Tiers=High,Low"],
      description: "a checkbox group losing a member reads exactly as a free-form list does",
      expected: [{ entries: ["Low"], id: "", option: "Plates.Tiers" }]
    },
    {

      after: ["Enable.Plates.Manual=a,b"],
      before: ["Enable.Plates.Manual= a , b "],
      description: "incidental whitespace around a stored entry matches its trimmed counterpart and is not reported removed",
      expected: []
    },
    {

      after: [ "Enable.Plates.Tiers=High", "Enable.Plates.Manual=a" ],
      before: [ "Enable.Plates.Tiers=High,Low", "Enable.Plates.Manual=a,b" ],
      description: "two options losing an entry each come back in the catalog's declaration order, not the configuration's",
      expected: [ { entries: ["b"], id: "", option: "Plates.Manual" }, { entries: ["Low"], id: "", option: "Plates.Tiers" } ]
    },
    {

      after: ["Enable.Plates.Manual=a"],
      before: [ "Enable.Plates.Manual=a,b", "Enable.Plates.Manual=c,d" ],
      description: "a scope addressed twice answers from its first entry alone, so the later duplicate contributes nothing",
      expected: [{ entries: ["b"], id: "", option: "Plates.Manual" }]
    },
    {

      after: ["Enable.Plates.Manual=a"],
      before: ["Enable.Plates.Manual=a,a,b"],
      description: "a duplicated entry that still survives once is not reported removed, which a counting difference would get wrong",
      expected: [{ entries: ["b"], id: "", option: "Plates.Manual" }]
    },
    {

      after: [],
      before: ["Enable.Plates.Manual=a,a"],
      description: "a duplicated entry with nothing surviving is reported once per occurrence, in the before list's order",
      expected: [{ entries: [ "a", "a" ], id: "", option: "Plates.Manual" }]
    }
  ];

  for(const { after, before, description, expected } of ROWS) {

    test(description, () => {

      assert.deepEqual(removedListEntries({ after, before, catalog }), expected, description);
    });
  }
});

// The class twins hold the state the pure transforms only compute over, so what these rows add is the part the functions cannot show: the lookup index is
// rebuilt behind a change, the configured-options reference is preserved through a no-op, and the boolean a move answers is the one a caller writes out on.
describe("FeatureOptions - scope operations (clearScope, moveScope)", () => {

  test("clearScope forgets the identity's whole configuration and rebuilds the lookup index", () => {

    const fo = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), [ "Disable.Motion.Detect.ABC123", "Enable.Audio.Volume.ABC123=75" ]);

    fo.clearScope({ id: "abc123" });

    assert.equal(fo.test("Motion.Detect", "ABC123"), true, "the option resolves to its catalog default once the identity's entry is gone");
    assert.equal(fo.exists("Motion.Detect", "ABC123"), false, "and the rebuilt index no longer carries an entry for it");
    assert.deepEqual(fo.configuredOptions, [], "with nothing of that identity left in the array");
  });

  test("a clearScope that finds nothing leaves the configured-options reference untouched", () => {

    const fo = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), ["Enable.Motion.Detect"]);
    const before = fo.configuredOptions;

    fo.clearScope({ id: "nobody" });

    assert.equal(fo.configuredOptions, before, "callers holding a snapshot see a stable identity for unchanged state");
  });

  test("moveScope reports the change, and the index resolves every form at the destination", () => {

    const fo = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), [ "Enable.Audio.Volume.A=75", "Disable.Motion.Detect.A" ]);

    assert.equal(fo.moveScope({ from: "A", to: "B" }), true, "the configuration changed, which is what a caller writes out on");
    assert.equal(fo.scope("Audio.Volume", "B"), "device", "the destination resolves the moved entry");
    assert.equal(fo.value("Audio.Volume", "B"), "75", "carrying the value it moved with");
    assert.equal(fo.test("Motion.Detect", "B"), false, "and the disable moved as a disable");
    assert.equal(fo.scope("Audio.Volume", "A"), "none", "while the source resolves to the catalog default again");
  });

  test("moveScope answers false, and changes nothing, for a same-identity move and for a source carrying nothing", () => {

    const fo = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), ["Enable.Audio.Volume.A=75"]);
    const before = fo.configuredOptions;

    assert.equal(fo.moveScope({ from: "a", to: "A" }), false, "a save whose identity did not change has nothing to write out");
    assert.equal(fo.configuredOptions, before, "and the array is left exactly as it was");
    assert.equal(fo.moveScope({ from: "Nobody", to: "B" }), false, "an identity with nothing configured has nothing to move");
    assert.equal(fo.configuredOptions, before, "and the array is left exactly as it was there too");
  });

  test("a source whose every option the destination outranks still reports the change, because its entries are gone", () => {

    const fo = new FeatureOptions(CATEGORIES, structuredClone(OPTIONS), [ "Disable.Motion.Detect.A", "Enable.Motion.Detect.B" ]);

    assert.equal(fo.moveScope({ from: "A", to: "B" }), true, "a source entry the destination outranked is forgotten, and that is a change the caller writes out");
    assert.deepEqual(fo.configuredOptions, ["Enable.Motion.Detect.B"], "the destination keeps the entry it had, and the source's is gone");
  });
});

/* One question settles every scoped address the engine handles: does this key name a scope of this option, or does it name a different option outright? The rows
 * below put that question to every side of it - the composer that builds an address, the writers that refuse one they cannot assign, and the readers that
 * pass over one belonging elsewhere - because any two of them answering differently is the state the arbitration exists to rule out.
 */
describe("FeatureOptions - scope addressing", () => {

  // A catalog whose shorter option name prefixes a longer one, which is the shape a plugin lands on whenever it hangs a sub-option off a parent toggle. Neither
  // entry declares scopes, so every level is reachable and what the rows exercise is the arbitration itself rather than a scope restriction standing in for it.
  const COLLIDING_CATEGORIES: FeatureCategoryEntry[] = [{ description: "Motion Options", name: "Motion" }];

  const COLLIDING_OPTIONS: Record<string, FeatureOptionEntry[]> = {

    Motion: [

      { default: true, description: "Enable motion detection.", name: "Detect" },
      { default: false, description: "Detection sensitivity.", name: "Detect.Sensitivity" }
    ]
  };

  const COLLISION_REFUSAL = /"Sensitivity" cannot address a scope of "Motion\.Detect", because "Motion\.Detect\.Sensitivity" is a feature option in its own right/;

  describe("isValidScopeId", () => {

    test("answers the identifier rule: non-empty, and carrying neither a period nor an equals sign", () => {

      assert.equal(isValidScopeId("home-263d11d4"), true, "a dash-joined hex identifier");
      assert.equal(isValidScopeId("27"), true, "a bare device number");
      assert.equal(isValidScopeId(""), false, "an empty string names no scope at all");
      assert.equal(isValidScopeId("home.263d11d4"), false, "a period separates address segments");
      assert.equal(isValidScopeId("a=b"), false, "the first equals sign ends the address");
    });

    test("answers false for every part the composer turns away, and accepts the pair it composes", () => {

      // The screen a consumer runs and the throw the composer raises have to read the same string the same way, or a plugin that screens first still meets the
      // throw it screened to avoid. Every part the composer's own rows reject is asserted here against the predicate directly.
      for(const part of [ "home.263d11d4", "2.7", "a=b", "" ]) {

        assert.equal(isValidScopeId(part), false, "the composer rejects \"" + part + "\", so the screen must too");
      }

      assert.equal(isValidScopeId("home-263d11d4") && isValidScopeId("27"), true, "the pair the composer accepts passes the screen");
      assert.doesNotThrow(() => composeScopeId("home-263d11d4", "27"), "a pair the screen accepts composes without throwing");
    });
  });

  describe("scopeSafeId", () => {

    test("replaces each reserved character wherever it appears", () => {

      assert.equal(scopeSafeId("home.263d"), "home-263d", "a period is what the address grammar reads as its own segment separator");
      assert.equal(scopeSafeId("a=b.c"), "a-b-c", "an equals sign ends an address, so both reserved characters are replaced");
      assert.equal(scopeSafeId("a..b==c"), "a--b--c", "every occurrence is replaced, not merely the first of each");
    });

    test("passes an already-usable identifier through unchanged, and cannot invent one from empty", () => {

      // Answering an already-usable identifier byte-identical is what lets a plugin adopt the repair without moving a single address its users have configured.
      assert.equal(scopeSafeId("home-263d11d4"), "home-263d11d4", "an identifier the rule already accepts is answered character for character");
      assert.equal(scopeSafeId(""), "", "no substitution can invent an identifier from an empty string");
      assert.equal(isValidScopeId(scopeSafeId("")), false, "so the predicate stays the usability check after the repair, rather than being made redundant by it");
    });

    test("a sanitized identifier satisfies the predicate and composes", () => {

      // The repair and the rule it repairs against read one statement of the reserved set, so anything the repair answers has to pass the screen. A repair that
      // left a reserved character behind would fail here, and would compose nothing at all below - the composer throws rather than answering a value.
      for(const input of [ "home.263d", "a=b.c", "...=" ]) {

        assert.equal(isValidScopeId(scopeSafeId(input)), true, "the repair of \"" + input + "\" has to satisfy the screen");
      }

      assert.equal(composeScopeId(scopeSafeId("home.263d"), "27"), "home-263d-27", "the repaired part leads, then the device, joined by the composer's own separator");
    });
  });

  describe("composeScopeId", () => {

    test("joins a controller and a device into the identifier a hand-rolled join composes byte for byte", () => {

      // The literal a consuming plugin already composes by hand for a hub-scoped device. The composer has to answer with exactly this string, or adopting it
      // re-scopes every option that plugin's users have configured.
      assert.equal(composeScopeId("home-263d11d4", "27"), "home-263d11d4-27");
    });

    test("refuses either part when it cannot serve as an identifier segment, naming the part it turned away", () => {

      assert.throws(() => composeScopeId("home.263d11d4", "27"), /controller part "home\.263d11d4"/);
      assert.throws(() => composeScopeId("home-263d11d4", "2.7"), /device part "2\.7"/);
      assert.throws(() => composeScopeId("home-263d11d4", "a=b"), /device part "a=b"/);
      assert.throws(() => composeScopeId("", "27"), /controller part ""/);
    });

    test("names the controller when neither part is usable, the order the parts take in the composed value", () => {

      // Both parts are unusable here, so the row asserts which one the single message names. A composer that checked the device first would answer with the device
      // part instead, which is the reading this rules out.
      assert.throws(() => composeScopeId("", "a=b"), /controller part ""/);
    });
  });

  test("a composed identifier round-trips through the writer, the resolver, and the enumerator alike", () => {

    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const id = composeScopeId("home-263d11d4", "27");
    const configuredOptions = applySetOption({ args: { enabled: true, id, option: "Motion.Detect" }, catalog, configuredOptions: [] });

    assert.deepEqual(configuredOptions, ["Enable.Motion.Detect.home-263d11d4-27"]);
    assert.equal(resolveScope({ catalog, configIndex: buildConfigIndex(catalog, configuredOptions), device: id, option: "Motion.Detect" }).scope, "device");
    assert.deepEqual([...enumerateConfiguredEntries({ catalog, configuredOptions, option: "Motion.Detect" })], [{ enabled: true, id }],
      "the enumerator reports the same address the writer composed and the resolver matched");
  });

  test("a present id carrying a reserved character is refused by both writers", () => {

    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const configuredOptions = ["Enable.Motion.Detect"];
    const dotted = /"foo\.bar" cannot address a scope of "Motion\.Detect", because a scope identifier must be a non-empty string/;
    const delimited = /"a=b" cannot address a scope of "Motion\.Detect", because a scope identifier must be a non-empty string/;

    assert.throws(() => applySetOption({ args: { enabled: true, id: "foo.bar", option: "Motion.Detect" }, catalog, configuredOptions }), dotted);
    assert.throws(() => applySetOption({ args: { enabled: true, id: "a=b", option: "Motion.Detect" }, catalog, configuredOptions }), delimited);
    assert.throws(() => applyClearOption({ args: { id: "foo.bar", option: "Motion.Detect" }, catalog, configuredOptions }), dotted);
    assert.throws(() => applyClearOption({ args: { id: "a=b", option: "Motion.Detect" }, catalog, configuredOptions }), delimited);
    assert.deepEqual(configuredOptions, ["Enable.Motion.Detect"], "a refused write leaves the array it was handed exactly as it found it");
  });

  test("a write whose id composes another catalog option's own address is refused, and that option's entry survives", () => {

    const catalog = buildCatalogIndex(COLLIDING_CATEGORIES, COLLIDING_OPTIONS);
    const configuredOptions = ["Enable.Motion.Detect.Sensitivity"];

    assert.throws(() => applySetOption({ args: { enabled: false, id: "Sensitivity", option: "Motion.Detect" }, catalog, configuredOptions }), COLLISION_REFUSAL);
    assert.deepEqual(configuredOptions, ["Enable.Motion.Detect.Sensitivity"], "the longer option's own global entry is untouched");
  });

  test("a clear whose id composes another catalog option's own address is refused rather than deleting that option's entry", () => {

    // The data-loss shape this rules out: taken literally, clearing "Motion.Detect at a scope named Sensitivity" filters out the entry that IS the
    // Motion.Detect.Sensitivity option, so a gesture aimed at one option erases another one's setting with nothing on screen to show for it.
    const catalog = buildCatalogIndex(COLLIDING_CATEGORIES, COLLIDING_OPTIONS);
    const configuredOptions = ["Enable.Motion.Detect.Sensitivity"];

    assert.throws(() => applyClearOption({ args: { id: "Sensitivity", option: "Motion.Detect" }, catalog, configuredOptions }), COLLISION_REFUSAL);
    assert.deepEqual(configuredOptions, ["Enable.Motion.Detect.Sensitivity"], "the entry the clear would have deleted is still there");
  });

  test("a key the catalog claims for another option is not readable as a scope of the shorter one", () => {

    const catalog = buildCatalogIndex(COLLIDING_CATEGORIES, COLLIDING_OPTIONS);
    const configIndex = buildConfigIndex(catalog, ["Enable.Motion.Detect.Sensitivity"]);

    assert.equal(resolveScope({ catalog, configIndex, device: "Sensitivity", option: "Motion.Detect" }).scope, "none",
      "the device lookup passes over a key belonging to the longer option, and the walk lands on the catalog default");
    assert.equal(resolveScope({ catalog, configIndex, option: "Motion.Detect.Sensitivity" }).scope, "global", "the entry is the longer option's global setting");
    assert.equal(optionExists({ catalog, configIndex, id: "Sensitivity", option: "Motion.Detect" }), false, "the existence probe agrees with the resolver");
    assert.equal(optionExists({ catalog, configIndex, option: "Motion.Detect.Sensitivity" }), true, "while the longer option reads configured at global scope");
  });

  test("the controller lookup arbitrates on the same terms the device lookup does", () => {

    const catalog = buildCatalogIndex(COLLIDING_CATEGORIES, COLLIDING_OPTIONS);
    const configIndex = buildConfigIndex(catalog, ["Enable.Motion.Detect.Sensitivity"]);

    assert.equal(resolveScope({ catalog, configIndex, controller: "Sensitivity", option: "Motion.Detect" }).scope, "none",
      "a controller id spelling the longer option's trailing segment reads no differently than a device id does");
  });

  test("an ordinary id under the colliding catalog writes, resolves, and clears for both options", () => {

    // The control an over-broad check fails: the catalog shape that makes the collision expressible is common and deliberate, so every ordinary device id under
    // it has to keep working for the parent option and the child alike.
    const catalog = buildCatalogIndex(COLLIDING_CATEGORIES, COLLIDING_OPTIONS);

    for(const option of [ "Motion.Detect", "Motion.Detect.Sensitivity" ]) {

      const written = applySetOption({ args: { enabled: true, id: "dev1", option }, catalog, configuredOptions: [] });
      const configIndex = buildConfigIndex(catalog, written);

      assert.deepEqual(written, ["Enable." + option + ".dev1"], option + " writes its scoped entry");
      assert.equal(resolveScope({ catalog, configIndex, device: "dev1", option }).scope, "device", option + " resolves at device scope");
      assert.equal(optionExists({ catalog, configIndex, id: "dev1", option }), true, option + " reads as configured there");
      assert.deepEqual(applyClearOption({ args: { id: "dev1", option }, catalog, configuredOptions: written }), [], option + " clears cleanly");
    }
  });

  test("an entry left behind by an option the catalog no longer declares still resolves at its scope", () => {

    // Written as a raw entry rather than through the writer, because what this asserts is a configuration that outlived its option: nothing in the catalog claims
    // the key, so the arbitration has nothing to assign it elsewhere and the read lands exactly where it always did.
    const catalog = buildCatalogIndex(CATEGORIES, OPTIONS);
    const configIndex = buildConfigIndex(catalog, ["Enable.Retired.Feature.dev1"]);
    const resolved = resolveScope({ catalog, configIndex, device: "dev1", option: "Retired.Feature" });

    assert.equal(resolved.scope, "device", "a stale option's scoped entry resolves as it always has");
    assert.equal(resolved.enabled, true);
    assert.equal(optionExists({ catalog, configIndex, id: "dev1", option: "Retired.Feature" }), true, "and the existence probe reads it too");
  });
});
