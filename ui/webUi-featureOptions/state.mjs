/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * webUi-featureOptions/state.mjs: State shape, action vocabulary, and reducer for the feature options webUI.
 */
"use strict";

import { applyClearOption, applySetOption, buildCatalogIndex } from "../featureOptions.js";
import { DeadlineExpiredError } from "../webUi-liveness.mjs";

/**
 * State shape, action vocabulary, and reducer for the feature options webUI.
 *
 * This module is the SSOT for what state the UI carries and how that state transitions. Every dispatch lands here; every component reads from {@link FeatureOptionsState}
 * and derives its view via selectors. Scope, LifecycleStatus, and WriteLifecycle are the discriminated unions encoding the variant types the UI moves through;
 * Catalog is a differently-motivated bundled type listed alongside them below, for the same overview of what state shape looks like:
 *
 *   - {@link Scope} - `{kind: "global"}` | `{kind: "controller", controllerId}` | `{kind: "device", controllerId, deviceId}`. The selection pointer. Each kind
 *     carries different data, so merging them into a flat record would smear the guarantees across two fields and force consumers to recover the kind via
 *     predicates.
 *   - {@link LifecycleStatus} - `loading` | `ready` | `connection-error`. The page-reachability pointer, carrying the full display copy when the connection broke.
 *   - {@link WriteLifecycle} - `idle` | `staging` | `staging-error` | `committing`. What is happening to the configuration write, carrying the snapshot in
 *     flight or the error that ended one. Separate from the status because the facts co-occur: a write can be in flight, or have failed, while a controller
 *     cannot be reached.
 *   - {@link Catalog} - `CatalogIndex` (from featureOptions.ts) extended with plugin-provided validator callbacks and choice-source resolvers. Bundled as one
 *     value because the index, the validators, and the choice sources are plugin-provided immutable config moving together; splitting them would force every
 *     consumer that needs more than one piece to take multiple parameters.
 *
 * The action vocabulary names past-tense domain events. Each action below corresponds to a {@link reducer} case and to at least one effect or view subscriber.
 * Names use a `domain:event` shape so they group naturally and read as natural language at dispatch sites.
 *
 *   - `model:loaded` - a model arrives: catalog, configuredOptions, controllers, mode are populated and the write lifecycle returns to idle. A `loading` status
 *     becomes ready; any other status keeps its reference, so an establishment over a standing page cannot take the frame from the view that owns it. Every fact
 *     naming a controller is reconciled against the list the load carries, so a controller that left it takes the selection, the loaded device list, and the
 *     pending fetch that named it along - and a {@link ControllerRename} the load declares, once the two lists prove it, first carries the settled facts that
 *     named the old key onto the new one. A load whose list is empty also records the sentence its controllers result supplied for that state.
 *   - `controllers:loaded` - a controller list arriving without a model, dispatched through the facade's public `refreshControllers()` entry point; the retry path
 *     re-runs the full `model:loaded`. It answers for the facts that name a controller exactly as `model:loaded` does, declared rename included, because every
 *     list arrival runs the one reconciliation, and it clears the empty-list sentence, which describes no list this action installs. It leaves every other slice
 *     where it was.
 *   - `devices:requested` - a device fetch is beginning: mints the next fetch sequence into state and records it as the pending request, so the outcome that
 *     eventually answers it can be told apart from a superseded one.
 *   - `devices:loaded` - a device fetch's outcome - its device list and connection error - stamped with the sequence its request minted. Applies only when it answers
 *     the pending request; a superseded or seq-less outcome is dropped at this chokepoint. A non-empty error also transitions status to connection-error, carrying the
 *     `guidance` and `headline` the dispatcher resolved: the shared device fetch reads them from the copy table, and the plugin's own outcome copy wins field by
 *     field where it named any.
 *     A clean outcome makes the reverse trip, returning a standing connection-error status to ready - the only route back short of a full page re-entry. A clean outcome
 *     that carried no devices and an `emptyMessage` also records that message, which is how a plugin says its controller is reachable with nothing to list.
 *   - `scope:changed` - selection pointer moved (global / controller / device), tagged with the `origin` of the move: `user` for a sidebar click, `boot` for the page's
 *     own first selection of a controller, made by the boot or when a list that held none gains one, and `continuation` for a selected controller carried onto the
 *     row that stands for it. An armed row stands down on every move. A
 *     plugin's hold on the main-content area belongs to the selection the user chose, so only a `user` move ends it.
 *   - `takeover:started` - a plugin took the page's main-content area: the framework's own regions step aside and the plugin's node stands in their place.
 *   - `takeover:released` - the plugin gave the main-content area back, and the framework's regions return to it - once the page has been revealed.
 *   - `page:revealed` - the page cycle's coordinated reveal showed the page, which hands region visibility from the boot to the views.
 *   - `option:set` - single option enabled/disabled (with optional value) at some scope.
 *   - `option:cleared` - single option removed at some scope.
 *   - `option:armed` - a value option's row is awaiting its first value: the checkbox gesture opened the input, and nothing persists until a value commits. At
 *     most one row is armed at a time, and any mutation, navigation, or reload disarms it.
 *   - `option:disarmed` - the armed row stood down without committing a value (the input emptied out, or the user unchecked the row).
 *   - `options:reset` - every configured option dropped (reset to defaults).
 *   - `model:reverted` - configuredOptions restored to the at-show() snapshot.
 *   - `filter:changed` - search query and/or filter mode updated.
 *   - `staging:started` - staging call entering flight; the write lifecycle becomes staging, carrying the snapshot.
 *   - `staging:succeeded` - the host accepted the write; anchor updated, the write lifecycle returns to idle.
 *   - `staging:failed` - final-attempt failure (no superseding mutation); configuredOptions rolls back to anchor, the write lifecycle becomes staging-error.
 *   - `commit:started` - a coordinated configuration write is taking the store: the write lifecycle becomes committing and every option mutation is refused until
 *     it ends. Entry is conditional - a loaded model, an idle write lifecycle, and a store with nothing left to stage - and the reducer records its verdict in
 *     the write lifecycle for the dispatcher to read back.
 *   - `commit:failed` - the coordinated write ended without a model arriving to replace the page's own: the write lifecycle returns to idle and option mutations
 *     are accepted again. Carries no payload, since the caller reports its own failure and nothing in the store reads one.
 *   - `connection:error` - a bounded page await other than the device fetch failed before the page could render; status becomes connection-error carrying the
 *     full display copy the view renders.
 *
 * The reducer is pure: `(state, action) => state`. Unchanged slices retain their reference across dispatches (structural sharing), so memoized selectors that
 * depend on a slice return cached results until that specific slice changes. Unknown action types throw - silently ignoring them would let typo bugs escape into
 * production where they manifest as missing UI updates.
 *
 * @module
 */

/**
 * @typedef {Object} Controller
 * @property {string} address - The network address of the controller.
 * @property {string} name - The display name of the controller.
 * @property {string} serialNumber - The unique serial number of the controller.
 */

/**
 * @typedef {Object} Device
 * @property {string} firmwareRevision - The firmware version of the device.
 * @property {string} manufacturer - The manufacturer of the device.
 * @property {string} model - The model identifier of the device.
 * @property {string} name - The display name of the device.
 * @property {string} serialNumber - The unique serial number of the device.
 * @property {string} [sidebarGroup] - Optional grouping identifier for sidebar organization.
 */

/**
 * @typedef {Object} Validators
 * @property {(device: Device) => boolean} isController - Predicate for "is this device a controller-as-device" (drives controller-vs-device scope distinction).
 * @property {(device: Device | undefined, option: Object) => boolean} validOption - Predicate for "should this option render for this device."
 * @property {(device: Device | undefined, category: Object) => boolean} validOptionCategory - Predicate for "should this category render for this device."
 */

/**
 * Catalog - The plugin-provided immutable configuration bundle. `CatalogIndex` from featureOptions.ts carries the catalog data and its derived indices; the
 * `validators` field adds the webUI-specific predicates plugins supply for device-aware visibility, and `choiceSources` the resolvers behind whatever pickers the
 * catalog declares by name. Every field of the bundle is set once at {@link model:loaded} and never changes during a session; consumers can rely on reference
 * stability for memoization.
 *
 * @typedef {Object} Catalog
 * @property {readonly import("../featureOptions.js").FeatureCategoryEntry[]} categories
 * @property {Readonly<Record<string, (args: Object) => readonly import("../featureOptions.js").FeatureOptionChoice[]>>} choiceSources
 * @property {Readonly<Record<string, boolean>>} defaults
 * @property {Readonly<Record<string, string>>} followedOptions
 * @property {Readonly<Record<string, string>>} groupParents
 * @property {Readonly<Record<string, readonly string[]>>} groups
 * @property {Readonly<Record<string, string>>} includedOptions
 * @property {readonly string[]} multipleOptionNames
 * @property {Readonly<Record<string, readonly import("../featureOptions.js").FeatureOptionEntry[]>>} options
 * @property {Readonly<Record<string, import("../featureOptions.js").FeatureOptionEntry>>} optionsByName
 * @property {Readonly<Record<string, (value: string) => string>>} renderers
 * @property {Readonly<Record<string, readonly import("../featureOptions.js").FeatureOptionScope[]>>} scopes
 * @property {readonly string[]} sortedValueOptionNames
 * @property {import("../featureOptions.js").CatalogIndex["tableColumns"]} tableColumns
 * @property {Validators} validators
 * @property {Readonly<Record<string, number | string | undefined>>} valueOptions
 */

/**
 * Scope - The selection pointer through the global / controller / device hierarchy. Distinguished by `kind` so each variant carries exactly its required data
 * and invalid combinations (a "device" view without a deviceId, a "controller" view without a controllerId) are unrepresentable.
 *
 * The `device` variant carries `controllerId: string | null` because two device-view shapes exist: a device under a controller (controllerId is the parent
 * controller's serial) and a device in device-only mode (controllerId is null because there is no controller). Splitting these into two further variants would
 * over-fragment the type for a distinction that no consumer cares about - both render the same view.
 *
 * @typedef {{kind: "global"} | {kind: "controller", controllerId: string} | {kind: "device", controllerId: string | null, deviceId: string}} Scope
 */

/**
 * ControllerRename - One controller key becoming another, declared by the TypeScript module `src/webui/commit.ts`, which the package root exports.
 *
 * @typedef {import("../../src/webui/commit.ts").ControllerRename} ControllerRename
 */

/**
 * LifecycleStatus - Whether the page can be reached, and nothing else. `loading` is the phase before a model arrives, `ready` is a page the user can work in, and
 * `connection-error` is a page whose controller did not answer. Drop a variant when it stops being a named reachability state; add one when a new one surfaces.
 *
 * The `connection-error` variant carries its full display copy - `headline`, `guidance`, and `message` - so the connection-error view maps each text slot
 * without hardcoding any prose. The copy arrives on the action that sets the variant - {@link devices:loaded} for a device fetch and {@link connection:error} for
 * every other failing await - resolved from the copy table by the dispatcher that met the failure. It stands until a clean device outcome applies - the evidence
 * that a controller is reachable again - or the page boots again onto a fresh store, through a plugin's `show()` or one of the page's own re-entries. Nothing
 * else clears it, so a view rendering against it can treat it as the whole truth about the page's reachability for as long as it holds.
 *
 * @typedef {{kind: "loading"} | {kind: "ready"} | {kind: "connection-error", guidance: string, headline: string, message: string}} LifecycleStatus
 */

/**
 * WriteLifecycle - What is happening to the configuration write. `idle` is a store with nothing in flight, `staging` carries the snapshot a staging call is
 * writing, `staging-error` carries the error that ended one, and `committing` is a coordinated configuration write holding the store: option mutations are
 * refused for its duration, and it ends either with a model arriving to replace the page's own or with a {@link commit:failed}.
 *
 * Separate from {@link LifecycleStatus} because the facts co-occur and would otherwise overwrite each other. A write can be in flight, or can have failed, while
 * a controller cannot be reached - and a device fetch that recovers reachability says nothing at all about the write, so a single slot would have each
 * transition silently erase the other's answer.
 *
 * @typedef {{kind: "idle"} | {kind: "staging", snapshot: readonly string[]} | {kind: "staging-error", error: Error} | {kind: "committing"}} WriteLifecycle
 */

/**
 * FeatureOptionsState - The complete state shape. Every field has a defined purpose; every consumer reads from here. No view, effect, or component holds parallel
 * state that could drift from this.
 *
 * @typedef {Object} FeatureOptionsState
 * @property {string | null} armedOption - The expanded name of the value option whose row is armed - checked with a live input, awaiting the first value that
 *   will actually enable it - or null when no row is. A scoped entry storing a single value always carries one, so its checked-but-empty state has no persistable
 *   spelling; a list's empty selection does have one, but it is a choice made on the control rather than the not-yet-chosen state a freshly checked row is in, so
 *   a list arms on that gesture too and reaches its empty selection through a commit. Arming is how the checkbox-first gesture works anyway: the row LOOKS enabled
 *   and takes typing, while the configuration remains untouched until a value commits. Transient by construction - any configuration mutation, scope change, or
 *   model reload clears it.
 * @property {Catalog} catalog - Plugin-provided immutable configuration: catalog index + validators.
 * @property {readonly string[]} configuredOptions - The canonical user-state array. Mutations replace it via the pure transforms from featureOptions.ts.
 * @property {readonly Controller[]} controllers - Controllers list (empty in device-only mode or before resolution).
 * @property {string | null} controllersEmptyMessage - The plugin's own sentence for a controller list with nothing in it, or null when the list holds a controller
 *   or the plugin supplied none, where the sidebar reads {@link CONTROLLERS_EMPTY_NOTICE} instead. Page state like `devicesEmptyMessage`: the `model:loaded` that
 *   installs an empty list sets it from the result that list arrived on, every other list arrival nulls it, and a fresh store starts without one, so a re-entered
 *   page reads its own boot's answer and never inherits one.
 * @property {readonly Device[]} devices - Devices list for the active controller (or the cached-accessories list in device-only mode).
 * @property {number} devicesAppliedSeq - The sequence of the device-fetch outcome currently applied. The reducer's own verdict fact: a dispatcher reads it back to
 *   learn whether its outcome (the one carrying this sequence) is the one that landed, gating its follow-up work on one integer comparison rather than on the
 *   device array's reference, which the shared-empty-array idiom and a caching `getDevices` can alias across fetches.
 * @property {string | null} devicesControllerId - Serial of the controller whose `devices` are loaded, or null (device-only / none yet). Preserves the
 *   device-to-controller association that `scope` drops once the selection goes global, so a loaded device's parent controller stays resolvable after the
 *   selection leaves controller scope.
 * @property {string | null} devicesEmptyMessage - The plugin's nothing-to-list notice for the loaded controller, or null when the outcome was not that one. Single
 *   writer: the `devices:loaded` chokepoint sets it and every other outcome nulls it, so it always describes the device list currently in state rather than
 *   accumulating across fetches. It is not gated at write time by which controller is in scope, because scope moves optimistically ahead of a fetch and a write-time
 *   gate would have to guess; instead the presentation matches it against `devicesControllerId`, which leaves a message that no longer describes the selected
 *   controller inert rather than wrong.
 * @property {{controllerId: string | null, seq: number} | null} devicesRequest - The pending device-fetch record, or null when no fetch is outstanding. A
 *   `devices:requested` records the latest fetch here; the `devices:loaded` that carries the same sequence clears it, and any other outcome is dropped.
 * @property {number} devicesRequestSeq - The persistent monotonic fetch counter. Never reset within a store's life, so every fetch across the session gets a unique,
 *   increasing sequence and last-request-wins holds even for two fetches against the same controller.
 * @property {{mode: "all" | "modified", query: string}} filter - Search and filter state, holding its dimensions in one record because they are independent
 *                                                                (every combination is valid and meaningful).
 * @property {readonly string[]} initialOptions - The at-show() snapshot for "Revert to Saved." Stable across the session except when re-show() loads an option
 *                                                 set that is not set-equal to the prior snapshot, in which case the snapshot is replaced.
 * @property {"controller-based" | "device-only" | "global-only"} mode - Operating mode. Set once at model:loaded: "controller-based" when the plugin provided
 *   `getControllers`, "global-only" when it declared `globalOnly`, otherwise "device-only". In "global-only" the scope is locked to global for the page's life and the
 *   reducer refuses any other scope kind.
 * @property {boolean} revealed - Whether this page cycle's coordinated reveal has shown the page. Page-lifecycle state like `takeover`: the fresh store every show()
 *   builds starts unrevealed, and the reveal is the one act that sets it. Until then the regions are the boot's to show, so a takeover that ends first leaves them for
 *   that reveal rather than showing them early.
 * @property {Scope} scope - Selection pointer (DU).
 * @property {readonly string[]} stagedAnchor - The last state the host accepted. Updated on every successful stage; restored to configuredOptions on a final
 *                                               staging failure (memory then matches what the host holds).
 * @property {LifecycleStatus} status - Page-reachability pointer (DU).
 * @property {boolean} takeover - Whether a plugin currently holds the page's main-content area, with the framework's own regions there stepped aside and the
 *   plugin's node standing in their place. Page-lifecycle state and never configuration: no option-mutating action touches it, nothing persisted reads it, and the
 *   fresh store every show() builds starts without a hold. One fact is all there is to carry - held or not - because the node itself is DOM, owned by the view that
 *   renders the framework's takeover element from this field.
 * @property {WriteLifecycle} write - Configuration-write pointer (DU). Held apart from `status` because the lifecycles run at the same time.
 */

// The placeholder catalog used during the "loading" status, before {@link model:loaded} has fired with the real one. Built from empty inputs so every selector
// works against it without null guards; selectors that iterate categories or options produce empty results, which matches the "nothing to render yet" semantics.
// validOption and validOptionCategory default to permissive (return true) so any speculative iteration during loading does not accidentally hide a category
// or option; isController defaults to false since it plays no role in visibility.
//
// Identity matters here as much as content: every store is born holding this exact object and {@link model:loaded} is the one transition that replaces it, so a
// reference comparison against it answers "has this store loaded its model." The export exists for the `modelLoaded` selector in selectors.mjs, which asks that
// question on behalf of the whole page; nothing else should reach for the placeholder itself.
export const EMPTY_CATALOG = {

  ...buildCatalogIndex([], {}),

  // No catalog means no picker can name a source, so the empty map is the whole truth here rather than a placeholder standing in for one.
  choiceSources: {},

  validators: {

    isController: () => false,
    validOption: () => true,
    validOptionCategory: () => true
  }
};

// What the user is told to do about a controller the page could not reach. Every row that speaks about controller trouble reads this one string, which is also what
// lets a plugin replace all of them at once through `ui.controllerFailureGuidance`: where a user repairs a controller is plugin topology, and a framework that named a
// place would be naming one some consumers do not have. The wording therefore says what to verify and not where to go.
const CONTROLLER_FAILURE_GUIDANCE = "Verify the controller's connection details are correct, then retry.";

// What the user is told to do when the plugin itself failed: its hook rejected, threw, or answered in a shape the page cannot read. That is the plugin's failure and
// not the controller's, so the guidance sends the user to retry and, when the failure persists, to the Homebridge log, which is where a plugin records why it failed.
// A plugin's replacement guidance never reaches the rows that read this string, because the resolver replaces only the rows carrying the controller guidance above:
// the replacement speaks about repairing a controller, and a user whose plugin failed would be sent to check a controller that is working.
const PLUGIN_FAILURE_GUIDANCE = "Retry, and if it keeps failing, restart Homebridge and check its log for the reason.";

// The connection-error display copy for every bounded await the page makes, the device fetch included, keyed by the site that failed and then by how the failure
// arrived: `expired` when the deadline elapsed, `rejected` when the await rejected for any other reason, and `reported` when a hook returned a result naming a
// failure. It is the one source of the page's own failure copy: every dispatcher that meets a failure resolves its words here, a result that named its own headline
// or guidance winning field by field, so the connection-error view and the reducer hold no prose of their own and a failure reads the same whichever dispatcher met
// it. The kinds matter for the same reason: an await that went quiet, an await that failed, and a controller a hook could not reach call for different next steps,
// and only the failing site knows which happened. Only the controllers and devices sites carry a `reported` row, because only their hooks return a result that can
// name a failure; every failure at the features and sync sites is thrown.
const CONNECTION_FAILURE_COPY = {

  controllers: {

    expired: {

      guidance: "Retry once the plugin is responding again.",
      headline: "The plugin stopped responding while retrieving the controller list."
    },
    rejected: {

      guidance: PLUGIN_FAILURE_GUIDANCE,
      headline: "The plugin failed while retrieving the controller list."
    },
    reported: {

      guidance: CONTROLLER_FAILURE_GUIDANCE,
      headline: "Unable to retrieve the controller list."
    }
  },
  devices: {

    expired: {

      guidance: "Retry once the plugin is responding again.",
      headline: "The plugin stopped responding while retrieving the device list."
    },
    rejected: {

      guidance: PLUGIN_FAILURE_GUIDANCE,
      headline: "The plugin failed while retrieving the device list."
    },
    reported: {

      guidance: CONTROLLER_FAILURE_GUIDANCE,
      headline: "Unable to retrieve the device list."
    }
  },
  features: {

    expired: {

      guidance: "Retry once the plugin is responding again.",
      headline: "The plugin stopped responding while loading the feature options."
    },
    rejected: {

      guidance: "Retry once the plugin is responding again.",
      headline: "Unable to load the feature options."
    }
  },
  sync: {

    expired: {

      guidance: "Retry once the Homebridge server is reachable again.",
      headline: "The Homebridge server stopped responding."
    },
    rejected: {

      guidance: "Retry once the Homebridge server is reachable again.",
      headline: "Unable to read the plugin configuration."
    }
  }
};

/**
 * Resolve the display copy for a failed await. An unregistered site throws, and so does a kind its site does not register, matching the reducer's unknown-action
 * policy: a copy key typo is a bug at the dispatch site, and surfacing it loudly beats rendering a failure banner with two empty text slots.
 *
 * A plugin's own controller-failure guidance, when it supplies one, replaces the guidance on exactly the rows that speak about the controller. Which rows those are is
 * this table's knowledge and stays here: a row is replaced only when it carries the shared controller-failure guidance, so a caller passes the plugin's copy without
 * having to know which sites and kinds can fail for controller reasons. The expiry and rejected rows carry other guidance and are deliberately outside that set - a
 * plugin that stopped answering, or that failed on its own, is not controller trouble, and telling the user to check controller details would send them after the
 * wrong thing.
 *
 * @param {Object} args
 * @param {string} [args.controllerFailureGuidance] - The plugin's replacement guidance for a controller that cannot be reached. Absent leaves the framework's copy.
 * @param {"expired" | "rejected" | "reported"} args.kind - How the failure arrived. `"expired"`: the deadline elapsed, so whatever the await was waiting on stopped
 *   answering. `"rejected"`: the await rejected for any other reason, which at the controllers and devices sites is the plugin's own hook failing, a wrong-shaped
 *   answer included. `"reported"`: a hook returned a result naming the failure, which is how a plugin says a controller could not be reached. Every site carries
 *   `"expired"` and `"rejected"`, and only `"controllers"` and `"devices"` carry `"reported"`, since only their hooks return a result. {@link connectionFailureKind}
 *   reads the first two from a thrown value.
 * @param {string} args.site - The await that failed: `"controllers"`, `"devices"`, `"features"`, or `"sync"`.
 * @returns {{ guidance: string, headline: string }} The headline and guidance for that failure.
 * @throws {Error} When no copy is registered for the supplied site, or for the supplied kind at that site.
 */
export const connectionFailureCopy = ({ controllerFailureGuidance = undefined, kind, site }) => {

  const copy = CONNECTION_FAILURE_COPY[site];

  if(!copy) {

    throw new Error("FeatureOptionsState.connectionFailureCopy: no failure copy is registered for the site \"" + site + "\".");
  }

  const resolved = copy[kind];

  if(!resolved) {

    throw new Error("FeatureOptionsState.connectionFailureCopy: no failure copy is registered for the kind \"" + kind + "\" at the site \"" + site + "\".");
  }

  if(controllerFailureGuidance && (resolved.guidance === CONTROLLER_FAILURE_GUIDANCE)) {

    return { ...resolved, guidance: controllerFailureGuidance };
  }

  return resolved;
};

/**
 * Read the kind of a thrown failure for {@link connectionFailureCopy}. This is the one place a thrown value becomes a kind, so the device settle and the orchestrator
 * can never sort one rejection two ways. A {@link DeadlineExpiredError} says the await went quiet, and every other thrown value is a rejection - a hook that threw or
 * rejected and the contract guard's TypeError for a wrong-shaped answer alike. The class of an Error is no guide here, because a hook with a bug of its own throws a
 * TypeError too, and that is as much the plugin's failure as an answer in the wrong shape. A failure a hook reports on its own result is never thrown, so its
 * caller names that kind itself.
 *
 * @param {*} err - The value the await rejected with.
 * @returns {"expired" | "rejected"} The kind the copy table reads that failure under.
 */
export const connectionFailureKind = (err) => ((err instanceof DeadlineExpiredError) ? "expired" : "rejected");

/**
 * Resolve the notice a settled controller view shows when the controller has no scoping identity and the plugin supplied no `emptyMessage` of its own. The
 * identity is the row the plugin's `ui.isController` names, so a controller without one has nothing that controller-scope entries could be keyed by, and the
 * surface says so rather than offering a table whose edits would land somewhere else.
 *
 * The two sentences are the two situations that reach here, and they are different situations for the user: a controller that listed nothing has nothing to
 * configure at all, while a controller that listed devices has plenty to configure and simply needs one of them picked. One sentence covering both would tell a
 * user whose devices are sitting in the sidebar that there is nothing here to configure.
 *
 * @param {Object} args
 * @param {boolean} args.devicesListed - True when the controller's landed list carries devices, false when it came back empty.
 * @returns {string} The notice copy for that situation.
 */
export const controllerNoticeCopy = ({ devicesListed }) => devicesListed ?
  "Select a device to configure its options." : "This controller has no devices to configure.";

/**
 * The sentence the sidebar shows under the controllers heading when a controller-based page lists no controller and the plugin's controllers result supplied no
 * `emptyMessage` of its own. The page's global options stay editable in that state, so the sentence names what is missing and where it is added, and asks nothing
 * else of the user.
 */
export const CONTROLLERS_EMPTY_NOTICE = "No controllers are configured yet. Add one in the main settings tab.";

// The selection a fresh store starts from when it replaces another: a controller selection as it stood, a device selection as its controller's - the device list
// it was made from is not inherited - and global for anything that names no controller, which is device-only mode's device selection as much as global itself.
const inheritedScope = (scope) => {

  switch(scope?.kind) {

    case "controller": {

      return scope;
    }

    case "device": {

      return (scope.controllerId === null) ? { kind: "global" } : { controllerId: scope.controllerId, kind: "controller" };
    }

    default: {

      return { kind: "global" };
    }
  }
};

/**
 * Build the initial state. Status is `loading` and the write lifecycle is `idle`; every populated-at-runtime field is set to an empty array or default value. The
 * first {@link model:loaded} dispatch transitions every field to its loaded value in one atomic update.
 *
 * The variant data (mode, validators, configuredOptions) is not available at store-construction time - it arrives over the wire from Homebridge's
 * `getPluginConfig` + `request("/getOptions")` plus the plugin's optional `getControllers`, and the orchestrator dispatches `model:loaded` once those resolve.
 *
 * A page that re-enters hands over the store it replaces, and the fresh store starts from that store's controller list and selection and from nothing else of
 * it, so the boot's `model:loaded` reconciles the selection against the list it fetched exactly as a load over a standing page does, a declared rename included.
 * A device selection is inherited as its controller's selection, because the device list it was made from is not inherited, and a selection naming no
 * controller is inherited as global. Starting values are not a list this page has loaded, so {@link selectedController} answers no controller record from them
 * until a model arrives.
 *
 * @param {FeatureOptionsState} [replaced] - The state of the store a re-entry replaces, loaded or itself inherited. Absent for an entry that inherits nothing.
 * @returns {FeatureOptionsState} A fresh initial-state object.
 */
export const initialState = (replaced = undefined) => {

  // Share a single empty-array reference across every array-typed option field so the staging effect's "are we dirty?" check (configuredOptions === stagedAnchor)
  // returns true at registration time and does not trigger a spurious initial stage. After model:loaded, each field is set to the loaded array's reference; the
  // guarantee is preserved.
  const empty = [];

  return {

    armedOption: null,
    catalog: EMPTY_CATALOG,
    configuredOptions: empty,
    controllers: replaced?.controllers ?? [],
    controllersEmptyMessage: null,
    devices: [],
    devicesAppliedSeq: 0,
    devicesControllerId: null,
    devicesEmptyMessage: null,
    devicesRequest: null,
    devicesRequestSeq: 0,
    filter: { mode: "all", query: "" },
    initialOptions: empty,
    mode: "device-only",
    revealed: false,
    scope: inheritedScope(replaced?.scope),
    stagedAnchor: empty,
    status: { kind: "loading" },
    takeover: false,
    write: { kind: "idle" }
  };
};

/* The action types that mutate the configured options, named here once so every subscriber that cares about a real edit - the page's plugin-hook effect and
 * the staging effect's own dirty check - reads this one list rather than restating it, and so the refusal set below extends it rather than respelling it.
 */
export const MUTATING_ACTIONS = [ "model:reverted", "option:cleared", "option:set", "options:reset" ];

/* The actions a coordinated configuration write refuses while it holds the store, named here once so the refusal and the arms below cannot drift apart.
 *
 * Every member but `option:armed` mutates the configuration, and an edit accepted mid-write would start a staging drain whose whole-array commit either races the
 * coordinated write or lands after it and writes the pre-write options back over what that write just staged. `option:armed` is in the set for a different
 * reason: arming changes no option and starts no drain, but it opens an edit gesture, and no edit gesture begins while the store is held...which is the same
 * reason {@link commit:started} disarms on entry. `option:disarmed` is deliberately outside the set - standing a row down ends a gesture rather than beginning
 * one, and a row left armed under a hold it can never commit through is exactly the state the refusal is trying to prevent.
 */
const HELD_ACTIONS = new Set([ ...MUTATING_ACTIONS, "option:armed" ]);

/**
 * Report whether a controller list holds the controller a piece of state names. A null id names no controller at all - device-only mode carries one, and so does
 * the initial state - so it reads as held: there is nothing for a reconciliation to take away.
 *
 * This is the one membership test on the page. The reconciliation asks it of every fact that names a controller, and a view keeping state of its own under
 * controller keys asks it of those keys, so the two cannot disagree about which controllers a list holds.
 *
 * @param {Object} args
 * @param {readonly Controller[]} args.controllers - The controller list to look in.
 * @param {string | null} args.id - The controller a piece of state names, as the sidebar keys it, or null when it names none.
 * @returns {boolean} True when the list holds the controller or the id names none, false otherwise.
 */
export const holdsController = ({ controllers, id }) => (id === null) || controllers.some((controller) => controller.serialNumber === id);

/**
 * Report whether the controller lists on either side of a list arrival prove the rename it declares. A rename is honored only when the two keys differ, the
 * standing list holds the old key and not the new one, and the arriving list holds the new key and not the old one. Each of those is evidence the write did what
 * it claims, so a rename onto a key another entry already holds, a write that appended the new entry where it meant to replace the old one, and a declaration
 * that no longer describes either list all fail one check and fall through to the plain reconciliation.
 *
 * This is the one statement of the rule. The reducer asks it of the state it is handed and the action it applies, and a view keeping state of its own under a
 * controller's key asks it of the state its effect is handed and the same action, so the two can never disagree about whether a write renamed anything.
 *
 * @param {Object} args
 * @param {readonly Controller[]} args.arriving - The controller list the action installs.
 * @param {ControllerRename | undefined} args.rename - The rename the action declares, or undefined when it declares none.
 * @param {readonly Controller[]} args.standing - The controller list the action replaces.
 * @returns {boolean} True when the lists prove the rename, false when there is none or they do not.
 */
export const renameHonored = ({ arriving, rename, standing }) => {

  if(!rename || (rename.from === rename.to)) {

    return false;
  }

  return holdsController({ controllers: standing, id: rename.from }) && !holdsController({ controllers: standing, id: rename.to }) &&
    holdsController({ controllers: arriving, id: rename.to }) && !holdsController({ controllers: arriving, id: rename.from });
};

/* The selection a list arrival leaves standing. A rename already proven carries a selection that named the old key onto the new one, its kind and any device
 * kept, and the arriving list then keeps a selection whose controller it holds and sends any other back to global. A selection that neither moves keeps its
 * exact reference. The reducer's reconciliation and the boot's own question about an inherited selection run this one rule, so the boot lands where the load
 * leaves the selection.
 *
 * The arguments are positional because this runs on every list arrival and builds nothing for a selection that stays where it was.
 */
const reconcileScope = (scope, arriving, provenRename) => {

  const carried = (provenRename && (scope.kind !== "global") && (scope.controllerId === provenRename.from)) ? { ...scope, controllerId: provenRename.to } : scope;

  return holdsController({ controllers: arriving, id: (carried.kind === "global") ? null : carried.controllerId }) ? carried : { kind: "global" };
};

/**
 * Report which controller a state's selection lands on once a controller list arrives, given the rename the arrival declares. It runs the reconciliation's own
 * selection rule, so it answers exactly as a `model:loaded` or `controllers:loaded` carrying that list would leave the selection: on the controller it named when
 * the list still holds it, on the new key when the lists prove a rename of it, and on no controller otherwise.
 *
 * A boot asks this at the moment it chooses its controller, which comes before its own `model:loaded` so that the device fetch can overlap the catalog read. A
 * fresh store that inherited a replaced page's list and selection therefore lands where that load is about to leave it, without a second statement of the rule.
 *
 * @param {Object} args
 * @param {readonly Controller[]} args.arriving - The controller list arriving.
 * @param {ControllerRename | undefined} args.rename - The rename the arrival declares, or undefined when it declares none.
 * @param {FeatureOptionsState} args.state - The state the list arrives in, whose controller list and selection are the standing ones.
 * @returns {string | null} The controller the selection lands on, as the sidebar keys it, or null when it lands on none.
 */
export const reconciledControllerId = ({ arriving, rename, state }) => {

  const scope = reconcileScope(state.scope, arriving, renameHonored({ arriving, rename, standing: state.controllers }) ? rename : undefined);

  return (scope.kind === "global") ? null : scope.controllerId;
};

/* Reconcile every fact in state that can name a controller against the list an action installs, each one independently and by serial. Every list-arriving action
 * hands this the state object it has built, which is what keeps them from ever disagreeing about what a list arrival does to the selection, the loaded device
 * list, and a pending fetch.
 *
 * A rename the lists prove is honored first, and it carries only settled facts. The selection's controller becomes the new key with its kind and any device kept,
 * and the loaded device list changes owner with its own list and notice kept. A pending fetch is the one fact a rename never carries: it was asked of the old
 * identity, so its outcome must not land under the new key, and the check below clears it because the old key has left the list. A fact naming any other key
 * keeps its reference.
 *
 * Then the list answers for each fact on its own terms. A selection it cannot place falls back to global, a loaded device list whose owner is gone is emptied
 * along with the nothing-to-list notice that described it, and a pending fetch for a departed controller is cleared so its late outcome falls to the existing
 * sequence rule. A fact naming a controller the list holds keeps its exact reference. On a first load every one of these facts is still its initial value, or
 * the selection a re-entry inherited, so the list decides it exactly as it decides any other.
 *
 * An arrival that moves nothing hands back the arm's own state object, so it allocates nothing beyond that object; one that moves a fact answers with a copy
 * carrying what moved. The arguments are positional for the same reason, and the arm's object is never modified.
 *
 * The list is the whole of what a list-arriving action answers for. A device that left a controller the list still holds is a different question, and a device fetch is
 * what answers it - which belongs to whoever dispatched the action.
 */
const reconcileControllerFacts = (state, next, rename) => {

  const arriving = next.controllers;
  const provenRename = renameHonored({ arriving, rename, standing: state.controllers }) ? rename : undefined;
  const devicesControllerId = (provenRename && (state.devicesControllerId === provenRename.from)) ? provenRename.to : state.devicesControllerId;
  const scope = reconcileScope(state.scope, arriving, provenRename);
  const holdsDevicesController = holdsController({ controllers: arriving, id: devicesControllerId });
  const holdsRequestController = holdsController({ controllers: arriving, id: state.devicesRequest?.controllerId ?? null });

  if(holdsDevicesController && holdsRequestController && (devicesControllerId === state.devicesControllerId) && (scope === state.scope)) {

    return next;
  }

  return {

    ...next,
    devices: holdsDevicesController ? state.devices : [],
    devicesControllerId: holdsDevicesController ? devicesControllerId : null,
    devicesEmptyMessage: holdsDevicesController ? state.devicesEmptyMessage : null,
    devicesRequest: holdsRequestController ? state.devicesRequest : null,
    scope
  };
};

/**
 * Report whether a transition moved a settled fact that names a controller: the selection, the loaded device list, the controller that owns it, or its
 * nothing-to-list notice. A pending fetch is not among them - it is a request rather than a settled fact, and the busy state that reads it is re-derived on every
 * path a surface takes.
 *
 * A list arrival moves these only through the reconciliation, and the reducer's structural sharing keeps every one it did not move at its exact reference, so a
 * surface that renders from them asks this one question of the states either side of the arrival rather than spelling out the slices for itself. The states are
 * positional because the comparison runs on every list arrival in every surface that asks it, and it allocates nothing.
 *
 * @param {FeatureOptionsState} previous - The state before the transition.
 * @param {FeatureOptionsState} next - The state after it.
 * @returns {boolean} True when any settled fact naming a controller moved, false when every one kept its reference.
 */
export const settledFactsMoved = (previous, next) => (previous.scope !== next.scope) || (previous.devices !== next.devices) ||
  (previous.devicesControllerId !== next.devicesControllerId) || (previous.devicesEmptyMessage !== next.devicesEmptyMessage);

/* Answer a write the engine refused by leaving the configuration exactly as it was. The engine turns away an address it cannot assign to the option asked for -
 * a device identifier carrying a period or an equals sign, or one whose composed address is another catalog option in its own right - and the page's identifiers
 * come from the plugin's own device records, so either refusal means a plugin handed the page an identifier it cannot address a scope with. That is worth a loud
 * console entry and worth nothing else: the gesture writes nothing, the state reference is returned untouched so every subscriber sees a no-op, and the page
 * stays alive under the user's hands rather than tearing down mid-click.
 */
const refuseWrite = (state, error) => {

  // console is the page's diagnostic transport, and a refused address is a plugin defect the person seeing it can only report, so it goes where a browser defect
  // report is already assembled.
  // eslint-disable-next-line no-console
  console.error("A feature option could not be written because its address does not name a scope of that option.", error);

  return state;
};

/**
 * The pure reducer. Applies an action to the current state and returns the new state. Structural sharing: unchanged slices retain their reference across the
 * transition, so memoized selectors that depend on those slices return cached results.
 *
 * Unknown action types throw - silently ignoring them would let typo bugs escape into production where they manifest as missing UI updates. Every legitimate
 * action lives below; an unknown type is a bug at the dispatch site, surfaced loudly.
 *
 * @param {FeatureOptionsState} state - The current state.
 * @param {{type: string}} action - The action to apply. Distinguished by `type`; the switch below enumerates every legitimate value.
 * @returns {FeatureOptionsState} The new state.
 */
export const reducer = (state, action) => {

  // A coordinated configuration write holds the store for its duration, so an option mutation arriving inside that window is answered by returning the state
  // reference untouched - every subscriber reads a no-op, and the staging effect's dirty check finds configuredOptions still equal to the anchor and starts
  // nothing. The rule sits ahead of the switch rather than inside each arm because it is one answer about the store as a whole; see {@link HELD_ACTIONS} for
  // which actions it covers and why each is in the set.
  if((state.write.kind === "committing") && HELD_ACTIONS.has(action.type)) {

    return state;
  }

  switch(action.type) {

    case "model:loaded": {

      // Validate the mode literal before adopting it. A typo at the one dispatch site would otherwise silently disarm the global-only scope guard below, since an
      // unrecognized mode is never "global-only" and the guard would then wave through a non-global scope. Surface it loudly at the dispatch site, the same policy the
      // unknown-action default applies.
      if(![ "controller-based", "device-only", "global-only" ].includes(action.mode)) {

        throw new Error("FeatureOptionsState.reducer: model:loaded carried an unknown mode \"" + action.mode + "\".");
      }

      // Validate the catalog the same way, and for the same reason. Catalog identity is what tells a loaded store from a fresh one - see EMPTY_CATALOG above - so a
      // dispatch that installed a missing catalog would leave that signal, and everything resting on it, silently wrong while the page looked ready.
      if(!action.catalog || (typeof action.catalog !== "object")) {

        throw new Error("FeatureOptionsState.reducer: model:loaded carried no catalog.");
      }

      /* A model arrives: catalog, configuredOptions, mode, controllers populated. A load over a standing page can remove or rename the controller the user is
       * looking at, and a boot's first load can find a selection its page inherited, so every fact that names a controller is reconciled against the list this
       * load carries, honoring the rename the load declares - through the reconciliation the list-only arm below shares (see {@link reconcileControllerFacts}).
       *
       * The staged anchor seeds from the just-loaded options (pre-mutation the loaded array IS what the host holds). The initial snapshot - the revert target -
       * takes `action.initialOptions` if the dispatcher supplied it (orchestrator re-shows that detected set-equal options carry the original snapshot forward),
       * otherwise falls back to the loaded options.
       *
       * Status moves to ready only out of `loading`. A connection error ends on a clean device outcome or on a fresh page cycle and nothing else, so an
       * establishment that declared the page ready would take the frame away from the connection-error view while a plugin's controller card is rendering into it.
       *
       * The write lifecycle returns to idle unconditionally: this load installs a fresh anchor, so whatever that lifecycle held describes an anchor that no longer
       * exists.
       *
       * The empty-list sentence is recorded under the one condition that makes it meaningful, the test the device outcome applies to its own: a list with nothing
       * in it, from a result that supplied a sentence for that. Every other load writes null, so the field always describes the list this load installs.
       */
      const loaded = {

        ...state,
        armedOption: null,
        catalog: action.catalog,
        configuredOptions: action.configuredOptions,
        controllers: action.controllers,
        controllersEmptyMessage: (!action.controllers.length && action.controllersEmptyMessage) ? action.controllersEmptyMessage : null,
        initialOptions: action.initialOptions ?? action.configuredOptions,
        mode: action.mode,
        stagedAnchor: action.configuredOptions,
        status: (state.status.kind === "loading") ? { kind: "ready" } : state.status,
        write: { kind: "idle" }
      };

      return reconcileControllerFacts(state, loaded, action.rename);
    }

    case "controllers:loaded": {

      // A controller list arriving without a model - the facade's `refreshControllers()` path, which the nav view rebuilds the sidebar on. It answers for the facts
      // that name a controller exactly as a model load does, declared rename included, through the one reconciliation every list arrival shares, so a list
      // refreshed under a standing page can never leave a selection, a device list, or a pending fetch naming a key no sidebar row carries. The empty-list sentence
      // is cleared, because the page dispatches this action for a list with controllers in it, which that sentence never describes. Everything else keeps its
      // reference.
      return reconcileControllerFacts(state, { ...state, controllers: action.controllers, controllersEmptyMessage: null }, action.rename);
    }

    case "devices:requested": {

      // Mint the next monotonic fetch sequence and record it as the pending request. The sequence - not the controllerId - is the fetch identity, so two in-flight
      // fetches for the same controller (a re-click, or a click racing the initial fetch) still resolve last-request-wins. The latest request owns the pending slot;
      // an earlier in-flight fetch's outcome finds its sequence superseded when it lands.
      const seq = state.devicesRequestSeq + 1;

      return { ...state, devicesRequest: { controllerId: action.controllerId ?? null, seq }, devicesRequestSeq: seq };
    }

    case "devices:loaded": {

      // A device fetch's outcome, stamped with the sequence its `devices:requested` minted. Apply it only when it answers the pending request; a superseded or
      // seq-less outcome vanishes here so a stale continuation cannot clobber the current view, and tests can assert reference equality on the dropped path. The null
      // check is explicit: an optional-chained comparison would read undefined on both sides for a seq-less action against no pending request and wrongly apply it,
      // silently green-lighting an unpaired legacy fixture.
      if((state.devicesRequest === null) || (action.seq !== state.devicesRequest.seq)) {

        return state;
      }

      /* The pending request is answered. Record the applied sequence as the reducer's own verdict fact (dispatchers read it back to gate their follow-ups), clear the
       * pending slot, and adopt the device list with its owning controller (null in device-only mode) so the association survives a later move to global scope.
       *
       * The nothing-to-list message is recorded here too, at the same chokepoint and under the one condition that makes it meaningful: a healthy fetch that returned
       * no devices, from a plugin that named the situation. Every other outcome writes null, which is what keeps the field describing the list currently in state
       * rather than lingering from an earlier fetch - a controller that gains a device on a refetch stops being empty at the same moment its list stops being empty.
       * The failure fold below inherits that null through this spread, so a failure is never also an empty.
       */
      const applied = {

        ...state,
        devices: action.devices,
        devicesAppliedSeq: action.seq,
        devicesControllerId: action.controllerId ?? null,
        devicesEmptyMessage: (!action.error.length && !action.devices.length && action.emptyMessage) ? action.emptyMessage : null,
        devicesRequest: null
      };

      /* A clean outcome is also the one thing that can end a standing connection error, so it clears one. The error names a controller the page could not reach, and
       * a device list that just arrived is the evidence that a controller can be reached now - leaving the error up would hold the retry view over a healthy page
       * for the rest of the session, since nothing short of a full page re-entry sets `ready` otherwise.
       *
       * A device outcome moves reachability and nothing else. What is happening to the configuration write is its own field, so a fetch landing mid-write leaves
       * that lifecycle to finish on its own terms rather than answering for it. `loading` is left alone from the other end: the page has not finished booting, and
       * `model:loaded` is what declares it ready.
       */
      if(!action.error.length) {

        return (state.status.kind === "connection-error") ? { ...applied, status: { kind: "ready" } } : applied;
      }

      // A non-empty error is the connection-failure signal: the outcome carried an empty device list and the per-fetch failure message alongside it, so the status
      // moves to connection-error at this, the reducer's one fetch-failure transition, carrying the copy the dispatcher resolved with the message layered onto it.
      // Scope is not touched here - a dispatcher moves the selection separately. The copy is the dispatcher's to resolve, from the copy table with the outcome's own
      // headline or guidance winning field by field, which is how a deadline expiry renders as itself and how a plugin that told a bad credential from an
      // unreachable address sends the user after the right one, while the reducer holds no prose of its own.
      return { ...applied, status: { guidance: action.guidance, headline: action.headline, kind: "connection-error", message: action.error } };
    }

    case "scope:changed": {

      // Validate the origin literal before reading it. The takeover rule below asks only whether the move was the user's, so a dispatch that forgot its tag or
      // misspelled it would read as the framework's own move and leave a plugin's takeover standing after the user moved away from it. Surface it loudly at the
      // dispatch site, the same policy the unknown-mode check and the unknown-action default apply.
      if(![ "boot", "continuation", "user" ].includes(action.origin)) {

        throw new Error("FeatureOptionsState.reducer: scope:changed carried an unknown origin \"" + action.origin + "\".");
      }

      // Global-only mode locks the scope to global for the page's life. A dispatch carrying any other scope kind is a bug at the dispatch site - the orchestrator never
      // fires one in this mode - so surface it loudly rather than rendering a device or controller view the page mounts no navigation for.
      if((state.mode === "global-only") && (action.scope.kind !== "global")) {

        throw new Error("FeatureOptionsState.reducer: scope:changed to \"" + action.scope.kind + "\" is not permitted in global-only mode.");
      }

      /* Replace the selection pointer wholesale. The DU is atomic - controllerId, deviceId, and kind all move together so subscribers never observe a partial
       * selection state. An armed row belongs to the view that armed it, so the selection moving disarms it.
       *
       * The main-content area belongs to the selection the user chose: a plugin holding it was showing the user something about where they were, so the user moving
       * the selection gives the area back exactly as an armed row stands down. Every plugin that takes the area over needs that rule, and owning it here is what
       * spares each of them from writing it again. Only a move the user made does this, and `origin` is what says who made it. The page's own first selection of a
       * controller and a continuation onto a selected controller's row are the framework settling where the page rests rather than the user going somewhere else.
       * That first selection is the boot's, or the one a page makes when a list that held no controller gains one, and a plugin's card can be standing at each:
       * `onLoaded` runs between the boot's selection and its continuation, and a card that adds the first controller is still open when the page moves onto it.
       * Ending a takeover on a move the framework made would close a card the plugin opened before anyone moved at all.
       */
      return { ...state, armedOption: null, scope: action.scope, takeover: (action.origin === "user") ? false : state.takeover };
    }

    case "takeover:started": {

      // A plugin took the page's main-content area. The fact lives here while the node itself lives with the view that mounts it, so the two can never disagree
      // about whether the area is held. A takeover is page-lifecycle state rather than a configuration edit, which is why neither takeover action joins
      // {@link HELD_ACTIONS}: a coordinated write holds option mutations so its whole-array commit cannot be raced, and taking the content area is not one.
      // Answering an area that is already held with the state reference itself keeps a redundant dispatch from waking anything that compares by reference.
      if(state.takeover) {

        return state;
      }

      return { ...state, takeover: true };
    }

    case "takeover:released": {

      // The plugin gave the main-content area back. Nothing held is answered by reference for the same reason the arm above answers an area already held that way:
      // a handle released a second time, or released after a selection change had already taken the area back, is a no-op rather than a fresh state.
      if(!state.takeover) {

        return state;
      }

      return { ...state, takeover: false };
    }

    case "page:revealed": {

      // The boot's coordinated reveal showed the page. Until it runs, the reveal alone decides which regions appear, so the rest of the page arrives together; from
      // here on a takeover ending restores the regions it held. A cycle reveals once, so a second dispatch answers with the state reference itself.
      if(state.revealed) {

        return state;
      }

      return { ...state, revealed: true };
    }

    case "option:set": {

      // Compute the new configuredOptions via the pure transform. The transform returns a fresh array whenever it writes or drops an entry, so reference equality
      // on configuredOptions detects the change; a scoped enable of a single-valued option without value content reduces to a clear and can return the input
      // reference unchanged, which subscribers reading reference equality see as a no-op. A list is where that reduction stops: an empty value the dispatcher
      // supplied is its explicit empty selection, a state the grammar spells at either scope, so the transform composes an entry and the fresh array comes with
      // it. The catalog reference is unchanged either way, so selectors that depend only on the catalog continue to hit their caches. Any configuration mutation
      // disarms an armed row: the armed row's own commit is this very action, and a mutation elsewhere means the user moved on.
      try {

        return {

          ...state,
          armedOption: null,
          configuredOptions: applySetOption({ args: action.args, catalog: state.catalog, configuredOptions: state.configuredOptions })
        };
      } catch(error) {

        return refuseWrite(state, error);
      }
    }

    case "option:cleared": {

      // The pure transform returns the input reference unchanged when nothing matched, so the reducer's `...state, configuredOptions: ...` spread also yields a
      // state value whose configuredOptions reference equals the prior one. Subscribers reading reference equality see a no-op and skip recomputation. The
      // armed-row clear follows the same mutation-disarms rule option:set applies.
      try {

        return {

          ...state,
          armedOption: null,
          configuredOptions: applyClearOption({ args: action.args, catalog: state.catalog, configuredOptions: state.configuredOptions })
        };
      } catch(error) {

        return refuseWrite(state, error);
      }
    }

    case "option:armed": {

      // A value option's checkbox gesture opened its input without a value to persist: the row renders enabled and takes typing, while the configuration stays
      // untouched until a value commits. One row at most is armed, so arming a second row implicitly stands the first down.
      return { ...state, armedOption: action.option };
    }

    case "option:disarmed": {

      // The armed row stood down without a value committing - the input emptied out, or the user unchecked the row. A no-op when nothing is armed.
      return { ...state, armedOption: null };
    }

    case "options:reset": {

      // Wipe every configured option. A fresh empty array is what makes reference equality report the change, and a configuration that was already empty has no
      // change to report, so it keeps the reference it holds: the wipe and the nothing-to-wipe case are told apart by whether anything was configured, which is
      // what lets every subscriber reading reference equality treat a redundant reset as the no-op it is. The initial snapshot and the anchor are untouched -
      // revert and staging failure still have their respective rollback targets. Disarming happens either way, because standing a row down is the arm's other
      // job and is independent of whether the wipe found anything to remove.
      return { ...state, armedOption: null, configuredOptions: state.configuredOptions.length ? [] : state.configuredOptions };
    }

    case "model:reverted": {

      // Restore configuredOptions to the at-show() snapshot. The snapshot reference is reused as-is - subsequent option:set / option:cleared mutations will fork
      // it via the pure transforms, so the snapshot stays stable for the next revert. The revert is a configuration mutation, so it disarms like any other.
      return { ...state, armedOption: null, configuredOptions: state.initialOptions };
    }

    case "filter:changed": {

      // Partial update: action fields override; absent fields preserve. The action shape carries optional `query` and `mode` so callers can update one axis without
      // touching the other. A new filter object is allocated so reference equality reflects the change.
      return {

        ...state,
        filter: {

          mode: action.mode ?? state.filter.mode,
          query: action.query ?? state.filter.query
        }
      };
    }

    case "staging:started": {

      // The write lifecycle moves to staging, carrying the snapshot that is in flight. Reachability is a separate fact and keeps its reference, so a stage entering
      // flight over a controller the page could not reach leaves that error standing for the view that owns it.
      return { ...state, write: { kind: "staging", snapshot: action.snapshot } };
    }

    case "staging:succeeded": {

      // The in-flight snapshot was accepted by the host. Promote it to the anchor so any subsequent rollback (after a future failure) restores to this state, and
      // return the write lifecycle to idle.
      return { ...state, stagedAnchor: action.snapshot, write: { kind: "idle" } };
    }

    case "staging:failed": {

      // Final-attempt failure with no superseding mutation. Roll configuredOptions back to the last state the host accepted so memory matches it, and move the
      // write lifecycle to staging-error, carrying the error that ended the stage. The rollback is a configuration mutation, so it disarms too.
      return { ...state, armedOption: null, configuredOptions: state.stagedAnchor, write: { error: action.error, kind: "staging-error" } };
    }

    case "commit:started": {

      /* A coordinated configuration write is asking for the store, and every entry condition has to hold before it gets it. A model must be loaded, because a
       * placeholder store has no configuration worth bracketing; no write may be under way, because a stage already in flight or a hold already taken has its
       * own claim on what the store holds; and configuredOptions must still equal the anchor, because a dirty store has an edit the page has not written yet and
       * a coordinated write would strand it. A condition failing returns the state reference untouched, and the dispatcher reads `write.kind` back as the
       * verdict - the same shape a device fetch's dispatcher reads `devicesAppliedSeq` for - so the entry rule is stated here once and nowhere else.
       *
       * A recorded `staging-error` is not a claim and does not refuse. The rollback that produced it left configuredOptions equal to the anchor with nothing in
       * flight, so such a store is as ready for a coordinated write as an idle one; what it carries is a failure the user has already been shown, and only a
       * later edit or a fresh model ever clears it. Refusing on it would let one failed stage turn away every coordinated write for the rest of the session.
       *
       * What a lifecycle read does and does not say is worth being exact about: it reflects the last staging transition the store was told about, and a drain
       * still waiting out its debounce has dispatched nothing yet. A caller therefore drains the staging effect first and only then dispatches this action.
       *
       * The entry also disarms. An armed row is an edit in progress, and the hold ends it rather than leaving a live-looking input the reducer would refuse to
       * take a value from.
       */
      if((state.catalog === EMPTY_CATALOG) || [ "committing", "staging" ].includes(state.write.kind) ||
        (state.configuredOptions !== state.stagedAnchor)) {

        return state;
      }

      return { ...state, armedOption: null, write: { kind: "committing" } };
    }

    case "commit:failed": {

      // The coordinated write ended without a model arriving to replace the page's own, so the hold lifts and option mutations are accepted again. Everything
      // else keeps its reference: the hold changed nothing but the write lifecycle, so there is nothing else to put back. A dispatch from any other write state
      // is not this hold's ending and returns the state reference untouched. The successful ending is a `model:loaded`, which returns the lifecycle to idle on
      // its own terms.
      if(state.write.kind !== "committing") {

        return state;
      }

      return { ...state, write: { kind: "idle" } };
    }

    case "connection:error": {

      // A bounded page await other than the device fetch failed before the page could render. The orchestrator dispatches this with the full display copy for the
      // connection-error view (headline, guidance, message), resolved from the copy table; the devices:loaded failure transition is the other route into this variant.
      return { ...state, status: { guidance: action.guidance, headline: action.headline, kind: "connection-error", message: action.message } };
    }

    default: {

      // Unknown action: bug at the dispatch site. Surface loudly rather than silently ignore - the user's reported "UI didn't update" stack trace is more useful
      // than a months-later realization that a typo was eating dispatches.
      throw new Error("FeatureOptionsState.reducer: unknown action type \"" + action.type + "\".");
    }
  }
};
