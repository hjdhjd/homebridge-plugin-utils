/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * webUi-featureOptions/selectors.mjs: Memoized pure derivations over the feature options state.
 */
"use strict";

import { EMPTY_CATALOG, controllerNoticeCopy } from "./state.mjs";
import { buildConfigIndex, expandOption, isDependencyMet, isValidChoice, isValueOption, resolveScope, resolveValueDefault, resolveValueList,
  selectValues } from "../featureOptions.js";
import { memoize } from "./store.mjs";

/**
 * Memoized pure derivations over the feature options state.
 *
 * Every selector here reads from {@link FeatureOptionsState} (the shape defined in `webUi-featureOptions/state.mjs`) and returns a derived value. Selectors are
 * the read side of the unidirectional data flow - views and effects consume them, dispatches do not. Each selector is memoized via {@link memoize} on its specific
 * dependency slices, so a state transition that does not touch a selector's inputs returns a cached result in O(1).
 *
 * Composition: selectors that build on other selectors call them through their memoized exports. {@link projection} calls {@link configIndex} and
 * {@link selectedDevice}; each of those is independently cached. A dispatch that only changes `state.filter` re-runs `projection` (cache miss) but the inner
 * `configIndex` and `selectedDevice` calls hit their caches and return without recomputation.
 *
 * Reference-equality everywhere: the reducer's structural-sharing contract guarantees that unchanged slices retain their reference across dispatches. Selectors
 * compare slice references via `===`, which is the right grain for typical state mutations - a `scope:changed` dispatch produces a new `state.scope` reference but
 * leaves `state.catalog` and `state.configuredOptions` unchanged, so any selector depending only on the latter pair hits its cache.
 *
 * @module
 */

/**
 * Report whether the store has loaded its model. Pure helper - one-line identity read, not memoized.
 *
 * The catalog leaves {@link EMPTY_CATALOG} in exactly one transition, `model:loaded`, so catalog identity answers the question for the store's whole life. Status
 * cannot answer it from either end: its `connection-error` variant occurs on both sides of a load, and a bail that resolves the page without dispatching anything
 * leaves it at `loading` for good. Consumers that need the page state - a loading placeholder, an error card - read `status`; consumers that need to know whether
 * the model's data has arrived read this.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {boolean} True once a model:loaded has installed a real catalog, false for the entire phase before it.
 */
export const modelLoaded = (state) => {

  return state.catalog !== EMPTY_CATALOG;
};

/**
 * Report whether option edits are being held. Pure helper - one-line tag read, not memoized.
 *
 * A coordinated configuration write holds the store while it runs, and the reducer refuses every option mutation for that duration - so a control that could
 * dispatch one has nothing to dispatch, and rendering it live would invite a gesture the store answers with silence. Every surface carrying such a control asks
 * this one question, which is what keeps the config table and the reset controls outside it from disagreeing about whether an edit is possible.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {boolean} True while a coordinated configuration write holds the store, false otherwise.
 */
export const editsHeld = (state) => {

  return state.write.kind === "committing";
};

/**
 * Report whether an option edit is outstanding against the host. Pure helper - one-line read of the two facts that answer it, not memoized.
 *
 * Two situations count and they are the same question asked a moment apart: the store carries an edit the page has not written (configuredOptions has moved off
 * the anchor), or the page is writing one (the write lifecycle is staging). A caller that must act on the configuration as the host holds it - a coordinated
 * write, which has to drain the user's edits before it composes - asks this before it acts, because either situation means the host's copy is about to change.
 *
 * The staging effect's own dirty checks ask the narrower question, and deliberately keep asking it: each of those is deciding whether there is anything to write
 * on this iteration, which an in-flight write does not answer for.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {boolean} True while an edit is unwritten or in flight, false when the store and the host agree.
 */
export const stagingPending = (state) => {

  return (state.configuredOptions !== state.stagedAnchor) || (state.write.kind === "staging");
};

/**
 * Extract the controller serial from the scope tag, or null when no controller is in context. Pure helper - one-line tag read, not memoized.
 *
 * This is the controller's NAVIGATION identity: the serial the plugin's `getControllers` hook put on the sidebar link, which is what names, highlights, and
 * caches the controller as a place in the UI. A consumer that resolves configuration through the scope hierarchy wants {@link scopingControllerId} instead -
 * the serial controller-scope entries are keyed by, which a plugin may legitimately spell differently.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {string | null} The controller serial when the scope is controller-based, null otherwise.
 */
export const selectedControllerId = (state) => {

  switch(state.scope.kind) {

    case "controller":

      return state.scope.controllerId;

    case "device":

      return state.scope.controllerId;

    default:

      return null;
  }
};

/**
 * Extract the device serial from the scope tag, or null when the scope is global or controller-only. Pure helper - one-line tag read, not
 * memoized.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {string | null} The device serial when the scope is device-based, null otherwise.
 */
export const selectedDeviceId = (state) => {

  return (state.scope.kind === "device") ? state.scope.deviceId : null;
};

/**
 * Map a {@link Scope} to a string key that uniquely identifies the view. Pure derivation from the discriminated union - every Scope variant maps to a distinct
 * key and no two variants collide.
 *
 * Used as the SSOT identifier for "which view is this" wherever a view's identity matters across mutations or navigations: the in-memory DOM cache keys its
 * entries by this, and the category-state localStorage projection uses the same key as its context identifier. Sharing one identifier across its consumers
 * means a navigation and a localStorage lookup observe the same notion of "view," and any future code that needs to address a view by id picks up the same
 * convention without inventing a parallel scheme.
 *
 * Format:
 *
 *   - `global` - the global-scope view, single canonical key.
 *   - `controller:<serial>` - a controller's transient between-click view. Distinct per controller; never collides with the global key.
 *   - `device:<controllerSerial>/<deviceSerial>` - a device view under a controller (or under no controller in device-only mode, where the slot is empty). The
 *     compound key encodes the full inheritance lineage so a controller-scope cache invalidation can match every device under that controller by string prefix
 *     in O(N) over the cache without consulting the controller/devices lists.
 *
 * Delimiter contract: the device-key format relies on serial values not containing the `"/"` character, which matches the MAC-derived hex format Homebridge uses
 * for device and controller serials. A serial containing `"/"` would let the prefix match in {@link mountOptionsView}'s scope-aware cache invalidation over-match
 * unrelated entries. If that assumption ever needs to weaken (e.g., a plugin starts surfacing user-chosen serials), encode the components with
 * `encodeURIComponent` at this point before composing the key.
 *
 * @param {import("./state.mjs").Scope} scope - The scope tag.
 * @returns {string} A stable string key identifying the view.
 */
export const scopeCacheKey = (scope) => {

  switch(scope.kind) {

    case "global":

      return "global";

    case "controller":

      return "controller:" + scope.controllerId;

    case "device":

      return "device:" + (scope.controllerId ?? "") + "/" + scope.deviceId;

    default:

      // Exhaustive switch over the Scope DU - this branch is unreachable as long as the DU stays in sync with the cases above. A future variant addition surfaces
      // here as a runtime throw rather than a silent fallthrough that produces a colliding key.
      throw new Error("scopeCacheKey: unknown scope kind.");
  }
};

/**
 * Build the O(1) lookup index from the configured-options array. Memoized on `(catalog, configuredOptions)` so any dispatch that does not touch the configured
 * options returns the cached index without rebuilding.
 *
 * The projection reads it to resolve every option through the scope hierarchy, and the options view's change handler reads it to hand the row transitions for
 * their upstream and existence probes. A gesture therefore reads the index the render pass it follows was drawn from, and the parse-and-build work happens at
 * most once per configured-options mutation rather than again on every click.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {import("../featureOptions.js").ConfigIndex} The lookup index.
 */
export const configIndex = memoize({

  compute: (state) => buildConfigIndex(state.catalog, state.configuredOptions),
  slices: [ (s) => s.catalog, (s) => s.configuredOptions ]
});

/**
 * Resolve the currently-selected device by walking the devices list for the scope's deviceId. Memoized on `(scope, devices)` so any dispatch that does not touch
 * the selection or the devices list returns the cached result.
 *
 * Returns `undefined` for the global view (no device in scope) and for a scope.kind of "controller" (the controller-level view has no concrete device until the
 * user drills in). Consumers that need the device for validator calls pass `undefined` through directly - the validator signatures expect a possibly-undefined
 * device for exactly this case.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {import("./state.mjs").Device | undefined} The selected device, or undefined.
 */
export const selectedDevice = memoize({

  compute: (state) => {

    if(state.scope.kind !== "device") {

      return undefined;
    }

    return state.devices.find((d) => d.serialNumber === state.scope.deviceId);
  },
  slices: [ (s) => s.scope, (s) => s.devices ]
});

/**
 * Resolve the currently-selected controller by walking the controllers list for the scope's controllerId. Memoized on `(catalog, scope, controllers)`.
 *
 * Returns `null` for the global view (no controller in scope), the device-only-mode device view (controllerId is null), when the controller is not found, and
 * for the whole phase before a model loads. That last rule is what keeps a record from being answered out of a list this page has not loaded: a re-entered page
 * starts from the controller list and selection of the page it replaced, so until its own `model:loaded` installs a list it fetched, the record on hand is the
 * replaced page's - which, after a write that re-addressed the controller, is the very record the write replaced. Every read of the record that can come before
 * a model loads goes through here, so this is the one place the rule is stated, and a page that fails before its model loads hands the plugin's connection-error
 * panel no controller. The shared device fetch looks its controller up in the list on its own and needs no such rule, because every caller of it runs on a page
 * whose model has loaded: a sidebar click, which the page offers only once it is revealed, and the selection's refetch, which the coordinator runs only over a
 * loaded model.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {import("./state.mjs").Controller | null} The selected controller, or null.
 */
export const selectedController = memoize({

  compute: (state) => {

    const controllerId = selectedControllerId(state);

    if((controllerId === null) || !modelLoaded(state)) {

      return null;
    }

    return state.controllers.find((c) => c.serialNumber === controllerId) ?? null;
  },
  slices: [ (s) => s.catalog, (s) => s.scope, (s) => s.controllers ]
});

/**
 * Resolve the serial that the in-scope controller's configuration entries are keyed by, or null when no controller is in scope. Memoized on `(catalog, devices,
 * devicesControllerId, scope)` - every input the derivation reads.
 *
 * A plugin may carry two distinct controller identities, and the framework holds both. The NAVIGATION identity is the serial its `getControllers` hook puts on
 * the sidebar link, which {@link selectedControllerId} reads off the scope tag; it has to exist before any connection succeeds, since a controller the page
 * cannot reach still has to appear in the list, so a plugin often names it by something configuration alone supplies, such as the address. It names the
 * controller as a place and keys nothing. The SCOPING identity is the serial its controller-scope entries are keyed by, which the connection is what reveals -
 * the same serial the plugin stamps on the controller's own row in the device list.
 *
 * The row `ui.isController` names IS the controller's identity on this page, and the framework asks the plugin for nothing beyond that declaration: the loaded
 * device list carries the controller-as-device row, `ui.isController` states which row that is, and that row's serialNumber is the answer here. Everything that
 * resolves configuration reads it: the scope walk and the dependency probe in {@link projection}, the controller-page predicate, and the tri-state machine's
 * upstream-override probe. Everything that names or highlights the controller as a place reads the navigation identity, because those consumers are addressing
 * the sidebar rather than the configuration.
 *
 * The device-list guard is what keeps the derivation honest across a navigation: the list is consulted only while it belongs to the controller currently in
 * scope, which `devicesControllerId` answers. In the window where a click has moved the scope but the incoming list has not landed, the list on hand answers
 * for a different controller, so it is not read at all.
 *
 * Null says one thing wherever it appears: there is no row to read, so the controller has no identity here. No controller in scope - the global view,
 * device-only mode, global-only mode - is null, which is also why a page with no controller machinery never reaches `isController` at all; so is the
 * not-landed window above; and so is a list in which no row answers to `isController`. That last case is the whole of it: a controller without a named row has
 * no controller scope on this page, because nothing can write controller-scope entries through a page that has no controller row to present them on. When more
 * than one row answers, the first in list order wins: one controller in scope, one page, one identity.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {string | null} The controller's scoping identity, or null when no controller is in scope.
 */
export const scopingControllerId = memoize({

  compute: (state) => {

    const navigationId = selectedControllerId(state);

    // The loaded list can only answer for the controller it belongs to. With no controller in scope, or in the window where a click has moved the scope but the
    // new list has not landed, there is no row to read and the controller has no identity here yet.
    if((navigationId === null) || (state.devicesControllerId !== navigationId)) {

      return null;
    }

    return state.devices.find((device) => state.catalog.validators.isController(device))?.serialNumber ?? null;
  },
  slices: [ (s) => s.catalog, (s) => s.devices, (s) => s.devicesControllerId, (s) => s.scope ]
});

/**
 * TablePresentation - What the config-table surface shows. Tagged by `kind` because the variants are mutually exclusive answers to one question and each
 * carries exactly what rendering it needs: the empty variant carries the notice text, whichever of the plugin and the framework supplied it, and the other two
 * carry nothing because the DOM they imply is the framework's own.
 *
 * @typedef {{kind: "empty", message: string} | {kind: "error"} | {kind: "options"}} TablePresentation
 */

/**
 * Decide what the config-table surface presents. Memoized on the state fields the decision reads, so a dispatch that moves none of them returns the cached answer.
 *
 * This is the single answer to "what is on the config-table surface right now", and both consumers read it rather than each recovering it from raw state: the
 * options view, which owns the table's DOM, and the search view, whose panel filters that table and therefore has nothing to offer when the table is not what is
 * showing. Deriving it once is what keeps the two from drifting - a surface the options view suppressed while the search panel still advertised counts over it
 * would be the page contradicting itself, and no amount of care at two call sites prevents that as reliably as having one answer.
 *
 * Precedence is the whole of the rule, evaluated top to bottom. A standing `connection-error` wins over everything: that view has taken the frame and owns the message,
 * and the table beneath it would be offering the options of a controller that never confirmed it could be reached. Next comes the notice, which is a
 * per-controller-view presentation rather than a page state, which is why it is derived from the device facts here rather than carried as a status variant an unrelated
 * stage would destroy. Everything else is the ordinary table.
 *
 * The notice is what a settled controller view presents when the controller has no scoping identity. The row `ui.isController` names IS the controller's identity
 * on this page, so a controller whose landed list holds no such row has nothing that controller-scope entries could be keyed by...offering the table there would
 * let a user edit a page the sidebar presents as the controller's while every write lands at global scope. The copy is the plugin's `emptyMessage` where it named
 * the situation for itself, and {@link controllerNoticeCopy} where it did not, which tells the user which of the two situations this is.
 *
 * Each of the gates rules out a way the notice could be shown where it does not belong. The controller-scope gate is what confines it to the
 * view it describes, and it is also why the variant is unreachable in device-only and global-only modes, whose scope is never a controller kind. The
 * `devicesControllerId` match is what keeps it honest across a navigation: a click away from a notice view moves the optimistic scope first, so for the busy window
 * before the new list lands the match fails and the presentation is the ordinary table, exactly as it is today for a click away from any other view. The identity
 * is the gate that decides: a list carrying the named row gives the page a serial its edits key to, so its table stands.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {TablePresentation} What the config-table surface presents.
 */
export const tablePresentation = memoize({

  compute: (state) => {

    if(state.status.kind === "connection-error") {

      return { kind: "error" };
    }

    if((state.scope.kind === "controller") && (state.devicesControllerId === state.scope.controllerId) && (scopingControllerId(state) === null)) {

      return { kind: "empty", message: state.devicesEmptyMessage ?? controllerNoticeCopy({ devicesListed: state.devices.length > 0 }) };
    }

    return { kind: "options" };
  },
  slices: [ (s) => s.catalog, (s) => s.devices, (s) => s.devicesControllerId, (s) => s.devicesEmptyMessage, (s) => s.scope, (s) => s.status ]
});

/**
 * @typedef {Object} ProjectionChoice
 * @property {boolean} [forced] - Present on every member of an option declaring `includes`, and absent on every other option's: whether the option it names
 *           selects this member, so the row shows it ticked and locked whatever this option stores. The named option's selection is read as a plugin reads it,
 *           so a disabled one forces nothing, and one the page does not offer on this device forces as the plugin's own read would.
 * @property {string} [forcedBy] - Present beside `forced`: the name a forced member's title gives the option that decides it, its column's heading where it
 *           heads a column of the including option's own table and the page shows that column, and its expanded name anywhere else.
 * @property {string} label - The text the editor shows for this choice. An unknown member has no label of its own and shows its stored value.
 * @property {boolean} selected - Whether the row's shown value selects this member. For a forced member this is its own state, which a commit stores, rather than
 *           the tick the row shows.
 * @property {boolean} unknown - Whether this member is a stored value the option's current list does not offer, kept so a choice a device stopped reporting stays
 *           visible and editable rather than disappearing on the next write.
 * @property {string} value - The text the configuration stores for this choice.
 */

/**
 * @typedef {Object} ProjectionEntry
 * @property {readonly ProjectionChoice[] | undefined} choices - The option's resolved list with the row's selection marked, or undefined for an option that
 *           declares none - the same absence spelling `value` uses. An inline catalog list resolves to itself; a named source is called for the current controller
 *           and device. The offered members come first in declaration order, then any stored value the list does not carry.
 * @property {string | undefined} defaultText - The default a value-centric option shows and compares a commit against, as `resolveValueDefault` answers it at
 *           this view's identity over the members the row offers: the followed option's selection for an option declaring `defaultFrom`, its declared default
 *           otherwise, and the empty string where it declares none. Undefined for an option that is not value-centric.
 * @property {string} description - The option's display description.
 * @property {boolean} enabled - The resolved enabled state at the highest-precedence scope where the option was found (or the catalog default at scope "none").
 * @property {string} expandedName - The canonical `category.option` identifier.
 * @property {boolean} isGrouped - The option declares a `group` in the catalog (subordinate to a parent option).
 * @property {boolean} isModified - The option has a configured entry at any scope (not just the default).
 * @property {boolean} multiple - The option stores a list rather than a single value.
 * @property {string} name - The option's catalog name (without the category prefix).
 * @property {import("../featureOptions.js").FeatureOptionEntry} option - The raw catalog entry for the option.
 * @property {boolean} requiresParentBadge - The "requires parent" badge applies: option is visible, grouped, and its parent is currently disabled.
 * @property {import("../featureOptions.js").OptionScope} scope - The scope at which the option resolved ("device" / "controller" / "global" / "none"). On a
 *           controller's own options page - where the selected device IS the in-scope controller - an entry stored at that serial reports "controller" whichever
 *           step resolution reached it at, because the serial is the controller's and the entry governs every device beneath it.
 * @property {string | undefined} value - The resolved value for value-centric options when enabled, `defaultText` where nothing is configured at any scope;
 *           undefined for booleans and disabled options.
 * @property {boolean} visible - The option's row should be displayed under the current search query, filter mode, and dependency state.
 */

/**
 * @typedef {Object} ProjectionCategory
 * @property {import("../featureOptions.js").FeatureCategoryEntry} category - The raw catalog entry for the category.
 * @property {string} description - The category's display description.
 * @property {readonly ProjectionEntry[]} entries - The active options for this category, in catalog order.
 * @property {boolean} hasVisible - At least one entry has `visible === true`.
 * @property {string} name - The category's name.
 */

/**
 * @typedef {Object} ProjectionCounts
 * @property {number} grouped - Active options that declare a `group` (subordinate to a parent).
 * @property {number} modified - Active options with an explicit configured entry at any scope.
 * @property {number} total - Active options across every active category: those whose declared scopes admit the current view and whose plugin validator passes,
 *                            regardless of per-entry visibility.
 * @property {number} visible - Active options currently visible under the search query, filter mode, and dependency state.
 */

/**
 * @typedef {Object} Projection
 * @property {readonly ProjectionCategory[]} categories - Active categories in catalog order. Categories with zero active options are omitted.
 * @property {ProjectionCounts} counts - Aggregate counts across the active option set.
 * @property {"controller" | "device" | "global"} viewScope - The scope the page presents at, which is the scope an edit made here lands at. It is the scope tag's
 *           own kind everywhere except a controller's options page, where the selected device is the in-scope controller and the view presents as "controller".
 */

/**
 * The view projection. One pass over the active option set produces every downstream display decision: status-bar counts, per-category visibility, per-row
 * visibility, per-row dependency-badge state, per-row resolved value for value-centric options, and the resolved list a picker offers with its selection already
 * marked. Memoized on `(catalog, configuredOptions, scope, filter, devices, controllers)` so any dispatch that does not touch those slices returns the cached
 * projection. `controllers` is among them because a choice source is handed the selected controller, which a controller-list refresh replaces.
 *
 * The active option set is what the gates admit, in order: an option's declared scopes must admit the current view kind, and then the plugin's `validOption` must
 * accept it for the selected device. Everything downstream - the counts, the rows, the DOM - reads from this one set, so an option the current view has no
 * business offering is absent from every surface rather than hidden on each of them.
 *
 * Visibility rules (the three-way cascade below is authoritative for what a row shows):
 *
 *   - The `modified` filter excludes unmodified options unconditionally.
 *   - A non-empty search query excludes options whose description does not contain the query (case-insensitive).
 *   - When either search or modified filter is active, dependency-hiding is SUPPRESSED - grouped options with disabled parents stay visible (with a "requires
 *     parent" badge) instead of disappearing. The rationale: a user who searched explicitly wants to see matches; hiding a match because its parent is off would
 *     be more confusing than the badge.
 *   - When neither search nor filter is active, grouped options with disabled parents are HIDDEN entirely. The dependency-hide is the natural state.
 *
 * `requiresParentBadge` collapses the combined predicate `visible && isGrouped && !dependencyMet` into one boolean so rendering code does not have to reconstruct
 * the rule from the raw fields.
 *
 * The projection also settles what scope the page presents at ({@link Projection.viewScope}) and reports each entry's scope in those terms, so the header suffix,
 * the inherit treatment, and the row colors all describe the scope an edit here actually lands at rather than the tag the navigation happened to produce.
 *
 * @param {import("./state.mjs").FeatureOptionsState} state - The current state.
 * @returns {Projection} The computed projection.
 */
export const projection = memoize({

  compute: (state) => computeProjection(state),
  slices: [ (s) => s.catalog, (s) => s.configuredOptions, (s) => s.scope, (s) => s.filter, (s) => s.devices, (s) => s.controllers ]
});

// Decide whether an option's declared scopes admit it on the current view. The framework gates on the one thing it natively knows - which view the page is showing -
// so a global view offers only options declared global, a controller view only those declared controller, and a device view those declared at either the device or
// the controller level, since a device page edits its own scope and displays what it inherits from its controller. An option that declares no scopes is admitted
// everywhere. Which KIND of device sees a given row is knowledge the framework cannot have, and stays with the plugin's validOption.
const viewAdmitsOption = (scopes, viewKind) => {

  if(!scopes) {

    return true;
  }

  switch(viewKind) {

    case "controller":

      return scopes.includes("controller");

    case "device":

      return scopes.includes("controller") || scopes.includes("device");

    case "global":

      return scopes.includes("global");

    default:

      // The Scope DU admits no other kind, so this is unreachable while the switch and the DU stay in sync. Rendering the row is the safe reading of an
      // unrecognized view: the declaration narrows what a known view offers and should never blank a view the framework failed to recognize.
      return true;
  }
};

// Decide whether the page offers an option on the current view. The framework's own gate runs first: an option is offered here only at a view its declared scopes
// admit, so a row the engine would refuse to resolve at this level is never composed. The plugin's validator then refines what survives, which is why it runs
// second - it answers a device-kind question about rows the framework has already accepted, and never has to re-derive the scope rule to do it.
const offersOption = ({ catalog, device, option, viewKind }) => viewAdmitsOption(option.scopes, viewKind) && catalog.validators.validOption(device, option);

/* The name a forced member's title gives the option deciding it. Where the deciding option heads a column of the same table as the including one, and the page
 * offers it here, the user reads it by its column's heading, whose cell on the forced cell's own row is the selection doing the deciding. Anywhere else, an
 * ordinary row or a deciding option this device has no column for, the title names it by its expanded name, the one name that does not depend on what the page
 * shows.
 */
const deciderName = ({ catalog, decider, device, expandedName, viewKind }) => {

  const placement = catalog.tableColumns[decider.toLowerCase()];
  const sharesTable = (placement !== undefined) && (placement.table === catalog.tableColumns[expandedName.toLowerCase()]?.table);

  return (sharesTable && offersOption({ catalog, device, option: catalog.optionsByName[decider.toLowerCase()], viewKind })) ? placement.column.label : decider;
};

/* Resolve the list an option offers in the current context. An inline catalog list is its own answer and is used verbatim; a named source is the plugin's own
 * function, called with the controller, the device, and the raw entry.
 *
 * A resolver answering in the wrong shape is a plugin bug and surfaces as a throw, which is the stance the validators already take: a picker rendering an empty or
 * malformed list would leave the user looking at a control that cannot express anything, with nothing on screen saying why.
 */
const offeredChoices = ({ catalog, controller, device, option }) => {

  const declared = option.choices;

  if(typeof declared !== "string") {

    return declared;
  }

  const offered = catalog.choiceSources[declared]({ controller, device, option });

  if(!Array.isArray(offered)) {

    throw new TypeError("The choice source \"" + declared + "\" did not return a list.");
  }

  for(const choice of offered) {

    if(!isValidChoice(choice)) {

      throw new TypeError("The choice source \"" + declared + "\" returned an invalid choice.");
    }
  }

  return offered;
};

/* Read an offered list's selection against the row's shown value. What the list holds is never mutated - its members are copied into fresh records here - so a
 * plugin's source may hand back a cached array as readily as a fresh one.
 *
 * The offered members come first, each marked with whether the shown value selects it, and a value the list does not carry follows, marked unknown and selected,
 * wherever the row could otherwise write it away. A single choice keeps its unknown member at every scope, because the value it inherits is what the row reads
 * and the user can change it. A list keeps its unknown members only where the row's value is stored at the scope in view: that is what keeps a choice the device
 * stopped reporting on screen instead of silently dropping out of the configuration the next time the row is written. An inherited or default list member the
 * device does not offer is absent - it has no box, so the group cannot write it onto this scope when the user edits the members it does offer.
 *
 * An option declaring `includes` marks every member with whether the option it names selects it, beside the name the row titles a forced member with. The named
 * option's selection holds only offered members, so a value the list does not carry is never forced, and the mark leaves each member's own selection as it is:
 * that selection is what a commit stores, so being forced never adds a member to the stored list and never takes one away.
 */
const markChoices = ({ forced, offered, option, shown, storedHere }) => {

  const selection = selectValues({ domain: offered.map((choice) => choice.value), multiple: option.multiple === true, value: shown });
  const mark = (value) => ((forced === undefined) ? {} : { forced: forced.values.includes(value), forcedBy: forced.by });
  const choices = offered.map((choice) => ({ ...mark(choice.value), label: choice.label, selected: selection.selected.includes(choice.value), unknown: false,
    value: choice.value }));

  if((option.multiple === true) && !storedHere) {

    return choices;
  }

  for(const entry of selection.unknown) {

    choices.push({ ...mark(entry), label: entry, selected: true, unknown: true, value: entry });
  }

  return choices;
};

// The projection's compute path. Walks the catalog once, applies validators, resolves each option through the scope hierarchy, computes per-entry flags and the
// overall counts. Pulled out of the memoize call site for readability - the function body is too long to inline in a property value.
const computeProjection = (state) => {

  const { catalog, filter } = state;
  const idx = configIndex(state);
  const controller = selectedController(state);
  const device = selectedDevice(state);
  const controllerId = scopingControllerId(state) ?? undefined;
  const deviceId = selectedDeviceId(state) ?? undefined;
  const query = filter.query.toLowerCase();
  const filterActive = (query.length > 0) || (filter.mode === "modified");
  const viewKind = state.scope.kind;

  // The page is the controller's own options page exactly when the selected device carries the controller's scoping identity, which {@link scopingControllerId}
  // derives from the controller-as-device row the plugin's isController declares. That equality is the definition of "edits here land at controller scope" rather
  // than a test for it: a write keys off the selected device's serial, so the edit lands on the very key controller-scope entries use precisely when the two
  // agree, and resolution answers that key at the controller step for every device beneath it. Every other controller read in this function - the scope walk, the
  // dependency probe - asks the same resolution question, which is why one identity serves all three.
  const controllerPage = (deviceId !== undefined) && (deviceId === controllerId);

  // The presented scope and the raw tag answer different questions, so both live on this path. What the page PRESENTS is what the header suffix, the inherit
  // treatment, and the row colors read, and that is the scope an edit lands at. Which options the page OFFERS stays keyed to the raw tag below, because admission
  // is a declared-scopes question about the storage step that matches, refined by the plugin's own validator - folding the controller identity into it would add
  // and remove rows rather than describe the rows already there.
  const viewScope = controllerPage ? "controller" : viewKind;

  const categories = [];
  const counts = { grouped: 0, modified: 0, total: 0, visible: 0 };

  for(const category of catalog.categories) {

    if(!catalog.validators.validOptionCategory(device, category)) {

      continue;
    }

    const entries = [];
    let categoryHasVisible = false;

    for(const option of (catalog.options[category.name] ?? [])) {

      if(!offersOption({ catalog, device, option, viewKind })) {

        continue;
      }

      const expandedName = expandOption(category, option);
      const resolved = resolveScope({ catalog, configIndex: idx, controller: controllerId, device: deviceId, option: expandedName });
      const optionIsGrouped = option.group !== undefined;
      const optionIsModified = resolved.scope !== "none";
      const optionDependencyMet = isDependencyMet({ catalog, configIndex: idx, controller: controllerId, device: deviceId, option: expandedName });

      // The entry's scope as this page means it. On a controller's own page an entry the walk answered at the device step is stored at the controller's serial:
      // "device" is resolution's view-relative answer to being asked about that serial first, while the entry itself governs the controller and everything under
      // it. The projection is where the page's semantics are assembled, so the row reports the scope its entry actually holds...an entry resolved at the
      // controller, at global, or nowhere at all already says what it means and passes through.
      const entryScope = (controllerPage && (resolved.scope === "device")) ? "controller" : resolved.scope;

      // Visibility cascade: modified filter, search query, then dependency-hide (only when neither filter nor search is active).
      let visible = true;

      if((filter.mode === "modified") && !optionIsModified) {

        visible = false;
      } else if((query.length > 0) && !option.description.toLowerCase().includes(query)) {

        visible = false;
      } else if(!filterActive) {

        visible = optionDependencyMet;
      }

      // The list the option offers here, resolved ahead of its default and its selection, because each reads over the members the row offers: a followed default
      // reads the option it follows against them, and the members an including option shows forced are the named option's selection among them.
      const offered = (option.choices === undefined) ? undefined : offeredChoices({ catalog, controller, device, option });
      const domain = offered?.map((choice) => choice.value);
      const valueCentric = isValueOption(catalog, expandedName);

      // The option's default as the plugin reads it at this identity, through the one function the engine's own reads answer a default with, so the row previews,
      // and a commit compares against, exactly what the plugin's reads answer for an option nobody configured. An option declaring no default shows the empty text.
      const defaultText = valueCentric ? (resolveValueDefault({ catalog, configIndex: idx, controller: controllerId, device: deviceId, domain,
        option: expandedName }) ?? "") : undefined;

      // Resolve the displayable value for value-centric options: an explicit configured value wins, otherwise the option's default when it is enabled at no explicit
      // scope ("none"), otherwise undefined (enabled at scope but no value provided).
      let value;

      if(valueCentric && resolved.enabled) {

        if(resolved.optionValue !== undefined) {

          value = resolved.optionValue;
        } else if(resolved.scope === "none") {

          value = defaultText;
        }
      }

      /* Mark the option's list, if it declares one, against the value the row SHOWS - the resolved value where there is one, and otherwise the option's default,
       * the same text the renderer shows for a row that resolves to nothing. A locked or unset picker therefore previews its default selection exactly as a text
       * row previews its default text.
       *
       * The selection is settled here, once, so the renderer and the deviation rule read one answer rather than each deriving their own. The one selection this
       * does NOT describe is an armed row's, which is empty by the arming gesture's own rule and is written from the armed flag at render time.
       *
       * The row's value is stored at the scope in view exactly when resolution found a stored value and found it at the scope the page presents. An entry at a
       * broader scope is inherited, the option's default is no entry at all, and an entry here carrying no value - a Disable, or a bare enable - shows the default,
       * so none of those stores the value the row shows.
       *
       * An including option's forced members are the named option's selection read as the plugin reads it, over this row's members and at this identity, which
       * is what lets a disabled deciding option force nothing and one the page does not offer here force all the same.
       */
      let choices;

      if(offered) {

        const decider = catalog.includedOptions[expandedName.toLowerCase()];
        const forced = (decider === undefined) ? undefined : { by: deciderName({ catalog, decider, device, expandedName, viewKind }),
          values: resolveValueList({ catalog, configIndex: idx, controller: controllerId, defaultWhenUnset: true, device: deviceId, domain, option: decider }) };

        choices = markChoices({ forced, offered, option, shown: value ?? defaultText, storedHere: (entryScope === viewScope) && (resolved.optionValue !== undefined) });
      }

      counts.total++;

      if(optionIsGrouped) {

        counts.grouped++;
      }

      if(optionIsModified) {

        counts.modified++;
      }

      if(visible) {

        counts.visible++;
        categoryHasVisible = true;
      }

      entries.push({

        choices,
        defaultText,
        description: option.description,
        enabled: resolved.enabled,
        expandedName,
        isGrouped: optionIsGrouped,
        isModified: optionIsModified,
        multiple: option.multiple === true,
        name: option.name,
        option,
        requiresParentBadge: visible && optionIsGrouped && !optionDependencyMet,
        scope: entryScope,
        value,
        visible
      });
    }

    if(entries.length === 0) {

      continue;
    }

    categories.push({

      category,
      description: category.description,
      entries,
      hasVisible: categoryHasVisible,
      name: category.name
    });
  }

  return { categories, counts, viewScope };
};
