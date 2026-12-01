/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * featureOptions.ts: Hierarchical feature option capabilities for use in plugins and applications.
 */

/**
 * A hierarchical feature option system for plugins and applications.
 *
 * The module exports two complementary surfaces:
 *
 *   - **Pure functional core.** Catalog and config indices ({@link CatalogIndex}, {@link ConfigIndex}) carry every derived view of the catalog and configured options;
 *     pure builders ({@link buildCatalogIndex}, {@link buildConfigIndex}) construct them from raw inputs; pure transforms ({@link applySetOption},
 *     {@link applyClearOption}, {@link normalizeConfiguredOptions}) compute new configured-options arrays without mutation; pure queries ({@link resolveScope},
 *     {@link resolveValueDefault}, {@link resolveValueList}, {@link getDefaultValue}, {@link isValueOption}, {@link hasValueContent}, {@link optionExists},
 *     {@link isDependencyMet}, {@link expandOption}, {@link enumerateConfiguredEntries}) answer scope-aware questions over those indices. This is the single
 *     source of truth for option-array semantics, consumed wherever immutable state is the discipline (reducer-driven UIs, server-side renderers, time-travel
 *     debuggers, future consumers we have not built yet).
 *
 *   - **Imperative class façade.** {@link FeatureOptions} bundles a {@link CatalogIndex}, a configured-options array, and a {@link ConfigIndex} into one object whose
 *     mutating methods (`setOption` / `clearOption` / the setters) delegate to the pure transforms internally. This is the legacy-friendly surface used by every
 *     plugin's Node-side code; the class's public API surface is identical to the pure-function core it delegates to.
 *
 * Two surfaces, one set of semantics. The class is a convenience over the pure functions, not a parallel implementation.
 *
 * ### The configured-options entry grammar
 *
 * A configured option is one string. `Enable.Motion.Detect` and `Disable.Motion.Detect.ABC123` address a boolean option globally and at a scope; the segment after
 * the option name, when present, is a device or controller id.
 *
 * A value-centric option carries its value behind a payload delimiter, which is the canonical form and the only form written by
 * {@link FeatureOptions.setOption | setOption}:
 *
 * ```
 * Enable.Audio.Volume=50                          a global value
 * Enable.Audio.Volume.Kitchen=St. Cecilia's Mix   a scoped value
 * ```
 *
 * Everything ahead of the first "=" is the address and everything behind it is the value, so a value is free-form: periods, interior spaces, and further "="
 * characters all pass through untouched, and only the first "=" splits. Giving the payload its own delimiter is what lets dots address and nothing else.
 *
 * Whitespace around the delimiter is tolerated - `Enable.Audio.Volume.Kitchen = 50` reads exactly as the tight form - because the address is right-trimmed and
 * the value trimmed. The one thing this puts out of reach is a value with leading or trailing spaces, which the writer already excludes by trimming what it
 * composes. The tolerance reaches only around "="; dots stay exact, so a space after a dot is part of the id.
 *
 * The delimiter claims an entry only when the canonical reading holds together end to end: the address ahead of the "=" must be the option name alone or the
 * option name plus a single dot-free id, and a scoped payload must carry content - at least one character that is not the delimiter itself (see
 * {@link hasValueContent}, which also explains why the value domain draws that line). An entry that fails either test reads under the legacy dot grammar
 * instead, with the "=" as ordinary value text: `Enable.Security.Key.AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=` ends in a bare delimiter that carries
 * nothing, so the whole tail stays a legacy global value, trailing "=" intact. One consequence is that {@link FeatureOptions.setOption | setOption} stores a
 * value-centric option holding a single value at a device or controller scope only with a value - the composer writes no scoped spelling for "enabled here, nothing
 * given" - so it reduces that request to clearing the scope.
 *
 * An option declaring {@link FeatureOptionEntry.multiple} is the exception, because for a list "on, with nothing selected" is a selection like any other and has
 * to be tellable from the bare enable that resolves the option's default. Its zero-length payload therefore reads canonically at either scope, so
 * `Enable.Motion.SmartDetect=` and `Enable.Motion.SmartDetect.ABC123=` each store the empty selection. The exception reaches the empty payload alone: an all-"="
 * payload is base64-padding-shaped and stays with the legacy reading for every option.
 *
 * The older form, where a value was simply the last dot-separated segment (`Enable.Audio.Volume.50`), still parses so hand-authored configurations keep working;
 * {@link normalizeConfiguredOptions} rewrites entries into the canonical form as configurations are saved.
 *
 * ### Declared scopes
 *
 * A catalog entry may name the levels it belongs to through {@link FeatureOptionEntry.scopes}, in the `controller | device | global` vocabulary this module
 * already speaks. The declaration is enforced at every framework-owned surface: {@link resolveScope} walks only the declared levels, the parser reads a legacy
 * bare segment on an option declaring no global level as the scope it names, the webUI renders an option's row only on views the declaration admits, and the
 * webUI's inheritance probe consults it too, so a click-time prediction and resolution always agree. An entry that declares nothing is valid at every level, which
 * is what lets a plugin narrow its catalog one entry at a time.
 *
 * @module
 */
import type { HomebridgePluginLogging, Nullable } from "./util.ts";
import { formatBps, formatBytes, formatMs, formatPercent, formatSeconds } from "./formatters.ts";
import { readOptionsSetting } from "./featureOptions-setting.ts";

/**
 * Named built-in formatters available to {@link FeatureOptionEntry.render}. The string literals double as discoverable, autocomplete-friendly names and as the
 * lookup keys into the registry that resolves them at catalog-rebuild time. Storing the catalog's renderer declaration as a string (rather than a function reference)
 * preserves the catalog's data-only shape so it stays JSON-serializable when every option uses a named formatter; the function escape hatch on `render` remains
 * available for bespoke needs that the registry does not cover.
 *
 * The set targets the unit categories that recur across plugin catalogs: bitrate (in either of the two common storage conventions), data size, percentages, and
 * durations. Extend the union when a new format is genuinely shared across multiple plugins. Resist adding a formatter speculatively - the function escape
 * hatch already covers one-off needs, and an unused formatter is dead surface that downstream plugins still see in their IDE autocomplete.
 *
 * @category Feature Options
 */
export type FeatureOptionFormatter = "bps" | "bytes" | "kbps" | "ms" | "percent" | "seconds";

// The lookup table the catalog-index builder consults to resolve a string-named renderer to the function that implements it. Plugin-side formatting logic that
// would otherwise be duplicated across every plugin (each one reaching into util.ts to wrap formatBps for their bandwidth option, etc.) lives here once - any
// improvement to a built-in formatter's behavior propagates to every plugin that opts into the name. Adding a new formatter is a two-line change: extend the type
// union above and add a row here.
//
// The registry is module-scope and not exported. Per-plugin customization belongs in the function escape hatch on `render`; there is deliberately no API to mutate
// the shared registry, which would create initialization-order bugs and let test fixtures leak across files.
const BUILT_IN_FORMATTERS: Readonly<Record<FeatureOptionFormatter, (value: string) => string>> = {

  // Bitrate stored as bits per second. Delegates to formatBps which selects the right human-readable magnitude (bps / kbps / Mbps).
  bps: (value: string): string => formatBps(Number.parseFloat(value)),

  // Byte count rendered as bytes / KB / MB / GB via the 1024-based convention every operating system uses for file and buffer sizes.
  bytes: (value: string): string => formatBytes(Number.parseFloat(value)),

  // Bitrate stored as kilobits per second. We scale into bits and reuse formatBps so the magnitude selection stays identical to the bps formatter - the only
  // difference between bps and kbps is the storage convention the plugin chose, never the displayed form.
  kbps: (value: string): string => formatBps(Number.parseFloat(value) * 1000),

  // Duration stored as milliseconds. formatMs promotes through ms / s / min / hr / day based on magnitude.
  ms: (value: string): string => formatMs(Number.parseFloat(value)),

  // Percentage rendered through the shared formatPercent helper so the precision policy stays uniform across every formatter in the registry - whole numbers carry
  // no decimal, fractional values get one decimal place.
  percent: (value: string): string => formatPercent(Number.parseFloat(value)),

  // Duration stored as seconds. formatSeconds promotes through s / min / hr / day based on magnitude.
  seconds: (value: string): string => formatSeconds(Number.parseFloat(value))
};

// Resolve a built-in formatter by name. Accepts an arbitrary string (not just a `FeatureOptionFormatter` literal) so the lookup naturally returns `undefined` when a
// caller bypasses the type system - via JS, an `as` cast, or an out-of-date type definition - and passes an unrecognized name. Encapsulating the type-widening cast
// here keeps the call site clean and names the intent: "look up a registered formatter by name; the result may not exist." Without the widening at this single
// boundary, TypeScript narrows the literal-keyed indexing tightly enough that the runtime safety check at the call site looks dead, and the runtime guard would either be
// suppressed (silently weakening defense against JS callers) or removed (allowing the silent-fallback failure mode the design exists to prevent).
function resolveBuiltInFormatter(name: string): ((value: string) => string) | undefined {

  return (BUILT_IN_FORMATTERS as Readonly<Record<string, (value: string) => string>>)[name];
}

/**
 * The scope levels at which a feature option may be configured, and the vocabulary a catalog entry uses to declare where it belongs. These are the same levels
 * {@link resolveScope} walks: {@link OptionScope} is this union plus the `"none"` outcome resolution reports when nothing was configured anywhere, so the
 * declaration side and the resolution side read from one vocabulary and cannot drift apart.
 */
export type FeatureOptionScope = "controller" | "device" | "global";

/**
 * One selectable choice a value-centric option offers: what the editor shows, and what the configuration stores when the user picks it. A catalog declares its
 * choices inline on {@link FeatureOptionEntry.choices}, or names a source the plugin's webUI registers and that derives the list from the device in view.
 *
 * {@link isValidChoice} is what makes a choice legal, and it is the one rule both sides answer to: {@link buildCatalogIndex} applies it to every inline choice at
 * catalog-build time, and the webUI's projection applies it to whatever a source returns at resolve time.
 *
 * @property label - The text the editor shows for this choice.
 * @property value - The text the configuration stores when this choice is picked.
 *
 * @category Feature Options
 */
export interface FeatureOptionChoice {

  label: string;
  value: string;
}

/**
 * The one reserved spelling of a default meaning "every member of this option's domain", declared on a `multiple` option that also declares
 * {@link FeatureOptionEntry.choices}. A domain a source derives from a device record cannot be enumerated in the catalog, so a multi-select over one has no other
 * way to say that everything is selected to begin with, and an empty default faked into that role would leave the editor's boxes describing a selection the
 * resolution does not have.
 *
 * It is catalog data and nothing else. The editor never writes it into the configuration - a user's edit stores the explicit list, and a selection covering the
 * whole domain clears the entry so the option resumes tracking that domain - while a Node-side read expands it against a domain through {@link selectValues}. It
 * has no meaning on an option that is not `multiple` or declares no choices, and {@link buildCatalogIndex} rejects both declarations.
 *
 * @category Feature Options
 */
export const ALL_CHOICES = "*";

/**
 * Entry describing a feature option.
 *
 * @property choices         - Optional. The list of values this option offers, which makes its editor a picker rather than a free-text field. A string names a
 *                             source the plugin's webUI registers in its `ui.choices` bag; an array is a fixed list declared inline. Either way the editor offers
 *                             the list and the configuration stores the chosen value, or values for a `multiple` option. Storage and scope resolution never
 *                             consult it, {@link FeatureOptions.value} reads it only through a followed default (see `defaultFrom`), and parsing consults it at one
 *                             point alone: a legacy `Enable.Option.segment` entry reads its single trailing segment against the declaration, an inline member as the
 *                             value and any other legal identifier as the scope it names, so declaring `choices` changes how such an entry parses. A source
 *                             resolver receives the controller, the device (undefined at global and controller scope), and the option, and returns the list for
 *                             that context; it must be a pure, cheap function of those three, since it runs on every projection recompute - the same cadence as
 *                             the webUI's `validOption`. A string naming a source no resolver answers to fails the webUI at catalog load. An inline list is
 *                             validated here at catalog build, members and default alike; a source-backed default cannot be, because the domain it draws on
 *                             exists only on the page that holds the device record.
 * @property default         - Default enabled/disabled state for this feature option.
 * @property defaultFrom     - Optional. Another choice option in this category, named relative to the category as `group` names its parent, whose selection is
 *                             this option's default. While this option stores no selection of its own, every read that answers its default answers that option's
 *                             selection, read as a plugin reads it at the same identity and over the same domain (see {@link resolveValueDefault}), and
 *                             `defaultValue` answers whenever that selection is empty. {@link FeatureOptions.valueList}, {@link FeatureOptions.value} and the
 *                             settings page all follow it, while {@link FeatureOptions.valueDefault} keeps answering the declaration. An option that is off by
 *                             default follows while it is off, and enabling it stores the selection it shows at that moment, so from then on it stays put. The
 *                             option it names declares the same `choices`, a single choice follows no `multiple` one, and no chain of links leads back to where it
 *                             started; {@link buildCatalogIndex} refuses anything else.
 * @property defaultValue    - Optional. Default value for value-based feature options. On an option declaring `defaultFrom`, the default that answers whenever the
 *                             option it follows selects nothing.
 * @property description     - Description of the feature option for display or documentation.
 * @property group           - Optional. Grouping/category for the feature option.
 * @property includes        - Optional. Another choice option in this category, named as `defaultFrom` names one, whose selection this option always includes. It
 *                             states a rule the plugin enforces: the settings page shows that option's selected members ticked and locked in this option's list
 *                             and the generated documentation states the rule, while no read applies it - {@link FeatureOptions.valueList} answers this option's
 *                             own selection, and a disabled option still reads empty. The page never writes an included member into this option's stored list
 *                             and never removes one the list already holds. Declared on a `multiple` option whose `choices` match the named option's;
 *                             {@link buildCatalogIndex} refuses anything else.
 * @property inputSize       - Optional. Width, in characters, of a field the user TYPES a value into. Defaults to 5. Every such field reads it - the free-text
 *                             field, the masked field a `secret` declares, and the field a list editor takes its next entry in - while a control that OFFERS a
 *                             list sizes itself to the members it holds and reads nothing here.
 * @property meta            - Optional. An opaque, plugin-private annotation channel the core never interprets. HBPU's types deliberately cannot see inside `TMeta`;
 *                             the value is carried verbatim through the catalog and forwarded to the documentation renderer's closures (the only surface that knows its
 *                             concrete shape). This mirrors the OpenAPI `x-*` extension discipline, made type-safe: a plugin parameterizes the entry with its own
 *                             annotation type, the core treats it as `unknown`, and the round-trip stays structurally unchanged rather than a naming convention.
 * @property multiple        - Optional. True declares the option's value a LIST rather than a single value, stored in the shared list grammar as one comma-joined
 *                             string ({@link parseValueList} and {@link formatValueList} are the pair that reads and writes it). With `choices` the editor is a
 *                             checkbox group over the offered list; without them it is a free-form list the user builds entry by entry. With `choices` the default
 *                             may be {@link ALL_CHOICES}, standing for every member of the option's domain. The engine sees one string throughout, which
 *                             {@link FeatureOptions.valueList} is the read that splits, and the declaration reaches the grammar in one place: a list can be
 *                             explicitly empty, so a zero-length payload stores that selection at either scope rather than reading as no value at all.
 * @property name            - Name of the feature option (used in option strings).
 * @property render          - Optional. Maps the raw stored value of a value-centric option to a display string. Either a {@link FeatureOptionFormatter} string naming
 *                             a built-in formatter (preferred when the format already exists in the registry, since this keeps the enclosing catalog JSON-serializable
 *                             and lets every plugin share one implementation) or an inline function for bespoke formatting the registry does not cover. Consulted by
 *                             {@link FeatureOptions.logFeature} when emitting deviation lines so the catalog stays the single source of truth for how an option's
 *                             value renders; ignored for plain boolean options. When absent, values render as the raw string returned by {@link FeatureOptions.value}.
 *                             An unrecognized formatter name throws at catalog-rebuild time, surfacing the misconfiguration loudly rather than silently producing the
 *                             raw-value fallback.
 * @property scopes          - Optional. The scope levels this option may be configured at - one or more of them, named in the {@link FeatureOptionScope} vocabulary.
 *                             Absent means every level, which is what an entry that declares nothing gets. Declared, it is true at every surface the framework
 *                             owns: the option renders only on views the declaration admits - a global view needs `"global"`, a controller view needs `"controller"`,
 *                             and a device view needs either `"controller"` or `"device"` - it resolves only at the declared levels, and a row inherits from a higher
 *                             scope only through them. What you cannot resolve, you are neither offered nor promised through inheritance. Which devices see a
 *                             device-view row stays with the plugin's `validOption`, refining the rows the declaration already admits. Declare consistent levels
 *                             across a group: a child's dependency check resolves the PARENT's option, so a parent declared narrower than its children ignores parent
 *                             configuration at exactly the levels the children are still editable from. The tuple is non-empty by construction, since an option
 *                             declaring no level at all would render nowhere and resolve nowhere. Dropping `"global"` from a declaration also changes how a legacy
 *                             entry parses: a single trailing segment, `Enable.Option.ABC`, reads as the scope it names rather than as a global value.
 * @property secret          - Optional. True declares that the option's value is a secret the settings page must not display in clear text by default: the field
 *                             renders masked, with a reveal the user operates when they want to read or check what they typed. Presentation only - parsing, storage,
 *                             scope resolution, and the documentation renderer treat a secret option exactly like any other value option, and its value lands in
 *                             `config.json` as plain text like every other value. What the masking buys is protection from someone reading the settings page over
 *                             the user's shoulder; it is not secrecy at rest, and a plugin handling real credentials should say so in the option's description.
 * @property style           - Optional. How a single choice offers its list on the settings page - `"dropdown"` for a select, `"radio"` for a group of radio
 *                             buttons - overriding the presentation the editor picks on its own: a short inline list reads as a radio group, while a longer one
 *                             or a list a source derives per device reads as a dropdown. Presentation only, exactly as `secret` is: neither the declaration nor
 *                             the automatic pick changes what is stored, the entry grammar, or anything the engine resolves. Declared without `choices`, or on a
 *                             `multiple` option, it is a catalog error - the first has no list to present and the second has a presentation of its own.
 *
 * @typeParam TMeta - The concrete type of the opaque {@link FeatureOptionEntry.meta} annotation. Defaults to `unknown`, so a bare `FeatureOptionEntry` (the form every
 *                    existing core consumer uses) resolves to `FeatureOptionEntry<unknown>` and stays assignable to the parameterized form, keeping the core non-generic.
 *
 * @example
 *
 * ```ts
 * // An irrigation plugin whose controllers own zones. Exposing a zone is meaningful for the controller as a whole and for each zone beneath it; a per-zone runtime
 * // cap is a zone-level concern, so declaring it device-only keeps it off the account-wide page where one save would have applied it to every zone at once.
 * const options: Record<string, FeatureOptionEntry[]> = {
 *
 *   Zone: [
 *
 *     { default: true, description: "Expose this zone in HomeKit.", name: "Enable", scopes: [ "controller", "device" ] },
 *     { default: false, defaultValue: 300, description: "Maximum zone runtime, in seconds.", name: "Runtime", scopes: ["device"] }
 *   ]
 * };
 * ```
 */
export interface FeatureOptionEntry<TMeta = unknown> {

  choices?: string | readonly FeatureOptionChoice[];
  default: boolean;
  defaultFrom?: string;
  defaultValue?: number | string;
  description: string;
  group?: string;
  includes?: string;
  inputSize?: number;
  meta?: TMeta;
  multiple?: boolean;
  name: string;
  render?: FeatureOptionFormatter | ((value: string) => string);
  scopes?: readonly [FeatureOptionScope, ...FeatureOptionScope[]];
  secret?: boolean;
  style?: "dropdown" | "radio";
}

/**
 * One column of a {@link FeatureOptionTable}: an option of the table's category and the short heading its column shows.
 *
 * @property label  - The heading the column shows above its cells, beside the option's enable checkbox. The option's full description shows beneath the table,
 *                    opening with this heading.
 * @property option - The option the column lays out, named relative to the category as `group` names a parent.
 *
 * @category Feature Options
 */
export interface FeatureOptionTableColumn {

  label: string;
  option: string;
}

/**
 * A table of choice options on the settings page, declared on a {@link FeatureCategoryEntry}. Its columns are options of the category sharing one list of choices,
 * and its rows are that list's members, a list option's cells checkboxes and a single choice's cells radio buttons, so several options over one list read as one
 * grid. The table renders where the first of its options the page offers would render, and its options render nowhere else.
 *
 * A table is layout and nothing more: each option keeps its own enable state, stored entry, scope resolution and documentation row, and a configuration reads
 * exactly as it would without the table.
 *
 * @property columns     - The columns, in the order the table lays them out.
 * @property description - The table's caption.
 * @property rowLabel    - The heading over the column of row labels, naming what the rows are.
 *
 * @category Feature Options
 */
export interface FeatureOptionTable {

  columns: readonly [FeatureOptionTableColumn, ...FeatureOptionTableColumn[]];
  description: string;
  rowLabel: string;
}

/**
 * Entry describing a feature option category.
 *
 * @property description     - Description of the category.
 * @property meta            - Optional. An opaque, plugin-private annotation channel the core never interprets, mirroring {@link FeatureOptionEntry.meta} so the
 *                             category side carries the same typed extension path; the documentation renderer forwards it to the category-scope closure, and the
 *                             core treats it as `unknown` throughout.
 * @property name            - Name of the category.
 * @property tables          - Optional. The {@link FeatureOptionTable}s the settings page lays this category's choice options out in. Every column names a choice
 *                             option of this category declaring no `style`, the columns of one table declare the same `choices` (one source name, or inline lists
 *                             equal in value, label and order), an option heads one column of one table, and no heading, caption or row label is empty;
 *                             {@link buildCatalogIndex} refuses anything else. The generated documentation reads the same with or without them.
 *
 * @typeParam TMeta - The concrete type of the opaque {@link FeatureCategoryEntry.meta} annotation. Defaults to `unknown` for the same backward-compatibility reason as
 *                    {@link FeatureOptionEntry}: a bare `FeatureCategoryEntry` resolves to `FeatureCategoryEntry<unknown>` and stays assignable to the typed form.
 */
export interface FeatureCategoryEntry<TMeta = unknown> {

  description: string;
  meta?: TMeta;
  name: string;
  tables?: readonly FeatureOptionTable[];
}

/**
 * Describes all possible scope hierarchy locations for a feature option. The configurable levels are {@link FeatureOptionScope}, shared with the catalog entry's
 * `scopes` declaration; `"none"` is the resolution-only outcome saying no configured entry matched at any level and the catalog default applied.
 */
export type OptionScope = FeatureOptionScope | "none";

/**
 * Resolved view of a feature option through the scope hierarchy. Captures the scope where the option was found, whether it's enabled, and the raw string value for
 * value-centric options. This single traversal result serves both boolean queries and value queries, eliminating duplicate scope walks. Returned by
 * {@link resolveScope}.
 *
 * @property enabled         - The resolved enabled state at the highest-precedence scope where the option was found.
 * @property optionValue     - The raw string value when a value-centric option was set with an explicit value at the resolved scope. Absent otherwise.
 * @property scope           - The scope where the option resolved, or "none" when no explicit entry was found at any scope.
 */
export interface ResolvedOptionEntry {

  enabled: boolean;
  optionValue?: string;
  scope: OptionScope;
}

/**
 * One configured entry's reading of a single feature option: where it sits, what it says, and the value it carries when it carries one. Yielded by
 * {@link enumerateConfiguredEntries}, one record per entry that addresses the option.
 *
 * Distinct from {@link ResolvedOptionEntry}, which answers "what applies here" after walking the hierarchy. This answers "what did the user write", entry by
 * entry, with no precedence applied and no catalog default substituted.
 *
 * @property enabled - True for an `Enable` entry, false for a `Disable` entry.
 * @property id      - The device or controller identifier the entry addresses, in the casing the entry carried. The empty string for a global entry.
 * @property value   - The raw value the entry carries, in the casing the entry carried. Absent when the entry carries none - a boolean option, a `Disable`, or a
 *                     bare enable of a value option. Present and empty for a canonical entry whose payload is empty, which is the same reading the lookup index
 *                     registers for it.
 *
 * @category Feature Options
 */
export interface ConfiguredOptionEntry {

  enabled: boolean;
  id: string;
  value?: string;
}

/**
 * One configured entry's reading at a scope: the option it addresses, beside everything {@link ConfiguredOptionEntry} carries. Yielded by
 * {@link enumerateScopeEntries}, one record per reading an entry has at the identifier being asked about.
 *
 * A scope walk asks a different question than a per-option walk - "what did the user configure for this identity", across the whole catalog - so the option each
 * record names is the part {@link ConfiguredOptionEntry} has no room for. One raw entry reads at one identifier, so a walk of that identifier reports it once and
 * a walk of any other reports it not at all.
 *
 * @property option - The catalog option the reading addresses, in the casing the entry carried. Every engine call that takes an option name folds case, so this
 *                    hands straight back to {@link FeatureOptions.setOption} or {@link FeatureOptions.scope}.
 *
 * @category Feature Options
 */
export interface ConfiguredScopeEntry extends ConfiguredOptionEntry {

  option: string;
}

/**
 * One entry that left a {@link FeatureOptionEntry.multiple} option's configured list between two configured-options snapshots. Yielded by
 * {@link removedListEntries}, one record per option-and-scope pair that lost at least one entry.
 *
 * @property entries - The entries present in the earlier snapshot's list and absent from the later one, in the earlier list's order. Never empty -
 *                     {@link removedListEntries} emits a record only when at least one entry was removed.
 * @property id      - The scope identifier the entries were configured at, in the same form {@link ConfiguredOptionEntry.id} uses - the empty string for the
 *                     global scope.
 * @property option  - The catalog option whose list lost the entries, in the catalog's own casing.
 *
 * @category Feature Options
 */
export interface RemovedListEntry {

  entries: readonly [string, ...string[]];
  id: string;
  option: string;
}

/**
 * Immutable derived index over the catalog inputs ({@link FeatureCategoryEntry}[] + the options map). Every field except `categories` / `options` is derived from
 * those two; the index bundles them with their derivations so a single value carries everything any caller needs to make catalog-level decisions in O(1).
 *
 * The index is built once per catalog at {@link buildCatalogIndex}; it is unchanged across configured-options mutations, so a consumer that holds a stable
 * reference can rely on its query results until the catalog itself changes. The {@link FeatureOptions} class holds one internally; consumers driving reducers
 * directly hold it as state and reuse it across every dispatch that does not touch the catalog.
 *
 * @property categories             - The raw category list, preserved for callers that need to iterate it (rendering, validation, log enumeration).
 * @property defaults               - Lowercased-key map from canonical option name (the form {@link expandOption} produces) to its catalog-declared default.
 * @property followedOptions        - Lowercased-key map from the canonical name of an option declaring {@link FeatureOptionEntry.defaultFrom} to the expanded name of
 *                                    the option it follows, composed at catalog build from the category-relative name the link declares, so every read of a
 *                                    followed default finds that option in O(1) and none composes its name again. The value keeps the catalog's own casing, as
 *                                    `groupParents` does. Empty for a catalog declaring no `defaultFrom`.
 * @property groupParents           - Lowercased-key reverse index from a child option's canonical name to its parent group's expanded name. The value keeps the
 *                                    catalog's own casing, which is the spelling scope resolution and the webUI read it back as.
 * @property groups                 - Forward index from a parent group's expanded name to its child options' expanded names.
 * @property includedOptions        - Lowercased-key map from the canonical name of an option declaring {@link FeatureOptionEntry.includes} to the expanded name of
 *                                    the option whose selection it includes, composed and cased as `followedOptions` is. Empty for a catalog declaring no
 *                                    `includes`.
 * @property multipleOptionNames    - Every {@link FeatureOptionEntry.multiple} option's expanded name, in the catalog's own casing and declaration order,
 *                                    precomputed so a consumer asking which options store a list needs no second walk of the categories and options maps.
 * @property options                - The raw options map, preserved alongside categories for the same reason.
 * @property optionsByName          - Lowercased-key map from canonical option name to the raw catalog entry, the general per-option lookup for any consumer that
 *                                    needs the entry itself rather than one of the derivations beside it. Keyed exactly as `valueOptions` is, so one key
 *                                    discipline serves every registry on the index. It is named for what it holds because `entries` already means a category's
 *                                    projected rows in the webUI's vocabulary.
 * @property renderers              - Lowercased-key map from canonical option name to its resolved value renderer (built-in or inline function). Built-in names
 *                                    that fail to resolve throw at index-build time rather than degrading silently at log time.
 * @property scopes                 - Lowercased-key map from canonical option name to the scope levels its catalog entry declares. An option that declares nothing
 *                                    has no key here, which is how the absent-means-every-level default stays free: the lookup returns `undefined` and every
 *                                    consumer reads that as "no restriction." See {@link FeatureOptionEntry.scopes}.
 * @property sortedValueOptionNames - The keys of `valueOptions`, sorted longest-first, cached so the parser can do its greedy-prefix match without re-sorting on
 *                                    every Enable-entry parse.
 * @property tableColumns           - Lowercased-key map from the canonical name of an option a {@link FeatureCategoryEntry.tables} declaration lays out to its
 *                                    column and its table, each the declaration itself held by reference as `optionsByName` holds entries, so the settings page
 *                                    finds an option's table and the heading its column shows in O(1). Empty for a catalog declaring no table.
 * @property valueOptions           - Lowercased-key map from canonical option name to its declared default value. The presence of a key in this map is the SSOT
 *                                    for "this option is value-centric."
 */
export interface CatalogIndex {

  readonly categories: readonly FeatureCategoryEntry[];
  readonly defaults: Readonly<Record<string, boolean>>;
  readonly followedOptions: Readonly<Record<string, string>>;
  readonly groupParents: Readonly<Record<string, string>>;
  readonly groups: Readonly<Record<string, readonly string[]>>;
  readonly includedOptions: Readonly<Record<string, string>>;
  readonly multipleOptionNames: readonly string[];
  readonly options: Readonly<Record<string, readonly FeatureOptionEntry[]>>;
  readonly optionsByName: Readonly<Record<string, FeatureOptionEntry>>;
  readonly renderers: Readonly<Record<string, (value: string) => string>>;
  readonly scopes: Readonly<Record<string, readonly FeatureOptionScope[]>>;
  readonly sortedValueOptionNames: readonly string[];
  readonly tableColumns: Readonly<Record<string, { column: FeatureOptionTableColumn; table: FeatureOptionTable }>>;
  readonly valueOptions: Readonly<Record<string, number | string | undefined>>;
}

/**
 * Immutable lookup index over the configured-options array. Each lookup key is either the raw lowercased tail of an Enable/Disable entry (always present) or a
 * derived value-key for value-centric Enable entries that carry a value. First-write-wins semantics on collision so the earliest entry in the
 * configured-options array takes precedence over later duplicates - a user hand-editing config and accidentally listing an option twice gets the natural
 * "first one is canonical" semantic.
 *
 * Built by {@link buildConfigIndex} from a `CatalogIndex` plus the configured-options array; consumed by {@link resolveScope} and {@link optionExists} to answer
 * scope-aware questions in O(1).
 */
export type ConfigIndex = ReadonlyMap<string, Readonly<{ enabled: boolean; value?: string }>>;

/**
 * Arguments for {@link applySetOption} and {@link FeatureOptions.setOption}. Carries the full mutation intent: the option key, optional scope id, enabled state,
 * and optional value for value-centric options.
 *
 * @property enabled - True to enable, false to disable.
 * @property id      - Optional device or controller scope identifier. Omit to address the global scope. An identifier carrying a period or an equals sign, or one
 *                     whose composed address names another catalog option, is refused rather than written - see {@link composeScopeId}, which composes a
 *                     controller-qualified identifier under the same rule.
 * @property option  - Feature option to set (case-insensitive).
 * @property value   - Optional value for value-centric options. Honored only when `enabled` is true and the option is value-centric. Free-form at either scope:
 *                     the composed entry carries it behind a payload delimiter, trimmed of surrounding whitespace, and it persists only when content survives the
 *                     trim (see {@link hasValueContent}). At a device or controller scope an enable without value content reduces to clearing the scope, because
 *                     a scoped entry storing a single value always carries one. Supplying the empty string for a {@link FeatureOptionEntry.multiple} option is
 *                     the one value without content that persists: it is the explicit empty selection, and it composes at either scope. Omitting `value`
 *                     entirely says nothing about the selection and keeps the plain enable, for every option alike.
 */
export interface SetOptionArgs {

  enabled: boolean;
  id?: string;
  option: string;
  value?: number | string;
}

/**
 * Arguments for {@link applyClearOption} and {@link FeatureOptions.clearOption}. Carries the addressing intent: the option key and optional scope id, with no
 * enabled state or value because the operation forgets every entry addressing the target regardless of what they encoded.
 *
 * @property id     - Optional device or controller scope identifier. Omit to address the global scope. An identifier carrying a period or an equals sign, or one
 *                    whose composed address names another catalog option, is refused rather than cleared - see {@link composeScopeId}, which composes a
 *                    controller-qualified identifier under the same rule.
 * @property option - Feature option to clear (case-insensitive).
 */
export interface ClearOptionArgs {

  id?: string;
  option: string;
}

/**
 * Arguments for {@link applyClearScope} and {@link FeatureOptions.clearScope}. Carries the addressing intent alone - the scope identifier whose entries are
 * forgotten - because the operation forgets every entry reading there regardless of which option it addresses or what it encoded.
 *
 * @property id - The device or controller scope identifier to forget. Matching folds case. An empty identifier addresses nothing and the operation is a no-op:
 *                the global level is addressed one option at a time through {@link ClearOptionArgs}, never as a scope.
 */
export interface ClearScopeArgs {

  id: string;
}

/**
 * Arguments for {@link applyMoveScope} and {@link FeatureOptions.moveScope}. Carries the two identities the move runs between: the scope whose entries are read,
 * and the scope they are written onto.
 *
 * @property from - The scope identifier whose entries move. Matching folds case. An identifier nothing is configured at leaves the configuration untouched.
 * @property to   - The scope identifier the entries move onto. It must satisfy {@link isValidScopeId} or the move is refused, and an option the destination
 *                  already carries an entry for keeps the entry it has.
 */
export interface MoveScopeArgs {

  from: string;
  to: string;
}

/**
 * Arguments for {@link FeatureOptions.consolidatedFlag}. Carries the addressing intent - the option and the identities to resolve it at - plus the
 * configuration property the caller still offers as that option's transition fallback.
 *
 * @property controller - Optional controller scope identifier.
 * @property device     - Optional device scope identifier.
 * @property fallback   - Optional. The configuration property the plugin still carries for this option, read exactly as it is supplied.
 * @property option     - Feature option to read (case-insensitive).
 *
 * @category Feature Options
 */
export interface ConsolidatedFlagArgs {

  controller?: string;
  device?: string;
  fallback?: boolean;
  option: string;
}

/**
 * Arguments for {@link FeatureOptions.consolidatedValue}. Carries the addressing intent - the option and the identities to resolve it at - plus the configuration
 * property the caller still offers as that option's transition fallback.
 *
 * @property controller - Optional controller scope identifier.
 * @property device     - Optional device scope identifier.
 * @property fallback   - Optional. The configuration property the plugin still carries for this option, read exactly as it is supplied. An empty string answers as
 *                        itself, because what counts as an empty property is the caller's rule rather than the engine's.
 * @property option     - Feature option to read (case-insensitive).
 *
 * @category Feature Options
 */
export interface ConsolidatedValueArgs {

  controller?: string;
  device?: string;
  fallback?: string;
  option: string;
}

/**
 * Arguments for {@link FeatureOptions.valueList}. Carries the addressing intent - the option and the scope to resolve it at - plus the domain the caller wants the
 * stored value read against.
 *
 * @property controller       - Optional controller scope identifier.
 * @property defaultWhenUnset - Optional. Read an option that is enabled at an explicit scope with nothing stored as its default, the one
 *                              {@link resolveValueDefault} answers, rather than as the empty list. It reaches that one state and no other: a disabled option, an
 *                              option the catalog does not carry, and one that is not value-centric all still read empty, and a `multiple` option whose selection
 *                              the user emptied stays empty, since emptying it was a choice the user made rather than a value they omitted.
 * @property device           - Optional device scope identifier.
 * @property domain           - Optional. The values the option offers in this context, which a plugin derives from whatever the device reported. Supplying it is
 *                              what lets the read drop a stored value the device no longer offers and expand an {@link ALL_CHOICES} default. Omit it for an
 *                              option whose catalog entry declares its choices inline, since the entry already holds them, and for a raw read of what the user
 *                              stored.
 * @property option           - Feature option to read (case-insensitive).
 */
export interface ValueListArgs {

  controller?: string;
  defaultWhenUnset?: boolean;
  device?: string;
  domain?: readonly string[];
  option: string;
}

/**
 * Arguments for {@link FeatureOptions.logFeature}. Carries the option and the labels its line reads under, the plugin's logger, and the owners the caller is
 * configuring - a device, a controller, or a device beneath its controller - each beside the logger its own lines belong in.
 *
 * @property controller - Optional. The controller being configured, or the one above the device being configured. A line naming the controller's level writes
 *                        through its logger.
 * @property device     - Optional. The device being configured. A line naming the device's level writes through its logger, under `label`.
 * @property kindLabel  - Optional. The label a controller or global line carries, naming the setting for every device it governs rather than for the one in hand -
 *                        "Motion sensors" beside a device's "Motion sensor". Defaults to `label`.
 * @property label      - Human-readable label that prefixes a device line, and a controller or global line when no `kindLabel` is given. It should be a noun
 *                        phrase like "Motion sensor" or "Read-only mode" so the rendered line reads naturally ("Motion sensor enabled." / "Read-only mode disabled.").
 * @property log        - The plugin's logger, which a global line writes through. Every line is INFO-level; debug-level enumeration of the full feature surface
 *                        is a separate concern handled by the caller.
 * @property option     - Feature option to announce (same key shape as {@link FeatureOptions.test}; case-insensitive).
 *
 * @category Feature Options
 */
export interface LogFeatureArgs {

  controller?: LogFeatureOwner;
  device?: LogFeatureOwner;
  kindLabel?: string;
  label: string;
  log: HomebridgePluginLogging;
  option: string;
}

/**
 * One owner {@link FeatureOptions.logFeature} reads an option at: a device or a controller, named by the scope identifier its configured entries address, beside
 * the logger its lines belong in.
 *
 * @property id  - The device or controller scope identifier, in the form {@link FeatureOptions.test} takes it (case-insensitive).
 * @property log - The logger a line naming this owner's level writes through, typically the owner's own prefixed logger.
 *
 * @category Feature Options
 */
export interface LogFeatureOwner {

  id: string;
  log: HomebridgePluginLogging;
}

// Internal parse result for a single configured-options entry. `primaryKey` is the raw lowercased tail, the address the entry spells, and every reader of the
// grammar passes over it when `valueOnly` says this entry has no scope reading to offer: a legacy
// trailing segment the parse reads as that option's value is not an enable at a scope the value happens to spell. Honoring the mark at each of them rather than at
// the one that writes the index is what keeps the readers from disagreeing about one entry.
// `valueKey` and `value` appear only when the tail decomposes as a known value-centric option plus a value - they tell the index where to also register the
// extracted value for O(1) lookups, and `canonicalEntry` carries the same decoding re-composed in the canonical form. `tailOriginal` is that same tail with the
// casing the entry was written in, which is what lets a reader hand back an identifier as the user typed it: the lookup keys are lowercased slices of this
// string, so a key's length is an offset into it. Every reader of the grammar shares this one result, the writers that rewrite through it included, so none of
// them can disagree on what any given entry "means" under the storage format.
interface ParsedConfigEntry {

  canonicalEntry?: string;
  enabled: boolean;
  primaryKey: string;
  tailOriginal: string;
  value?: string;
  valueKey?: string;
  valueOnly?: boolean;
}

/**
 * Compose a fully formed feature option string from a category and an option. Accepts either raw strings or the catalog entry objects, mirroring how the catalog
 * is iterated at build time. The result is the canonical key shape every other helper consumes - lowercase the result to derive lookup-index keys, preserve the
 * caller's casing to compose entry strings.
 *
 * @param category - Feature option category entry or category name string.
 * @param option   - Feature option entry or option name string.
 *
 * @returns The fully formed feature option in the form of `category.option`, or `category` alone when the option name is empty, or the empty string when the
 *          category name is empty.
 */
export function expandOption(category: FeatureCategoryEntry | string, option: FeatureOptionEntry | string): string {

  const categoryName = (typeof category === "string") ? category : category.name;
  const optionName = (typeof option === "string") ? option : option.name;

  if(!categoryName.length) {

    return "";
  }

  return (!optionName.length) ? categoryName : categoryName + "." + optionName;
}

// The characters the address grammar spends elsewhere, and so the characters an identifier may not carry: the predicate below screens for them and the sanitizer
// replaces them, so every surface that enforces or repairs the rule reads one spelling of it.
const SCOPE_RESERVED_CHARACTERS = [ ".", "=" ];

// The separator the composer joins its two parts with, and the character the sanitizer substitutes for each reserved one. Stating it once is what keeps a repaired
// identifier spelled the way the composer would have spelled it.
const SCOPE_ID_SEPARATOR = "-";

// The identifier rule stated for a reader, shared by every message that reports a refusal so the wording a caller is shown cannot drift from what the predicate
// below enforces.
const SCOPE_ID_RULE = "a scope identifier must be a non-empty string carrying neither a period nor an equals sign";

/**
 * Return whether a string may serve as a scope identifier: non-empty, and carrying neither a period nor an equals sign.
 *
 * This is the single definition of what a scope identifier may spell. The address grammar spends both characters elsewhere - a dot separates address segments, and
 * the first "=" ends the address - so an identifier holding either names a scope the grammar has no spelling for. Every surface that composes, validates, or matches
 * a scoped address consults this one predicate, which is what keeps the writers and the readers agreeing about which addresses exist at all.
 *
 * A plugin whose identifiers come from a source it does not shape - a cloud-issued home id, a serial a controller hands over - screens each part once, at the
 * boundary where it learns the identifier, and decides there what an unusable one means in its own terms: warn and keep serving without per-device options, fall
 * back to a coarser scope, or refuse the device outright. The parts it then hands {@link composeScopeId} are parts it trusts, which leaves that composer's throw
 * what it is meant to be...the signal of a programming error, rather than a runtime posture a supervised loop has to catch. A plugin that repairs an unusable
 * identifier rather than refusing it reaches for {@link scopeSafeId}, whose substitutions follow this same rule.
 *
 * @param id - The candidate identifier.
 *
 * @returns `true` when the string may serve as a scope identifier, `false` when it may not.
 *
 * @example
 *
 * ```ts
 * // Screen the cloud-issued identifier where it is learned, once, and keep the composer for the parts that survive the screen.
 * if(!isValidScopeId(home.cloudId)) {
 *
 *   log.warn("This home reports the identifier %s, which cannot address per-shade feature options.", home.cloudId);
 *
 *   return;
 * }
 *
 * featureOpts.setOption({ enabled: false, id: composeScopeId(home.cloudId, shade.id), option: "Shade.Calibrate" });
 * ```
 *
 * @category Feature Options
 */
export function isValidScopeId(id: string): boolean {

  return !!id.length && !SCOPE_RESERVED_CHARACTERS.some((character) => id.includes(character));
}

/**
 * Repair a string into one that may serve as a scope identifier, replacing every character the address grammar reserves with the separator the composer joins with.
 *
 * A plugin whose identifiers come from a source it does not shape - a cloud-issued home id, a serial a controller hands over - has two honest answers to an
 * identifier the rule turns away: refuse it, which {@link isValidScopeId} is the screen for, or repair it and keep serving. This is the repair, and what it answers
 * becomes that plugin's identity for the thing everywhere - its accessory UUIDs, its option addresses, the context they are read back through - rather than a
 * display alias sitting over a raw identifier the addressing still uses. Choosing one or the other is the plugin's call; spelling the repair is not, which is why it
 * lives beside the rule it repairs against rather than in each consumer.
 *
 * An identifier the rule already accepts answers character-identical, so adopting this cannot move an address the field has already produced. An empty identifier
 * answers empty, because no substitution can invent one...{@link isValidScopeId} therefore remains the usability check after this, rather than being made redundant
 * by it.
 *
 * @param id - The candidate identifier, from a source the caller does not shape.
 *
 * @returns The identifier with every reserved character replaced, ready for {@link isValidScopeId} to have the final word on.
 *
 * @example
 *
 * ```ts
 * // Repair the cloud-issued identifier where it is learned, once, and address every per-device scope of that home by what comes back.
 * const homeId = scopeSafeId(home.cloudId);
 *
 * featureOpts.setOption({ enabled: false, id: composeScopeId(homeId, shade.id), option: "Shade.Calibrate" });
 * ```
 *
 * @category Feature Options
 */
export function scopeSafeId(id: string): string {

  return SCOPE_RESERVED_CHARACTERS.reduce((result, character) => result.replaceAll(character, SCOPE_ID_SEPARATOR), id);
}

/**
 * Compose the scope identifier addressing one device of one controller, joining the two parts with a dash.
 *
 * A device identifier that is unique only within its controller cannot address a scope on its own: two controllers can each own a device numbered "27", and a bare
 * "27" would name both of them. Qualifying the device with its controller is the whole answer, and the join lives here so every plugin that needs one spells it the
 * same way rather than hand-rolling a separator alongside its own rules about what may sit either side of it.
 *
 * What comes back is an opaque device identifier as far as the engine is concerned. Nothing decomposes it - resolution matches it whole and the entry grammar
 * carries it whole - so the dash is a convention for the reader's eyes rather than a delimiter anything parses. Both parts must satisfy the identifier rule the
 * address grammar imposes, and a part that does not throws rather than composing an address no reader could resolve. A caller holding parts it does not shape asks
 * {@link isValidScopeId} about each one first and decides there what an unusable part means, so this throw stays the signal of a programming error. Whether the
 * composed value is unique across the caller's whole identifier space is the caller's own domain knowledge...this guarantees the spelling, not the uniqueness.
 *
 * @param controller - The controller's identifier.
 * @param device     - The device's identifier, unique within that controller.
 *
 * @returns The composed scope identifier, ready to serve as the `id` of any scoped read or write.
 *
 * @throws `Error` naming the offending part when either part is empty or carries a period or an equals sign.
 *
 * @example
 *
 * ```ts
 * // Address one shade of one hub, on a system whose device numbering repeats from hub to hub.
 * featureOpts.setOption({ enabled: false, id: composeScopeId(hub.serialNumber, shade.id), option: "Shade.Calibrate" });
 * ```
 *
 * @category Feature Options
 */
export function composeScopeId(controller: string, device: string): string {

  // Each part is checked in the order it takes in the composed value, so a caller that handed over two unusable parts hears about the first one.
  for(const [ part, value ] of [ [ "controller", controller ], [ "device", device ] ] as const) {

    if(!isValidScopeId(value)) {

      throw new Error("FeatureOptions: the " + part + " part \"" + value + "\" cannot compose a scope identifier, because " + SCOPE_ID_RULE + ".");
    }
  }

  return controller + SCOPE_ID_SEPARATOR + device;
}

// Compose the canonical lookup-index target key for a (option, id) pair. This is the form a setOption({ option, id, ... }) call would resolve to on the index, and
// is the comparison key the matcher and writers share.
function targetKey(option: string, id: string | undefined): string {

  return id?.length ? option.toLowerCase() + "." + id.toLowerCase() : option.toLowerCase();
}

// Refuse a mutation whose target the arbitration cannot assign to the option it names, which is what keeps the write path and every reader describing the same set
// of addresses. Two states fail: an identifier carrying a character the address grammar spends elsewhere, and an identifier whose composed key the catalog claims
// as an option in its own right - `Motion.Detect` at a scope named "Sensitivity" composes the `Motion.Detect.Sensitivity` option's global address, so a write
// there would displace that option's setting and a clear would delete it. A global write carries no identifier to check and passes straight through.
function validateWriteTarget({ catalog, id, option }: { catalog: CatalogIndex; id?: string; option: string }): void {

  if(!id?.length || keyAddressesOption({ catalog, key: targetKey(option, id), optionKey: option.toLowerCase() })) {

    return;
  }

  // Which of the two refusals this is follows from the same predicate the arbitration consulted: an identifier the rule turns away is the first, and an identifier
  // the rule accepts can only have failed because the catalog claims the address it composes.
  const reason = isValidScopeId(id) ? ("\"" + option + "." + id + "\" is a feature option in its own right") : SCOPE_ID_RULE;

  throw new Error("FeatureOptions: \"" + id + "\" cannot address a scope of \"" + option + "\", because " + reason + ".");
}

/**
 * Return whether a string survives as a canonical payload once trimmed: at least one character other than the payload delimiter itself must remain. This is the
 * single definition of "carries a value", shared by the entry writer and the entry parser, and it is exported so a UI composing mutations can predict whether a
 * given input will persist - a prediction that has to agree with {@link applySetOption} exactly for every option storing a single value. An option declaring
 * {@link FeatureOptionEntry.multiple} persists one payload this refuses, the empty selection, so a UI predicting for a list asks after the declaration too.
 *
 * The characters this excludes are not arbitrary. A payload that is empty or all "=" is exactly the shape a base64 value's terminal padding takes when a legacy
 * dot-form entry is scanned for the delimiter, so ruling that shape out of the canonical value domain is what lets those entries keep their legacy reading. The
 * empty selection is spelled with the zero-length payload alone and never with the all-"=" one, which keeps that collision guard whole: a list option's stored
 * empty is a shape no legacy entry can produce, since a legacy tail scanned for the delimiter always leaves the padding behind it.
 *
 * @param value - The candidate value text.
 *
 * @returns True when the trimmed text carries at least one non-delimiter character, false otherwise.
 *
 * @category Feature Options
 */
export function hasValueContent(value: string): boolean {

  return /[^=]/.test(value.trim());
}

// Whether a catalog entry declares its value a list. The one spelling of that question inside this module: the writer, the parser, and both reads ask here rather
// than reaching for the flag themselves, so the arms that treat a list differently from a single value cannot come to cover different options. An entry the
// catalog does not carry answers false, which is what lets a caller ask with whatever a name lookup handed back.
function isMultipleOption(entry: FeatureOptionEntry | undefined): boolean {

  return entry?.multiple === true;
}

// The choices a catalog entry declares inline, and undefined when it declares none this side can read. A declaration is one of three things - absent, the name of
// a webUI source, or the list itself - and only the list is an object, which is how this tells them apart: `Array.isArray` widens a readonly array to `any[]` and
// would take the choices out of the type system at exactly the point they are being read. A source name answers undefined rather than the members it stands for,
// because the domain a source derives lives on the page holding the device record and nothing here can enumerate it.
function inlineChoices(entry: FeatureOptionEntry | undefined): readonly FeatureOptionChoice[] | undefined {

  const choices = entry?.choices;

  return (typeof choices === "object") ? choices : undefined;
}

// The single character separating one entry from the next inside a list-valued option's stored string. The grammar pair below is what reads and writes it, and
// {@link isValidChoice} is its only other consumer - a choice whose value carried the delimiter could not be told apart from two choices once a list stored it.
const VALUE_LIST_DELIMITER = ",";

/**
 * Split a list-valued option's stored string into the entries it names: split on the delimiter, trim each entry, and drop the empties. Paired with
 * {@link formatValueList}, which composes the canonical form, so a parse followed by a format is stable for every string this accepts - hand-authored spacing and
 * stray delimiters normalize the first time the value is written and never move again.
 *
 * Duplicates pass through as written. Whether a repeated entry means anything is the consumer's question, and {@link selectValues} is where a selection over a
 * domain de-duplicates.
 *
 * @param value - The raw stored text.
 *
 * @returns The entries the text names, in the order it names them.
 *
 * @category Feature Options
 */
export function parseValueList(value: string): readonly string[] {

  return value.split(VALUE_LIST_DELIMITER).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/**
 * Compose the canonical stored form of a list-valued option from its entries: join them with the bare delimiter. The inverse of {@link parseValueList} over every
 * list that function produces, and the one writer of the stored form, so a UI composing a list and a plugin reading it back cannot disagree about the spelling.
 *
 * @param values - The entries to store.
 *
 * @returns The canonical delimiter-joined text.
 *
 * @category Feature Options
 */
export function formatValueList(values: readonly string[]): string {

  return values.join(VALUE_LIST_DELIMITER);
}

// The list each scope identifier configures for one option in one snapshot, decoded through the module's own entry reader and list grammar. Where an identifier
// carries more than one entry the earliest one answers for it, which is the rule buildConfigIndex applies to this same array - the enumerator reports every raw
// entry rather than a deduplicated view, so the rule is restated in terms of what it yields rather than shared as code. The map's insertion order is the order
// the identifiers first appear in the snapshot, which is what orders the records one option contributes.
function listsByScope({ catalog, configuredOptions, option }: {

  catalog: CatalogIndex;
  configuredOptions: readonly string[];
  option: string;
}): Map<string, readonly string[]> {

  const lists = new Map<string, readonly string[]>();

  for(const entry of enumerateConfiguredEntries({ catalog, configuredOptions, option })) {

    if(lists.has(entry.id)) {

      continue;
    }

    lists.set(entry.id, parseValueList(entry.value ?? ""));
  }

  return lists;
}

/**
 * Answer which entries left each `multiple: true` option's configured list between two configured-options snapshots, per option and per scope.
 *
 * The comparison is over CONFIGURED entries alone - never effective or inherited values - and is exact string comparison after {@link parseValueList}'s own
 * trimming, with no case folding, matching that function's own behavior exactly. An option whose entry was disabled, cleared, or removed entirely between the
 * two snapshots has an empty list after, so every entry it held before is reported as removed. An option and scope with nothing removed contributes no record. A
 * `multiple` option with `choices` (a checkbox group) and one without (a free-form list) are covered identically, because both store through the identical
 * comma-joined grammar {@link FeatureOptionEntry.multiple}'s own declaration describes.
 *
 * Every multiple-value option in the catalog is considered, read from `catalog.multipleOptionNames`, the same precomputed, catalog-ordered list
 * {@link buildCatalogIndex} builds once per catalog - no second walk of `catalog.categories` and `catalog.options`. Each option's before-and-after configured
 * entries are read through {@link enumerateConfiguredEntries}, the engine's own decoder for "what did the user write" - never a second parser of the
 * configured-options grammar.
 *
 * The result is ordered deterministically: by the option's own position in the catalog's declaration order (category order, then option order within a category
 * - the same order {@link buildCatalogIndex} registers options in), and within one option, by the order its scope identifiers first appear in the BEFORE
 * snapshot. No new ordering rule is invented; both orderings already exist as guarantees the catalog and the configured-options array provide.
 *
 * @param args
 * @param args.after   - The configured-options array after the mutation.
 * @param args.before  - The configured-options array before the mutation.
 * @param args.catalog - The catalog index, which defines which options are `multiple: true`.
 *
 * @returns The removals, one record per option-and-scope pair that lost at least one entry. Empty when nothing was removed.
 *
 * @category Feature Options
 */
export function removedListEntries({ after, before, catalog }: {

  after: readonly string[];
  before: readonly string[];
  catalog: CatalogIndex;
}): readonly RemovedListEntry[] {

  const removals: RemovedListEntry[] = [];

  for(const option of catalog.multipleOptionNames) {

    const afterLists = listsByScope({ catalog, configuredOptions: after, option });
    const beforeLists = listsByScope({ catalog, configuredOptions: before, option });

    for(const [ id, entries ] of beforeLists) {

      /* Membership against the surviving list rather than a count-based difference. A duplicated entry the user left in place survives as itself, so a list that
       * held one value twice and still holds it once has lost nothing - a multiset difference would report the extra occurrence as a removal nobody made. The
       * order is the BEFORE list's, because that is the list these entries were part of.
       */
      const survivors = new Set(afterLists.get(id) ?? []);
      const removed = entries.filter((entry) => !survivors.has(entry));

      // Destructuring is both the emptiness test and the proof the record's non-empty tuple needs: a head that is undefined means nothing was removed, and a
      // head that is defined composes the tuple by construction, where a cast over the filtered array would assert what it cannot show.
      const [ first, ...rest ] = removed;

      if(first === undefined) {

        continue;
      }

      removals.push({ entries: [ first, ...rest ], id, option });
    }
  }

  return removals;
}

/**
 * Return whether a candidate is a legal {@link FeatureOptionChoice}: an object carrying a non-empty `label` and a non-empty `value` that neither contains the list
 * delimiter nor spells {@link ALL_CHOICES}. This is the single definition of what a legal choice is - {@link buildCatalogIndex} applies it to every inline choice a
 * catalog declares, and the webUI's projection applies it to every choice a registered source returns.
 *
 * The two exclusions on the value are what keep a choice addressable once a list stores it. A value carrying the delimiter would come back from
 * {@link parseValueList} as two entries, neither of which names a choice; a value spelling the all-choices default would be indistinguishable from the wildcard
 * the read side expands against the whole domain.
 *
 * @param choice - The candidate.
 *
 * @returns True when the candidate is a legal choice, false otherwise.
 *
 * @category Feature Options
 */
export function isValidChoice(choice: unknown): choice is FeatureOptionChoice {

  if((typeof choice !== "object") || (choice === null)) {

    return false;
  }

  const { label, value } = choice as Record<string, unknown>;

  return (typeof label === "string") && (label.length > 0) && (typeof value === "string") && (value.length > 0) &&
    !value.includes(VALUE_LIST_DELIMITER) && (value !== ALL_CHOICES);
}

/**
 * Arguments for {@link selectValues}. Carries the reading intent: the domain to read against, whether the option stores a list, and the stored text itself.
 *
 * @property domain   - The values available in this context.
 * @property multiple - Whether the option stores a list rather than a single value.
 * @property value    - The stored text, or undefined when nothing is stored.
 *
 * @category Feature Options
 */
export interface SelectValuesArgs {

  domain: readonly string[];
  multiple: boolean;
  value: string | undefined;
}

/**
 * What a stored value selects out of a domain, as {@link selectValues} reads it.
 *
 * @property selected - The members of the domain the stored value selects, in domain order and de-duplicated, each spelled as the domain spells it.
 * @property unknown  - The entries the stored value names that the domain does not carry, in the order it named them and de-duplicated, each spelled as it was
 *                      stored. Preserved rather than discarded so a choice the device stopped offering stays visible to both the editor and the plugin.
 *
 * @category Feature Options
 */
export interface ValueSelection {

  readonly selected: readonly string[];
  readonly unknown: readonly string[];
}

// Index a list of values by their case-folded form, keeping the first spelling of each. Both sides of a selection are read through this one rule: the domain
// contributes a member once however many casings declare it, and the stored entries collapse the same way, so a value written twice in different casings names
// one value on either side. The first spelling wins because order is the only authority either side offers - the domain leads with the spelling it wants shown,
// and a stored list leads with the text the user typed first.
function firstSpellingByFold(values: readonly string[]): Map<string, string> {

  const folded = new Map<string, string>();

  for(const value of values) {

    const key = value.toLowerCase();

    if(!folded.has(key)) {

      folded.set(key, value);
    }
  }

  return folded;
}

/**
 * Read which members of a domain a stored value selects, and which entries it names that the domain does not carry. The single definition of what a stored value
 * SELECTS, shared by the Node-side read ({@link FeatureOptions.valueList}) and the webUI's projection, so a plugin acting on a selection and the editor showing
 * it can never disagree - including about the {@link ALL_CHOICES} wildcard, which is expanded here and nowhere else.
 *
 * Matching folds case, and a match answers in the domain's spelling: a stored "medium" selects a domain's "Medium" and reads back as "Medium", because the domain
 * is the authority on how the values it offers are spelled. The fold is matching-only - nothing stored is rewritten - and it lives at this chokepoint alone,
 * which is the honest scope to state: {@link FeatureOptions.value} and the readers built on it are handed no domain, so they answer stored or declared text
 * verbatim, and a followed default in the spelling the followed option's own read gives it.
 *
 * An entry no member of the domain folds to is reported rather than discarded, in the text it was stored as, since the domain has no spelling to offer for a
 * value it does not carry. A device that stops offering a value the user chose earlier - a detection type a firmware update withdrew, a relay output a smaller
 * unit does not have - would otherwise have that choice silently dropped from the configuration the next time anything wrote it, so the editor keeps showing it
 * and the plugin can say what it is looking at.
 *
 * @param args
 * @param args.domain   - The values available in this context, in the order they should read. A domain that repeats a value under any casing contributes it once,
 *                        in the first spelling it used.
 * @param args.multiple - Whether the option stores a list. A single-valued option's stored text is one candidate; a list's is parsed by {@link parseValueList}.
 * @param args.value    - The stored text, or undefined when nothing is stored. Undefined and empty alike name no entries.
 *
 * @returns The selected members, spelled as the domain spells them and in domain order, and the named-but-absent entries, spelled as they were stored and in the
 *          order the stored value named them. Both are de-duplicated on the folded value.
 *
 * @category Feature Options
 */
export function selectValues({ domain, multiple, value }: SelectValuesArgs): ValueSelection {

  const members = firstSpellingByFold(domain);

  // A single-valued option selects at most one member. An empty value selects nothing and reports nothing unknown - the option simply carries no value here -
  // while a value no member of the domain folds to is the one unknown entry.
  if(!multiple) {

    if(!value?.length) {

      return { selected: [], unknown: [] };
    }

    const member = members.get(value.toLowerCase());

    return member ? { selected: [member], unknown: [] } : { selected: [], unknown: [value] };
  }

  const entries = parseValueList(value ?? "");

  // The all-choices default stands for the whole domain, expanded here so that every reader downstream sees a concrete list. The wildcard lives in the catalog
  // and in this one branch...nothing else in the system has to know the spelling exists. Its own spelling is exact: "*" is protocol rather than a value, so the
  // fold reaches the members it expands to and never the wildcard itself.
  if((entries.length === 1) && (entries[0] === ALL_CHOICES)) {

    return { selected: [...members.values()], unknown: [] };
  }

  const stored = firstSpellingByFold(entries);

  // Selected members read in DOMAIN order - the order the editor lists them in and the order the plugin declared them in - while unknown entries read in the order
  // the stored value named them, since the domain has nothing to say about where a value it does not carry belongs.
  return { selected: [...members.values()].filter((member) => stored.has(member.toLowerCase())),
    unknown: [...stored.values()].filter((entry) => !members.has(entry.toLowerCase())) };
}

/**
 * Compose a configured-options entry from its parts. This is the one writer of the entry grammar: every transform here composes through it, and a consumer that
 * states an entry of its own - a translation composing what a retired grammar meant - composes through it too rather than concatenating a second spelling.
 *
 * Everything up to the payload delimiter is the address - the canonical action, the option name, and an optional scope id, joined by dots - and everything after
 * it is the value. An absent value composes the bare address; a present value composes behind the delimiter, trimmed first, so the canonical value domain excludes
 * edge whitespace and the tolerant parse of a hand-spaced entry lands on exactly this form. A present-but-empty value composes the bare delimiter, which the global
 * form produces for any option and the scoped form only for a list option storing its empty selection - every other scoped caller guards on
 * {@link hasValueContent} first, because a scoped entry without value content is a shape the parser hands to the legacy grammar. Pairing this with the one decoder
 * the readers share keeps the reader and the writer of the storage format from drifting apart.
 *
 * Nothing here consults a catalog: the composer spells exactly the parts it is handed, so a caller asking whether an id may address a scope at all asks
 * {@link isValidScopeId} first, and one writing into a configuration through the engine's own rules reaches for {@link applySetOption} instead.
 *
 * @param args
 * @param args.enabled - True composes an Enable entry, false a Disable entry.
 * @param args.id      - Optional. The device or controller scope identifier, omitted or empty for the global scope.
 * @param args.option  - The expanded option name, in the casing the entry should carry.
 * @param args.value   - Optional. The value to compose behind the payload delimiter. Omit it for a bare entry.
 *
 * @returns The composed entry.
 *
 * @example
 *
 * ```ts
 * // A scoped value, composed as "Enable.Audio.Volume.Kitchen=50".
 * const scoped = composeEntry({ enabled: true, id: "Kitchen", option: "Audio.Volume", value: "50" });
 *
 * // A global disable, composed as "Disable.Motion.Detect".
 * const disabled = composeEntry({ enabled: false, option: "Motion.Detect" });
 * ```
 *
 * @category Feature Options
 */
export function composeEntry({ enabled, id, option, value }: { enabled: boolean; id?: string; option: string; value?: string }): string {

  const address = (enabled ? "Enable" : "Disable") + "." + option + (id?.length ? ("." + id) : "");
  const payload = value?.trim();

  return (payload === undefined) ? address : (address + "=" + payload);
}

// Parse a single configured-options entry into the lookup keys it would register on the index. Returns null for non-canonical entries (no action prefix, or an
// unknown action). Otherwise returns the primary (raw-tail) key, optionally accompanied by a derived value key with the extracted value for value-centric Enable
// entries. This is the SSOT for entry decoding: every reader of the grammar consumes the same result, so no reader or writer of the storage format can disagree
// about what any given entry "means."
//
// Two value forms decode here. The canonical one is `Enable.Option[.id]=value`, where the first "=" ends the address and everything behind it is the value: dots
// address and "=" carries the payload, each delimiter with a single job. The delimiter claims an entry only when that reading holds together end to end - the
// address must be the option name alone or the option name plus one dot-free id segment, and a scoped payload must carry content per hasValueContent - or be the
// empty payload on an option declaring a list, which is how the empty selection is spelled at a scope. Anything else containing "=" reads under the legacy dot
// grammar with the delimiter as ordinary value text,
// keeping such an entry on the reading it was authored under. The legacy form, accepted for configurations hand-authored before the payload delimiter existed,
// reads a multi-segment tail as an id followed by a value, and a single trailing segment as the one thing the catalog settles it to be, in the order the arm below
// states - another option's own entry, the scope it names, or the global value. A multi-segment tail that is itself an address the arbitration assigns to a declared
// option is that option's own entry rather than an id and a value, however a shorter value option's name happens to prefix it.
//
// Greedy longest-prefix matching against the value-option registry handles the case where a shorter value-centric option name is a prefix of a longer option in
// the catalog - the longer match wins, so an entry like `Enable.Audio.Volume.50` (when both `Audio` and `Audio.Volume` are value-centric) is unambiguously parsed
// as `Audio.Volume` with value `50`, not `Audio` with value `Volume.50`.
function parseEntry(catalog: CatalogIndex, rawEntry: string): ParsedConfigEntry | null {

  const dotIndex = rawEntry.indexOf(".");

  if(dotIndex === -1) {

    return null;
  }

  const action = rawEntry.slice(0, dotIndex).toLowerCase();

  if((action !== "enable") && (action !== "disable")) {

    return null;
  }

  const enabled = action === "enable";
  const tailOriginal = rawEntry.slice(dotIndex + 1);
  const tail = tailOriginal.toLowerCase();
  const parsed: ParsedConfigEntry = { enabled, primaryKey: tail, tailOriginal };

  // Value extraction is only meaningful for Enable entries - a disabled option carries no value regardless of trailing segments.
  if(!enabled) {

    return parsed;
  }

  // Iterate the precomputed longest-first value-option-names cache. Sorting here would re-allocate and re-traverse valueOptions on every Enable-entry parse; the
  // cache lives on catalog.sortedValueOptionNames and is rebuilt only when the catalog changes (see buildCatalogIndex).
  for(const optName of catalog.sortedValueOptionNames) {

    if(!tail.startsWith(optName)) {

      continue;
    }

    const remainder = tail.slice(optName.length);

    // Exact match on the option name with no trailing segments - there is no value to extract, just a bare Enable on the value option.
    if(!remainder.length) {

      break;
    }

    const optionOriginal = tailOriginal.slice(0, optName.length);
    const remainderOriginal = tailOriginal.slice(optName.length);
    const payloadIndex = remainder.indexOf("=");

    // The payload delimiter gives the value a separator of its own, so dots are left to do one job: addressing. Everything ahead of the first "=" addresses the
    // option, everything behind it is the value - periods, further "=" characters, and interior spaces all pass through verbatim, which is why this is the form
    // the composer writes and the form entries normalize into. The delimiter only claims the entry when the canonical reading holds, though: a shape it cannot
    // account for falls through to the legacy dot grammar below, so an entry authored before the delimiter existed keeps its original meaning even when its
    // value happens to contain "=".
    if(payloadIndex !== -1) {

      // Whitespace around the delimiter is tolerated: the address is right-trimmed and the value trimmed, so a hand-authored `Option.id = value` reads exactly as
      // the tight form the composer writes. The tolerance reaches only around "=" - dots stay exact, so a space after a dot belongs to the id. The one thing this
      // costs is a value with leading or trailing spaces, which the composer already rules out of the value domain by trimming what it writes.
      const address = remainder.slice(0, payloadIndex).trimEnd();
      const value = remainderOriginal.slice(payloadIndex + 1).trim();

      if(!address.length) {

        // Global form: the option name is the whole address. The payload may be empty here - `Enable.Option=` reads as "enabled globally, no value given" -
        // because no legacy value can sit against the option name without a dot ahead of it, so there is no competing reading to protect.
        parsed.canonicalEntry = composeEntry({ enabled, option: optionOriginal, value });
        parsed.valueKey = optName;
        parsed.value = value;

        break;
      }

      const idLower = address.startsWith(".") ? address.slice(1) : "";

      /* Scoped form: exactly one dot-free, non-empty segment sits between the option name and the delimiter, and the payload carries content or is a list
       * option's empty selection. The content requirement is what tells this apart from a legacy value ending in "=": such a tail puts the delimiter at the
       * very end, where this reading would otherwise see an id followed by an empty payload, so a contentless payload sends the entry to the legacy grammar
       * below instead. The lookup key lowercases the id while the re-composition keeps the casing the entry carried, matching what the composer writes - the
       * two have to agree, or normalizing a composed entry would rewrite it.
       *
       * A list option carves out the ZERO-LENGTH payload from that guard, because its empty selection has to be storable at a scope and this is the spelling
       * the composer writes for it. The carve-out reaches no further: an all-"=" payload keeps the legacy reading for every option, so the base64 collision
       * the guard exists for is untouched. What the carve-out does cost is one conversion constraint, stated where the reading lives - a plugin that turns an
       * existing value option into a list accepts the canonical reading on that option's scoped empty payloads, and a configuration saved under it that is
       * then read by an older library resolves those entries under the legacy grammar again.
       */
      if(idLower.length && !idLower.includes(".") && (hasValueContent(value) || (isMultipleOption(catalog.optionsByName[optName]) && !value.length))) {

        parsed.canonicalEntry = composeEntry({ enabled, id: remainderOriginal.slice(1, address.length), option: optionOriginal, value });
        parsed.valueKey = optName + "." + idLower;
        parsed.value = value;

        break;
      }

      // Every other "="-bearing shape - an address the composer never writes, or a contentless payload the carve-out above does not claim - reads under the
      // legacy dot grammar below. The guard beneath this block also preserves the greedy-prefix discipline: when the remainder opens with anything but a dot,
      // this option name was merely a prefix of a longer unrelated token and shorter candidates still get their turn.
    }

    // The next character must be a dot separator. Otherwise this option name is merely a prefix of a longer unrelated token, and we should continue trying shorter
    // candidates.
    if(!remainder.startsWith(".")) {

      continue;
    }

    const extra = remainder.slice(1);
    const extraOriginal = remainderOriginal.slice(1);
    const separatorIndex = extra.indexOf(".");

    // The legacy dot form, accepted for configurations hand-authored before the payload delimiter existed. A single trailing segment reads against the catalog's
    // declarations, below; a multi-segment tail reads as an id followed by a free-form value. The legacy global form has to stay single-segment, because with
    // no id to anchor on a dotted tail cannot be told apart from an id-and-value pair - expressing that unambiguously is exactly what the "=" form is for.
    if(separatorIndex === -1) {

      /* A single trailing segment gets one reading, and the first of these that matches is the one it gets. Only a value-centric option name brings the walk here, so
       * a value reading is always available, and the order is what keeps it from claiming a segment the catalog says something else about.
       *
       * A segment containing "=" is the global value: the composer cannot address a scope whose id carries the delimiter, so no scope reading is writable, and the
       * entry modernizes into the form that states the value outright.
       *
       * A tail that is a declared option's exact name is that option's entry, for the reason the multi-segment arm below gives: the dotted form is the only spelling
       * that entry has, while the value has the "=" form to state itself.
       *
       * An option declaring scopes without `global` has no global value for the segment to be, so it is the scope it names.
       *
       * An option declaring `choices` reads the segment against that declaration. A member the option lists inline is the value: it is the domain's own text, so
       * reading it as a scope would address a device the value merely happens to spell, and matching folds case, the one policy the engine matches values by
       * everywhere. A non-member spelling a legal identifier is the scope its author addressed. On a source name, whose members nothing on this side can enumerate,
       * any segment is the scope it names, because reading one as a value would turn a device's enable into a setting for every device, and a save would write that
       * down with no way back.
       *
       * Everything else - no declared domain, and scopes carrying `global` or none - is the global value alone, marked so no reader takes it for a scope, and a save
       * rewrites it to the "=" form. A segment a declaration settled stays as written, since a plugin can revise what settled it.
       *
       * A segment with no content, empty or whitespace alone, stands outside this order and takes no rewrite. Whitespace is the reason: the composer trims it away, and
       * what it wrote could not re-read as the same entry. An empty segment has nothing to trim and stays as written for parity. Neither takes the mark, apart from a
       * whitespace segment an inline list declares as a member, which the membership test marks like any other.
       */
      const entry = catalog.optionsByName[optName];
      const declared = inlineChoices(entry);
      const declaredScopes = catalog.scopes[optName];
      const carriesDelimiter = extra.includes("=");
      const plainSegment = !carriesDelimiter && hasValueContent(extra);

      if(plainSegment && ((tail in catalog.defaults) || (declaredScopes && !declaredScopes.includes("global")) || (typeof entry?.choices === "string"))) {

        break;
      }

      if(declared !== undefined) {

        if(declared.some((choice) => choice.value.toLowerCase() === extra)) {

          parsed.valueOnly = true;
        } else if(isValidScopeId(extra)) {

          break;
        }
      } else if(plainSegment) {

        parsed.valueOnly = true;
      }

      if(carriesDelimiter || (plainSegment && (declared === undefined))) {

        parsed.canonicalEntry = composeEntry({ enabled, option: optionOriginal, value: extraOriginal });
      }

      parsed.valueKey = optName;
      parsed.value = extraOriginal;
    } else {

      /* A tail the arbitration hands to a declared option is that option's own entry, however a shorter value option's name happens to prefix it. The composer
       * spells a declared option's scoped entry as the option name plus one identifier and its global entry as the option name alone, so over a catalog carrying
       * the boolean `Network.Mtu.Foo` beside the value option `Network.Mtu`, the tail of `Enable.Network.Mtu.Foo.B` is that boolean at the scope "B" - which is
       * what the lookup index, the enumerators, and the writers all read it as. Such a tail genuinely spells two things at once: that entry, and the legacy
       * id-and-value pair reading `Network.Mtu` at the scope "Foo" carrying the value "B". The declared option's reading is the one that stands, because the
       * dotted form is the only spelling its entry has while the value reading has the "=" form to state itself outright...and because the normalizer trusts
       * what this returns, taking the value reading would rewrite an entry the composer itself wrote.
       *
       * Only an option the value-option walk never considers can reach this check: the walk matches the longest value-option name first, so a value option whose
       * name extends another's is parsed under its own name and reads as an id and a value there.
       */
      if(decodeKey(catalog, tail)) {

        break;
      }

      const idLower = extra.slice(0, separatorIndex);
      const valueOriginal = extraOriginal.slice(separatorIndex + 1);

      // The id-and-value reading registers on the index; it re-composes canonically only when the value carries content, because a rewrite has to re-read as
      // exactly what it replaced and the canonical scoped spelling for a contentless payload holds only where the option declares a list.
      if(hasValueContent(valueOriginal)) {

        parsed.canonicalEntry = composeEntry({ enabled, id: extraOriginal.slice(0, separatorIndex), option: optionOriginal, value: valueOriginal });
      }

      parsed.valueKey = optName + "." + idLower;
      parsed.value = valueOriginal;
    }

    break;
  }

  return parsed;
}

// Re-compose a single entry into the canonical form when it decodes as a value form of a catalog option, and hand back the original string when it does not.
// Entries the parser cannot fully account for - boolean options, options absent from the catalog, malformed strings - come through byte-verbatim, because
// rewriting what we do not fully understand is how a configuration file loses information a user put there deliberately.
function normalizeEntry(catalog: CatalogIndex, rawEntry: string): string {

  return parseEntry(catalog, rawEntry)?.canonicalEntry ?? rawEntry;
}

// Decide whether a configured-options entry addresses a target lookup key. Used by applySetOption/applyClearOption to find replaceable entries without exposing
// the entry format to callers. Goes through the shared parser so the matcher is consistent with the indexer by construction.
function entryAddressesScope({ catalog, rawEntry, target }: { catalog: CatalogIndex; rawEntry: string; target: string }): boolean {

  const parsed = parseEntry(catalog, rawEntry);

  if(!parsed) {

    return false;
  }

  // An entry whose segment the parse read as its option's value addresses that option and no scope, so its primary key is not an address a target can match.
  return (!parsed.valueOnly && (parsed.primaryKey === target)) || (parsed.valueKey === target);
}

// Compose the one error shape this module raises when a catalog entry declares something the engine cannot honor. Every such throw names its own detail and the
// entry it was declared on and restates neither the module frame nor the punctuation, so the messages read as one family and a new check contributes a phrase
// rather than a sentence.
function catalogError(detail: string, entry: string): Error {

  return new Error("FeatureOptions: " + detail + " declared on option \"" + entry + "\".");
}

// Validate a catalog entry's picker declarations, throwing on any combination the engine cannot honor. `style` is editor vocabulary the engine never reads. `choices`
// reaches the parser at the legacy single trailing segment, and valueList and a followed default as the domain an inline list supplies, and `multiple` reaches the
// empty selection the grammar spells, value() answers and logFeature words, along with the split valueList reads. What these declarations mostly need is catalog
// integrity, which has one home: they are checked here beside the renderer declaration, and a plugin learns about a malformed catalog when it builds one rather
// than when a user opens the settings page.
//
// A source-backed list is the one declaration this cannot fully check. The domain a source derives exists only on the page holding the device record, so neither
// its members nor whether the default names one of them is knowable here; the webUI checks what it can see in turn, rejecting a source name no resolver answers to.
function validateChoiceDeclaration(option: FeatureOptionEntry, entry: string): void {

  const choices = option.choices;
  const isMultiple = isMultipleOption(option);

  // The all-choices default has one meaning and one home. Rejecting the spelling everywhere else is what lets the read side expand it without first asking
  // whether this particular option meant the character literally.
  if((option.defaultValue === ALL_CHOICES) && (!isMultiple || (choices === undefined))) {

    throw catalogError("an all-choices default outside a multiple choice", entry);
  }

  /* A presentation style says how ONE choice is offered, so it needs a list to offer and a single value to offer it for. Both checks sit ahead of the early
   * return below rather than among the siblings after it, because an option declaring a style and no list at all takes that return - the most direct way to get
   * this wrong is the shape a later check could never see.
   */
  if((option.style !== undefined) && (choices === undefined)) {

    throw catalogError("a presentation style without choices", entry);
  }

  if((option.style !== undefined) && isMultiple) {

    throw catalogError("a presentation style on a multiple choice", entry);
  }

  if((choices === undefined) && !isMultiple) {

    return;
  }

  // A picker edits a value, so the option has to be value-centric - the presence of a default is what makes it so - and the default is also what a row resolving
  // to nothing previews. A number cannot serve, since the grammar the list and the choice values live in is textual throughout.
  if(option.defaultValue === undefined) {

    throw catalogError("a choice or list without a default value", entry);
  }

  if(typeof option.defaultValue !== "string") {

    throw catalogError("a non-string default on a choice or list", entry);
  }

  // Masking and spelling values out on screen are contradictory affordances, whether the editor offering them is a picker or a list editor. Both lay the value
  // on the page, which is the one thing a secret declaration asks an editor not to do, so the refusal sits ahead of the return below and a free-form list - a
  // multiple option that declares no choices at all - is refused alongside the picker.
  if(option.secret) {

    throw catalogError("a secret choice or list", entry);
  }

  if(choices === undefined) {

    return;
  }

  // One test covers both spellings of "nothing declared" - an empty array and an empty source name - because a picker with nothing to offer is the same mistake
  // whichever way it was written.
  if(choices.length === 0) {

    throw catalogError("an empty choices declaration", entry);
  }

  if(typeof choices === "string") {

    return;
  }

  for(const choice of choices) {

    if(!isValidChoice(choice)) {

      throw catalogError("an invalid choice", entry);
    }
  }

  if(option.defaultValue === ALL_CHOICES) {

    return;
  }

  // Every value the default names has to be one the list offers. A list option reads its default through the same grammar that will parse it at runtime, and a
  // single choice reads as the one value it is...an empty default names nothing either way, which is how a picker declares that it starts with no value at all.
  const offered = choices.map((choice) => choice.value);
  const declared = isMultiple ? parseValueList(option.defaultValue) : (option.defaultValue.length ? [option.defaultValue] : []);

  if(declared.some((value) => !offered.includes(value))) {

    throw catalogError("a default outside the declared choices", entry);
  }
}

/* Whether one option's choices declaration matches another's: one source name, or inline lists equal member for member in value, label, and order. Every check
 * relating one option's list to another's asks here, since a selection means the same thing on another option only when the rows it picks among are the same
 * rows, and a list labelled or ordered another way is a different list however its values compare. Each caller refuses an option declaring no choices before it
 * asks, so each side here declares some.
 */
function sameChoiceDeclarations(left: NonNullable<FeatureOptionEntry["choices"]>, right: NonNullable<FeatureOptionEntry["choices"]>): boolean {

  if((typeof left === "string") || (typeof right === "string")) {

    return left === right;
  }

  return (left.length === right.length) && left.every((choice, index) => {

    const other = right[index];

    return (choice.value === other?.value) && (choice.label === other.label);
  });
}

// The fields an option declares a link to another option through. Each refusal a link draws opens with the field's own phrase, so the error names the field the
// plugin wrote.
const LINK_FIELDS = [ "defaultFrom", "includes" ] as const;

type LinkField = typeof LINK_FIELDS[number];

const LINK_PHRASES: Readonly<Record<LinkField, string>> = { defaultFrom: "a defaultFrom", includes: "an includes" };

// One link a catalog declares: the option declaring it, by its expanded name and its entry, the field it is declared through, and the expanded name it names.
interface CatalogLink {

  entry: string;
  field: LinkField;
  option: FeatureOptionEntry;
  target: string;
}

/* Refuse every link the engine cannot honor. The check runs once the whole catalog has registered, as the group check does, so a link may name an option declared
 * after it, and each refusal names the option declaring the link.
 *
 * A link relates choice options over one shared list: a followed default is read against the list the dependent offers, and an included member is shown as one of
 * the dependent's own members, so options with no list, or with different lists, have nothing a link could carry between them. A list can follow or include a
 * single choice's selection, which is one of its members, while a single choice cannot follow a list, whose selection need not be one member. An included member
 * is a member a list shows ticked, so only a list includes. And a walk from link to link has to end, because reading a followed default reads the option it
 * follows, which may follow another in turn.
 */
function validateLinks(links: readonly CatalogLink[], optionsByName: Readonly<Record<string, FeatureOptionEntry>>): void {

  const outgoing = createRegistry<CatalogLink[]>();

  for(const link of links) {

    const phrase = LINK_PHRASES[link.field];

    // The declaring option's own faults are named first, since each is a fault whatever the link names: the first refusal an author meets is then one they fix
    // in the option they wrote, rather than one about the option it names whose fix only uncovers the fault behind it.
    if(link.option.choices === undefined) {

      throw catalogError(phrase + " on an option without choices", link.entry);
    }

    if((link.field === "includes") && !isMultipleOption(link.option)) {

      throw catalogError("an includes outside a multiple choice", link.entry);
    }

    const named = optionsByName[link.target.toLowerCase()];

    if(!named) {

      throw catalogError(phrase + " naming \"" + link.target + "\", which no option registers,", link.entry);
    }

    if(named === link.option) {

      throw catalogError(phrase + " naming the option itself", link.entry);
    }

    if(named.choices === undefined) {

      throw catalogError(phrase + " naming \"" + link.target + "\", which declares no choices,", link.entry);
    }

    if(!sameChoiceDeclarations(link.option.choices, named.choices)) {

      throw catalogError(phrase + " naming \"" + link.target + "\", whose choices differ,", link.entry);
    }

    if((link.field === "defaultFrom") && !isMultipleOption(link.option) && isMultipleOption(named)) {

      throw catalogError("a defaultFrom on a single choice naming the multiple choice \"" + link.target + "\"", link.entry);
    }

    (outgoing[link.entry.toLowerCase()] ??= []).push(link);
  }

  // A depth-first walk over the links, whichever field each one is declared through. Reaching an option already on the walk's current path closes a cycle, which
  // the link closing it names; an option whose links have all been walked ends the walk there, since nothing past it leads back.
  const onPath = new Set<string>();
  const walked = new Set<string>();

  const walk = (key: string): void => {

    if(walked.has(key)) {

      return;
    }

    onPath.add(key);

    for(const link of outgoing[key] ?? []) {

      const next = link.target.toLowerCase();

      if(onPath.has(next)) {

        throw catalogError("a link cycle through \"" + link.target + "\"", link.entry);
      }

      walk(next);
    }

    onPath.delete(key);
    walked.add(key);
  };

  for(const key of Object.keys(outgoing)) {

    walk(key);
  }
}

/* Register every table a category declares, refusing any the settings page cannot lay out. The check runs once the whole catalog has registered, as the group and
 * link checks do, so a column may name an option declared after the table's category. Each refusal names the option of the faulty column, or the first column's
 * for a fault in the table itself.
 *
 * A table lays its columns over one list's rows, so each column is a choice option of the table's own category and every column offers the same list. A single
 * choice in a column is always a group of radio buttons, which a declared presentation style would contradict. An option is one element on the page, so it heads
 * one column of one table. And the headings and the caption are what a user reads a table by, so none of them may be empty.
 */
function buildTableColumns(categories: readonly FeatureCategoryEntry[], options: Readonly<Record<string, readonly FeatureOptionEntry[]>>,
  optionsByName: Readonly<Record<string, FeatureOptionEntry>>): Readonly<Record<string, { column: FeatureOptionTableColumn; table: FeatureOptionTable }>> {

  const tableColumns = createRegistry<{ column: FeatureOptionTableColumn; table: FeatureOptionTable }>();

  for(const category of categories) {

    for(const table of category.tables ?? []) {

      let shared: FeatureOptionEntry["choices"];

      for(const column of table.columns) {

        const entry = expandOption(category, column.option);
        const key = entry.toLowerCase();
        const option = optionsByName[key];

        // The registry holds every option of the catalog, and an option of another category can expand to the same name a column composes here, so membership in
        // this category's own list is what decides whether the column names one of its options.
        if(!option || !options[category.name]?.includes(option)) {

          throw catalogError("a table column naming no option of its category", entry);
        }

        if(key in tableColumns) {

          throw catalogError("a table column naming an option another column already lays out", entry);
        }

        if(option.choices === undefined) {

          throw catalogError("a table column without choices", entry);
        }

        if(option.style !== undefined) {

          throw catalogError("a table column with a presentation style", entry);
        }

        // The first column's list is the one every other column is held to, so a column that passed the checks above sets it and then compares equal to itself.
        shared ??= option.choices;

        if(!sameChoiceDeclarations(option.choices, shared)) {

          throw catalogError("a table column whose choices differ from the first column's", entry);
        }

        if(!column.label.length) {

          throw catalogError("a table column with an empty label", entry);
        }

        tableColumns[key] = { column, table };
      }

      const first = expandOption(category, table.columns[0].option);

      if(!table.description.length) {

        throw catalogError("a table with an empty description", first);
      }

      if(!table.rowLabel.length) {

        throw catalogError("a table with an empty row label", first);
      }
    }
  }

  return tableColumns;
}

// Build one of the catalog index's registries. Every registry here is keyed on names a plugin declares, so it starts from no prototype: a membership test or a
// bracket read then answers only for what the catalog registered and never for a property every plain object inherits. The assertion is what carries the key and
// value types across, since `Object.create` is declared to return `any`.
function createRegistry<T>(): Record<string, T> {

  return Object.create(null) as Record<string, T>;
}

/**
 * Build the catalog-derived index from raw categories + options. The result carries the raw inputs alongside every derivation needed for O(1) catalog queries -
 * defaults, value-options registry, groups (both directions), renderers, the raw-entry lookup, the link registries, the table registry, and the longest-first
 * cache the entry parser consumes. Throws when a built-in formatter name on a `render` declaration does not resolve, and on any picker declaration the engine
 * cannot honor (see {@link FeatureOptionEntry.choices} and {@link FeatureOptionEntry.multiple}), and when two entries expand to the same lowercased name, and when a
 * `group` names a parent no option registers, refusing a broken parent/child relation at load time rather than leaving a child with no resolvable ancestor,
 * surfacing the misconfiguration at load time rather than degrading a display path in silence. A link between options is refused on the same terms (see
 * {@link FeatureOptionEntry.defaultFrom} and {@link FeatureOptionEntry.includes}): one naming no option or its own, one on or naming an option without choices,
 * one between options whose choices differ, an `includes` on an option that is not `multiple`, a `defaultFrom` on a single choice naming a `multiple` one, and
 * links that lead back to where they started. A table is refused too (see {@link FeatureCategoryEntry.tables}): a column naming no option of its category, an
 * option laid out more than once, in one table or across tables, a column option without choices or with a presentation style, columns whose choices differ, and
 * an empty column label, description or row label.
 *
 * The index is the catalog-side input to every other pure helper in this module. Build it once per catalog; reuse it across every configured-options mutation
 * because the catalog is unchanged across those mutations. Categories without an entry in the options map are skipped silently (a plugin defines a category for
 * future expansion before any option has migrated into it).
 *
 * @param categories - The raw category list.
 * @param options    - The raw options map keyed by category name.
 *
 * @returns The immutable catalog index.
 */
export function buildCatalogIndex(categories: readonly FeatureCategoryEntry[], options: Readonly<Record<string, readonly FeatureOptionEntry[]>>): CatalogIndex {

  const defaults = createRegistry<boolean>();
  const followedOptions = createRegistry<string>();
  const groupParents = createRegistry<string>();
  const groups = createRegistry<string[]>();
  const includedOptions = createRegistry<string>();
  const links: CatalogLink[] = [];
  const multipleOptionNames: string[] = [];
  const optionsByName = createRegistry<FeatureOptionEntry>();
  const renderers = createRegistry<(value: string) => string>();
  const scopes = createRegistry<readonly FeatureOptionScope[]>();
  const valueOptions = createRegistry<number | string | undefined>();

  for(const category of categories) {

    const categoryOptions = options[category.name];

    if(!categoryOptions) {

      continue;
    }

    for(const option of categoryOptions) {

      const entry = expandOption(category, option);
      const key = entry.toLowerCase();

      /* One key, one entry, across the whole catalog. Every registry keyed below reads the lowercased expanded name, so two entries that expand to the same name -
       * a case-variant pair inside one category, or a pair that meets across categories the way `A` + `B.C` and `A.B` + `C` do - would share a key and the later
       * would take the earlier one's place in every derived view. A catalog is the plugin's own declaration, so a collision in it is a declaration bug: it is
       * refused here, at build, rather than resolved into an option that silently answers for another.
       */
      if(key in defaults) {

        throw catalogError("the name \"" + key + "\", which an earlier entry already registered,", entry);
      }

      defaults[key] = option.default;

      // The general raw-entry lookup, keyed exactly as every other registry here is. A consumer that needs the entry itself - the picker read, a plugin walking
      // one option - reads it in O(1) rather than re-walking the categories and options maps to find what the builder already had in hand.
      optionsByName[key] = option;

      // Track value-centric options separately so the lookup index built later knows which entries can carry a value.
      if("defaultValue" in option) {

        valueOptions[key] = option.defaultValue;
      }

      validateChoiceDeclaration(option, entry);

      // Register the catalog-declared renderer when present so logFeature can consult it in O(1) without walking the options map at log time. Boolean options may
      // declare a renderer too - it just goes unused by the logging path - so we register unconditionally rather than gating on isValue here. A string-typed
      // declaration names a built-in formatter from BUILT_IN_FORMATTERS; an unknown name is a misconfiguration, surfaced loudly at catalog-build time rather than
      // silently degraded to the raw-value fallback at log time.
      if(option.render !== undefined) {

        if(typeof option.render === "string") {

          const formatter = resolveBuiltInFormatter(option.render);

          if(formatter === undefined) {

            throw catalogError("unknown built-in formatter \"" + option.render + "\"", entry);
          }

          renderers[key] = formatter;
        } else {

          renderers[key] = option.render;
        }
      }

      // Register the declared scope levels so resolution and the webUI can consult them in O(1) without reaching back into the raw options map. Only a declaring
      // entry gets a key: an option that says nothing about its scopes leaves the lookup empty, which every consumer reads as "valid at every level."
      if(option.scopes) {

        scopes[key] = option.scopes;
      }

      // Collect the list-valued options as the loop meets them, so the catalog carries this derived view the same way it carries the value-option name cache
      // rather than leaving each consumer to re-walk the categories and options maps for it. Declaration order is the catalog's own, which is what orders the
      // answers of every reader built on it.
      if(option.multiple) {

        multipleOptionNames.push(entry);
      }

      if(option.group !== undefined) {

        const expandedGroup = category.name + (option.group.length ? ("." + option.group) : "");

        /* Build both directions of the parent/child relation so callers can walk it either way in O(1) - forward for a parent's children, reverse for an option's
         * parent group. The reverse direction is keyed on the lowercased name every registry here is keyed on, so a lookup answers for whatever spelling the
         * caller holds, while the values on both sides stay expanded names in the catalog's own casing - the spelling scope resolution and the webUI read back.
         */
        (groups[expandedGroup] ??= []).push(entry);
        groupParents[key] = expandedGroup;
      }

      // Gather the option's links as the loop meets them, each named in full the way its group is, so the check after the loop reads them without walking the
      // categories again.
      for(const field of LINK_FIELDS) {

        const target = option[field];

        if(target !== undefined) {

          links.push({ entry, field, option, target: expandOption(category, target) });
        }
      }
    }
  }

  // Every child's parent group must itself be a registered option, checked once the whole catalog has registered rather than inside the loop above so a parent
  // declared later in its category - or in a later category - still resolves. `groups` already carries each parent's children in the catalog's own casing, so a
  // missing parent's own error can name one of them without reconstructing the child's expanded name a second way; `groupParents`, whose keys are already
  // lowercased, is the wrong registry to walk for exactly that reason.
  for(const [ parent, children ] of Object.entries(groups)) {

    if(parent.toLowerCase() in optionsByName) {

      continue;
    }

    // Iterating rather than indexing the first child is what compiles under noUncheckedIndexedAccess with no cast and no widening of the public groups type:
    // for...of answers `string` per element where a bracket read would answer `string | undefined`. The first child of the first unregistered parent throws.
    for(const child of children) {

      throw catalogError("a group naming the parent \"" + parent + "\", which no option registers,", child);
    }
  }

  validateLinks(links, optionsByName);

  // Each accepted link's expanded name goes into its field's registry under the declaring option's key, written from the one list the check above has just
  // accepted, so a registry holds exactly the name the catalog validated and every reader finds it there rather than composing it a second way.
  const linkRegistries: Readonly<Record<LinkField, Record<string, string>>> = { defaultFrom: followedOptions, includes: includedOptions };

  for(const link of links) {

    linkRegistries[link.field][link.entry.toLowerCase()] = link.target;
  }

  const tableColumns = buildTableColumns(categories, options, optionsByName);

  // Cache the value-option names sorted longest-first. parseEntry consumes this directly on every Enable-entry parse; precomputing here means the sort runs once
  // per catalog change rather than once per parse. The list mirrors valueOptions's key set, so any future mutation that touches valueOptions must rebuild through
  // this method to keep the two views consistent.
  const sortedValueOptionNames = Object.keys(valueOptions).sort((a, b) => b.length - a.length);

  return { categories, defaults, followedOptions, groupParents, groups, includedOptions, multipleOptionNames, options, optionsByName, renderers, scopes,
    sortedValueOptionNames, tableColumns, valueOptions };
}

/**
 * Build the configured-options lookup index from a catalog index + the configured-options array. Each entry contributes one or two lookup keys via the shared
 * `parseEntry`: the raw tail and an extracted value key (for value-centric Enable entries). First-write-wins on collision so the earliest entry in
 * the array takes precedence over later duplicates - users hand-editing config and accidentally listing an option twice get the natural "first one is canonical"
 * semantic.
 *
 * Rebuild whenever the configured-options array changes; reuse across reads.
 *
 * @param catalog           - The catalog index that defines what counts as a value-centric option.
 * @param configuredOptions - The array of configured option strings.
 *
 * @returns The immutable lookup index.
 */
export function buildConfigIndex(catalog: CatalogIndex, configuredOptions: readonly string[]): ConfigIndex {

  const lookup = new Map<string, Readonly<{ enabled: boolean; value?: string }>>();

  for(const rawEntry of configuredOptions) {

    const parsed = parseEntry(catalog, rawEntry);

    if(!parsed) {

      continue;
    }

    // The raw tail records the address the entry spells, except where the parse read that tail's last segment as this option's own value: there is no scope there
    // to register, and the value key below is the entry's whole contribution.
    if(!parsed.valueOnly && !lookup.has(parsed.primaryKey)) {

      lookup.set(parsed.primaryKey, { enabled: parsed.enabled });
    }

    if(parsed.valueKey && !lookup.has(parsed.valueKey)) {

      lookup.set(parsed.valueKey, { enabled: true, value: parsed.value });
    }
  }

  return lookup;
}

// Decide whether a lookup key addresses a given option. A key does so when it is the option itself - the global scope - or the option followed by a single
// identifier segment carrying neither a dot nor the payload delimiter, which is the only scoped address the grammar can write: the composer joins an id onto the
// option name with a dot and ends the address at the first "=", so an id holding either character names a scope nothing can write and nothing can resolve. A key
// that is itself a catalog option name is that option rather than a scope of a shorter one: `Enable.Motion.Detect` is the `Motion.Detect` option, never `Motion`
// at a scope named "Detect", and the catalog is what settles it.
//
// Every surface that addresses a scope arbitrates here - the enumerator reading entries back, the resolution walk, the existence probe, and the writers before
// they compose anything - so no two of them can disagree about which option a key belongs to.
function keyAddressesOption({ catalog, key, optionKey }: { catalog: CatalogIndex; key: string; optionKey: string }): boolean {

  if(key === optionKey) {

    return true;
  }

  if(!key.startsWith(optionKey + ".") || (key in catalog.defaults)) {

    return false;
  }

  return isValidScopeId(key.slice(optionKey.length + 1));
}

// Recover a scope identifier in the casing the entry carried. The lookup keys are lowercased slices of the same tail, so the matched key's length is where the
// identifier ends and the option name's length is where it begins. A key equal in length to the option name is the global address, which has no identifier.
function originalId({ key, optionKey, tailOriginal }: { key: string; optionKey: string; tailOriginal: string }): string {

  return (key.length > optionKey.length) ? tailOriginal.slice(optionKey.length + 1, key.length) : "";
}

// Decode a lookup key into the catalog option it addresses and the scope identifier it names, or undefined when the arbitration assigns it to no declared
// option. The grammar allows two candidates only - the key itself, which is an option's global address, and the key up to its last dot, which is a scoped
// address whose identifier is dot-free - and keyAddressesOption stays the one rule that settles each, so this is a lookup over that rule rather than a second
// statement of it. Its consumers are the readers that do not yet know which option an address belongs to - the parser settling a dotted tail, the scope walk,
// and the address decoder reading an entry on its own - while every per-option surface already knows which option it is asking about.
function decodeKey(catalog: CatalogIndex, key: string): { idLower: string; optionKey: string } | undefined {

  if((key in catalog.optionsByName) && keyAddressesOption({ catalog, key, optionKey: key })) {

    return { idLower: "", optionKey: key };
  }

  const lastDot = key.lastIndexOf(".");

  if(lastDot === -1) {

    return undefined;
  }

  const optionKey = key.slice(0, lastDot);

  return ((optionKey in catalog.optionsByName) && keyAddressesOption({ catalog, key, optionKey })) ? { idLower: key.slice(lastDot + 1), optionKey } : undefined;
}

// Read what one parsed entry says at a scope: the value reading when its value key decodes to an address naming that scope, otherwise the primary reading when
// the primary key names it under an option the value reading does not claim. This is enumerateConfiguredEntries' reading rule with the option left open, so a
// scope walk and a per-option walk describe one entry alike - one entry, one reading, and none at all for an entry that says nothing at the identifier asked
// about.
function readingAtScope({ catalog, idLower, parsed }: {

  catalog: CatalogIndex;
  idLower: string;
  parsed: ParsedConfigEntry;
}): { key: string; optionKey: string; value?: string } | undefined {

  const { primaryKey, value, valueKey, valueOnly } = parsed;
  const valueAddress = (valueKey === undefined) ? undefined : decodeKey(catalog, valueKey);

  if((valueKey !== undefined) && (valueAddress?.idLower === idLower)) {

    return { key: valueKey, optionKey: valueAddress.optionKey, value };
  }

  // An entry carrying the mark has no scope reading to report at all, the same short-circuit the per-option enumerator applies before it ever looks at the primary key.
  if(valueOnly) {

    return undefined;
  }

  const primaryAddress = decodeKey(catalog, primaryKey);

  /* The option comparison is the per-option enumerator's "the value key already addressed this option" test, stated with the option left open. A key addresses
   * exactly one option under the arbitration, so asking whether the decoded options are equal asks precisely that...and it is what keeps a segment of
   * whitespace alone, `Enable.Audio.Volume. ` - that option's global value, and an enable at the scope " " to the lookup index - out of a scope walk at " ".
   */
  if((primaryAddress?.idLower === idLower) && (primaryAddress.optionKey !== valueAddress?.optionKey)) {

    return { key: primaryKey, optionKey: primaryAddress.optionKey };
  }

  return undefined;
}

/**
 * Enumerate every configured entry that addresses one feature option, decoding each through the engine's own grammar. This is the supported way to discover which
 * scopes a plugin's users have configured an option at, and with what - a plugin that scans the configured-options array itself is re-implementing the storage
 * format, and the two readings drift the moment the grammar grows.
 *
 * Yields one {@link ConfiguredOptionEntry} per addressing entry, in the order the entries appear in the array, and nothing at all for an option nobody configured.
 * Matching folds case, because the storage format does; the yielded identifiers and values keep the casing the entry was written in, because that is the text the
 * user typed and a consumer displaying it should show it back unchanged.
 *
 * Two things this deliberately does not do, both of which belong to {@link resolveScope}: it applies no precedence - a device entry and a global entry for the
 * same option are two records here, not one winner - and it substitutes no catalog default, so an option with no entries yields nothing rather than a record
 * carrying its default. Ask this what the user wrote; ask {@link resolveScope} what applies. Duplicate entries addressing the same scope each yield a record, so
 * the first-write-wins rule the lookup index applies is visible here as two records rather than resolved away.
 *
 * @param args
 * @param args.catalog           - The catalog index, which defines what counts as a value-centric option and which names are options in their own right.
 * @param args.category          - Optional. The option's category, composed with `option` exactly as {@link expandOption} composes them. Omit it when `option` is
 *                                 already the expanded name.
 * @param args.configuredOptions - The raw configured-options array.
 * @param args.option            - The feature option to enumerate: an option entry or name to be composed with `category`, or the expanded name on its own.
 *
 * @returns A generator over the configured entries addressing the option.
 *
 * @example
 *
 * ```ts
 * // Every device that has this option configured, and the value each one carries.
 * for(const entry of enumerateConfiguredEntries({ catalog, configuredOptions, option: "Audio.Volume" })) {
 *
 *   log.info("Volume is configured.", { enabled: entry.enabled, scope: entry.id.length ? entry.id : "global", value: entry.value });
 * }
 * ```
 *
 * @category Feature Options
 */
export function *enumerateConfiguredEntries({ catalog, category, configuredOptions, option }: {

  catalog: CatalogIndex;
  category?: FeatureCategoryEntry | string;
  configuredOptions: readonly string[];
  option: FeatureOptionEntry | string;
}): Generator<ConfiguredOptionEntry, void, undefined> {

  // An absent category means the caller already holds the expanded name; supplying one composes through the same helper every other call site composes with.
  const expanded = (category === undefined) ? ((typeof option === "string") ? option : option.name) : expandOption(category, option);
  const optionKey = expanded.toLowerCase();

  if(!optionKey.length) {

    return;
  }

  for(const rawEntry of configuredOptions) {

    const parsed = parseEntry(catalog, rawEntry);

    if(!parsed) {

      continue;
    }

    const { primaryKey, tailOriginal, valueKey } = parsed;

    /* One entry can decode two ways - the raw tail, and for a value-centric Enable the extracted value key - and the value reading is the entry's meaning whenever
     * it addresses this option. `Enable.Audio.Volume.ABC==` is the Audio.Volume option carrying ABC==, so that is the record it yields; the lookup index also
     * registers its raw tail, which is not what the entry says about this option.
     */
    if((valueKey !== undefined) && keyAddressesOption({ catalog, key: valueKey, optionKey })) {

      yield { enabled: parsed.enabled, id: originalId({ key: valueKey, optionKey, tailOriginal }), value: parsed.value };

      continue;
    }

    // An entry carrying the mark has no scope reading to report at all, so the primary key is not an address this yields against. The key can spell whatever name a
    // caller asks after - `Enable.Audio.Volume.50` enumerated at the undeclared name `Audio.Volume.50` - and honoring the mark here is what keeps this reader and the
    // lookup index saying the same thing about one entry.
    if(parsed.valueOnly || !keyAddressesOption({ catalog, key: primaryKey, optionKey })) {

      continue;
    }

    yield { enabled: parsed.enabled, id: originalId({ key: primaryKey, optionKey, tailOriginal }) };
  }
}

/**
 * Decode the address one configured entry spells - whether it enables or disables, the option it names, and the scope it names that option at - through the
 * engine's own grammar. This is the reader for a caller holding an entry rather than an option: {@link enumerateConfiguredEntries} answers what the entries say
 * about one option, while this answers what one entry addresses, under the same arbitration, so a dotted address that is itself a declared option's name reads as
 * that option at the global scope and never as a shorter option scoped to an identifier the rest of the name happens to spell.
 *
 * It reads an entry's address and never its value. An entry carrying the payload delimiter answers undefined, and so does one the grammar reads a legacy value
 * in, because what such an entry says about its option is the value reading the enumerator reports. A non-canonical entry, one opening with neither action,
 * answers undefined, as does an address the arbitration assigns to no option the catalog declares.
 *
 * @param catalog  - The catalog index the address is decoded against.
 * @param rawEntry - The configured-options entry to read.
 *
 * @returns The entry's enablement, the option it addresses as its lowercased expanded name, and the scope identifier in the casing the entry carried - the empty
 *          string for the global scope - or undefined when the entry addresses no option of the catalog.
 *
 * @category Feature Options
 */
export function decodeEntryAddress(catalog: CatalogIndex, rawEntry: string): { enabled: boolean; id: string; option: string } | undefined {

  if(rawEntry.includes("=")) {

    return undefined;
  }

  const parsed = parseEntry(catalog, rawEntry);

  // A value key is the parse's statement that the entry carries a legacy value, whose address is that value reading's to report rather than this decoder's.
  if(!parsed || (parsed.valueKey !== undefined)) {

    return undefined;
  }

  const address = decodeKey(catalog, parsed.primaryKey);

  if(!address) {

    return undefined;
  }

  return { enabled: parsed.enabled, id: originalId({ key: parsed.primaryKey, optionKey: address.optionKey, tailOriginal: parsed.tailOriginal }),
    option: address.optionKey };
}

/**
 * Rewrite every entry that decodes as a value form of a catalog option into the canonical `Enable.Option[.id]=value` shape, leaving every other entry exactly as
 * it was found. Pure: does not mutate the input array, and returns the input reference itself when no entry needed rewriting, so reference-equality consumers can
 * detect a no-op without comparing contents.
 *
 * Entries pass through byte-verbatim unless the parser accounts for them completely - boolean options, options absent from the catalog, and malformed strings are
 * never rewritten, because a configuration file is a user's own text and we only reshape the parts whose meaning we can state exactly. Re-composing an entry that
 * is already canonical yields the identical string, so running this repeatedly is stable.
 *
 * The legacy single-trailing-segment form (`Enable.Audio.Volume.50`) modernizes where the catalog declares nothing that says otherwise: the segment is the global
 * value, so the entry rewrites to `Enable.Audio.Volume=50`, the form that states it outright. A segment containing "=" modernizes the same way, because the composer
 * cannot address a scope whose id carries the delimiter. A tail naming a declared option exactly and a segment on an option declaring no global level stay as written,
 * since each is an address whose dotted form is its spelling. A segment the option's declared choices settle one way or the other stays as written too, since what
 * settles it is a catalog declaration a plugin can revise rather than the grammar itself. So does a segment of whitespace alone, which the composer would trim away,
 * and an empty segment, for parity with it.
 *
 * {@link applySetOption} and {@link applyClearOption} run their results through this, which is the whole of the upgrade path: a stored configuration modernizes as
 * part of a save the user already asked for, and never merely because something read it. One consequence is worth stating plainly, since it becomes visible in the
 * saved file: a legacy entry whose dotted tail the engine reads as an id plus a value is rewritten to say so outright, so `Enable.Audio.Volume.St. Andrews` (read
 * as the id "St" carrying the value " Andrews") normalizes to `Enable.Audio.Volume.St=Andrews`, the value trimmed to the canonical domain. Resolution is unchanged
 * apart from that trim - the reading a user may not have intended stops being latent and becomes something they can see and correct.
 *
 * @param catalog           - The catalog index that defines which option names are value-centric.
 * @param configuredOptions - The configured-options array to normalize.
 *
 * @returns The normalized array, or the input array reference itself when every entry was already canonical.
 */
export function normalizeConfiguredOptions(catalog: CatalogIndex, configuredOptions: readonly string[]): readonly string[] {

  let normalized: string[] | undefined;

  for(const [ index, entry ] of configuredOptions.entries()) {

    const canonical = normalizeEntry(catalog, entry);

    if(canonical === entry) {

      continue;
    }

    // Copy on the first entry that actually changes. An array that is already canonical - the common case by far, since the composer only ever writes canonical
    // entries - costs a parse per entry and no allocation at all.
    normalized ??= [...configuredOptions];
    normalized[index] = canonical;
  }

  return normalized ?? configuredOptions;
}

/**
 * Compute the new configured-options array after setting an option's enabled state (and optionally its value) at a given scope. Drops any prior entry addressing
 * the same option-at-scope so the new entry is the sole survivor, then appends the freshly composed entry string. Pure: does not mutate the input array.
 *
 * The composed entry's action segment is canonical "Enable" / "Disable"; the option and id segments preserve the caller's casing for readability since the
 * lookup-index keys are case-insensitive anyway. Values are emitted only when meaningful - disabled or non-value options never carry one - so a subsequent
 * {@link applyClearOption} or {@link applySetOption} addressing the same scope cleanly replaces whatever was there, in either the canonical or the legacy form,
 * because the matcher decodes entries through the same parser.
 *
 * A value always sits behind the payload delimiter, at either scope, which is what makes it free-form: periods, interior spaces, and even further "=" characters
 * need no escaping. Surrounding whitespace is trimmed first, and a value persists only when content survives the trim - see {@link hasValueContent}. At the
 * global scope an enable without content composes the bare entry, which resolution reads as "enabled, no value given". At a device or controller scope this writes
 * no such spelling for an option storing a single value - a scoped entry it composes carries one - so an enable without content reduces to clearing the scope: any entry
 * addressing it is dropped and resolution falls back to inheritance. The surviving entries are normalized on the way through, so the save the caller asked for
 * also modernizes anything still in the legacy form.
 *
 * An option declaring {@link FeatureOptionEntry.multiple} reads a SUPPLIED empty value as content-bearing rather than as nothing given: the empty selection is a
 * state the list can be in, told apart from the bare enable that resolves the option's default, so it composes the bare-delimiter entry at either scope. This
 * turns on the caller supplying the value, not on what the value says: omit `value` and a list behaves like every other option, composing the bare entry
 * globally and reducing to a clear at a scope.
 *
 * A scoped write whose id cannot address the option is refused outright rather than composed, because the entry it would produce is one the readers would
 * attribute elsewhere: an id carrying a period or an equals sign has no spelling in the address grammar, and an id whose composed address is itself a catalog
 * option would write that option's own entry under another option's name. A global write has no id to check, and a legal scoped write is unaffected.
 *
 * @param options
 * @param options.args              - The mutation intent: option key, optional scope id, enabled state, optional value. See {@link SetOptionArgs}.
 * @param options.catalog           - The catalog index that defines what counts as a value-centric option (which determines whether to emit a value at all), and
 *                                    which settles whether a scoped target belongs to this option or to another one.
 * @param options.configuredOptions - The current configured-options array.
 *
 * @returns The new configured-options array - a fresh allocation whenever an entry was written or removed, or the input array reference itself when a scoped
 *          enable that reduced to a clear found nothing to drop, mirroring {@link applyClearOption}'s reference-stable no-op.
 *
 * @throws `Error` naming the id and the option when a present id cannot address a scope of that option.
 */
export function applySetOption(
  { args, catalog, configuredOptions }: { args: SetOptionArgs; catalog: CatalogIndex; configuredOptions: readonly string[] }
): readonly string[] {

  validateWriteTarget({ catalog, id: args.id, option: args.option });

  // A value is meaningful only on an Enable of a value-centric option, and only when it carries content; everything else composes the bare address.
  const valued = args.enabled && isValueOption(catalog, args.option);
  const trimmed = (valued && (args.value !== undefined)) ? args.value.toString().trim() : "";

  // The one value without content that persists: an empty selection the caller supplied for a list option. "On, with nothing selected" is a state that list can
  // be in and has to be tellable from the bare enable, so it composes the bare-delimiter entry the parser reads back as exactly that. The caller's supplying the
  // value is what makes it a selection - an omitted value says nothing about the list and keeps the plain enable.
  const emptySelection = valued && (args.value !== undefined) && !trimmed.length && isMultipleOption(catalog.optionsByName[args.option.toLowerCase()]);
  const value = (valued && (hasValueContent(trimmed) || emptySelection)) ? trimmed : undefined;

  // A value-centric option enabled at a scope persists only with a value, the empty selection above included. The writer composes no scoped spelling for "enabled
  // here, nothing given" - on an option declaring no domain the bare form puts the id where the legacy grammar reads a global value - so the request reduces to its
  // observable meaning: any entry addressing the scope is dropped and resolution falls back to inheritance. Delegating states that reduction literally, and carries
  // applyClearOption's reference-stable no-op with it.
  if(valued && (value === undefined) && args.id?.length) {

    return applyClearOption({ args: { id: args.id, option: args.option }, catalog, configuredOptions });
  }

  const target = targetKey(args.option, args.id);

  // The entries that survive the replacement modernize as part of the save the caller already asked for. The entry composed below is canonical by construction, so
  // it needs no pass of its own.
  const surviving = normalizeConfiguredOptions(catalog, configuredOptions.filter((entry) => !entryAddressesScope({ catalog, rawEntry: entry, target })));

  return [ ...surviving, composeEntry({ enabled: args.enabled, id: args.id, option: args.option, value }) ];
}

/**
 * Compute the new configured-options array after clearing every entry addressing an option at a given scope. The match is value-aware: for value-centric options
 * it covers the bare scoped entry and any entry carrying a value, in either the canonical or the legacy form, so a subsequent {@link applySetOption} cleanly
 * replaces whatever was there.
 *
 * Pure: does not mutate the input array. When no entry matched the target and none needed modernizing, returns the input array reference unchanged so
 * reference-equality consumers can detect a no-op without a contents comparison. Surviving entries are normalized on the way through, so a clear carries the same
 * upgrade-on-save behavior a set does. See {@link normalizeConfiguredOptions}.
 *
 * A scoped clear whose id cannot address the option is refused on the same terms {@link applySetOption} refuses a write, and for a sharper reason: an id whose
 * composed address is itself a catalog option would delete that option's own entry in the name of clearing a scope of a shorter one. A global clear has no id to
 * check, and a legal scoped clear is unaffected.
 *
 * @param options
 * @param options.args              - The addressing intent: option key, optional scope id. See {@link ClearOptionArgs}.
 * @param options.catalog           - The catalog index that defines what counts as a value-centric option (which the matcher consults via the shared parser), and
 *                                    which settles whether a scoped target belongs to this option or to another one.
 * @param options.configuredOptions - The current configured-options array.
 *
 * @returns The new configured-options array, or the input array reference itself when nothing matched and nothing needed rewriting.
 *
 * @throws `Error` naming the id and the option when a present id cannot address a scope of that option.
 */
export function applyClearOption(
  { args, catalog, configuredOptions }: { args: ClearOptionArgs; catalog: CatalogIndex; configuredOptions: readonly string[] }
): readonly string[] {

  validateWriteTarget({ catalog, id: args.id, option: args.option });

  const target = targetKey(args.option, args.id);
  const filtered = configuredOptions.filter((entry) => !entryAddressesScope({ catalog, rawEntry: entry, target }));
  const normalized = normalizeConfiguredOptions(catalog, filtered);

  // Reference-stable no-op: nothing matched the target and no survivor needed rewriting, so callers comparing references see no change without inspecting contents.
  return ((normalized === filtered) && (filtered.length === configuredOptions.length)) ? configuredOptions : normalized;
}

/**
 * Enumerate every configured entry that says something at one scope identifier, whichever option it addresses, decoding each through the engine's own grammar.
 * This is the scope-level complement of {@link enumerateConfiguredEntries}: that one asks what a single option says everywhere, this one asks what a single
 * identity has configured across the whole catalog, which is the question a consumer sweeping a controller it no longer manages is actually asking.
 *
 * Yields one {@link ConfiguredScopeEntry} per entry reading at the identity, in the order the entries appear in the array, and nothing at all for an identity
 * nobody configured. An entry has one reading at most - the value reading where the address its value sits at names the identity, the primary reading otherwise -
 * exactly as the per-option enumerator weighs the two.
 *
 * The reading rule is {@link enumerateConfiguredEntries}' own, which is what lets a consumer's sweep and the scope transforms beside this agree entry for entry.
 * An entry whose trailing segment reads as a global value, `Enable.Audio.Volume.ABC`, addresses no identity, so a walk of the scope `ABC` does not report it, and
 * neither {@link applyClearScope} nor {@link applyClearOption} at that identifier removes it. Where a segment of whitespace alone reads as a global value, the lookup
 * index also registers it at that id, so the per-option clear drops it while this walk reports nothing.
 *
 * An empty identifier addresses nothing and yields nothing. The global level belongs to {@link enumerateConfiguredEntries} one option at a time, because an empty
 * string matching every global entry would let a consumer's unset variable walk the whole configuration.
 *
 * @param args
 * @param args.catalog           - The catalog index, which defines what counts as a value-centric option and which names are options in their own right.
 * @param args.configuredOptions - The raw configured-options array.
 * @param args.id                - The scope identifier to walk. Matching folds case, because the storage format does.
 *
 * @returns A generator over the configured entries reading at that scope.
 *
 * @example
 *
 * ```ts
 * // Everything this controller has configured, option by option, before its settings are swept.
 * for(const entry of enumerateScopeEntries({ catalog, configuredOptions, id: controller.mac })) {
 *
 *   log.info("The controller carries a configured option.", { enabled: entry.enabled, option: entry.option, value: entry.value });
 * }
 * ```
 *
 * @category Feature Options
 */
export function *enumerateScopeEntries({ catalog, configuredOptions, id }: {

  catalog: CatalogIndex;
  configuredOptions: readonly string[];
  id: string;
}): Generator<ConfiguredScopeEntry, void, undefined> {

  const idLower = id.toLowerCase();

  if(!idLower.length) {

    return;
  }

  for(const rawEntry of configuredOptions) {

    const parsed = parseEntry(catalog, rawEntry);

    if(!parsed) {

      continue;
    }

    const reading = readingAtScope({ catalog, idLower, parsed });

    if(!reading) {

      continue;
    }

    const { key, optionKey, value } = reading;

    // The identifier and the option name are handed back in the casing the entry carried, the same "show back what the user typed" rule the per-option
    // enumerator follows. A reading carrying no value omits the property rather than carrying an undefined one, so a boolean record compares equal to the
    // shape a caller writes out.
    const entry: ConfiguredScopeEntry = { enabled: parsed.enabled, id: originalId({ key, optionKey, tailOriginal: parsed.tailOriginal }),
      option: parsed.tailOriginal.slice(0, optionKey.length) };

    yield (value === undefined) ? entry : { ...entry, value };
  }
}

/**
 * Compute the new configured-options array after forgetting every entry that reads at one scope identifier, whichever option it addresses. This is the
 * scope-level complement of {@link applyClearOption}: a consumer sweeping an identity it no longer manages forgets that identity's whole configuration in one
 * call rather than walking the catalog option by option.
 *
 * What counts as "at the scope" is {@link enumerateScopeEntries}' reading, so this and the sweep a consumer runs through that enumerator agree entry for entry.
 * The raw entry is the unit: an entry whose reading names the scope is dropped whole, exactly as {@link applyClearOption} drops such an entry whole, and an entry
 * reading at another identity or at none at all stays. Nothing is rewritten to carry part of what a dropped entry said, because a sweep forgets entries rather than
 * editing them.
 *
 * An empty identifier addresses nothing and answers the input reference untouched. Nothing here throws: an identifier the address grammar has no spelling for
 * simply matches nothing, and an entry whose key the catalog claims as an option in its own right is at no scope at all by the arbitration.
 *
 * Pure: does not mutate the input array. Surviving entries are normalized on the way through, so a sweep carries the same upgrade-on-save behavior a set does,
 * and the input array reference comes back when nothing matched and nothing needed rewriting.
 *
 * @param options
 * @param options.args              - The addressing intent: the scope identifier to forget. See {@link ClearScopeArgs}.
 * @param options.catalog           - The catalog index the entries decode against.
 * @param options.configuredOptions - The current configured-options array.
 *
 * @returns The new configured-options array, or the input array reference itself when nothing was at the scope and nothing needed rewriting.
 */
export function applyClearScope(
  { args, catalog, configuredOptions }: { args: ClearScopeArgs; catalog: CatalogIndex; configuredOptions: readonly string[] }
): readonly string[] {

  const idLower = args.id.toLowerCase();

  if(!idLower.length) {

    return configuredOptions;
  }

  // One parse per entry, and the reader's answer settles it: an entry whose reading names the identity is forgotten, and an entry reading at another identity or
  // at none at all survives.
  const filtered = configuredOptions.filter((rawEntry) => {

    const parsed = parseEntry(catalog, rawEntry);

    return !parsed || (readingAtScope({ catalog, idLower, parsed }) === undefined);
  });
  const normalized = normalizeConfiguredOptions(catalog, filtered);

  // Reference-stable no-op: nothing was at the scope and no survivor needed rewriting, so callers comparing references see no change without inspecting contents.
  return ((normalized === filtered) && (filtered.length === configuredOptions.length)) ? configuredOptions : normalized;
}

/**
 * Compute the new configured-options array after moving every entry at one scope identifier onto another. This is the transform a plugin runs when an identity it
 * addresses feature options by changes - an address the settings were keyed to until credentials named a serial, or an address the user edited - so the
 * configuration the user built for that thing follows it rather than being stranded under a name nothing resolves any more.
 *
 * What moves is what {@link enumerateScopeEntries} reads at `from`, written at `to` through {@link applySetOption}, so every form arrives in the destination's
 * canonical spelling: a disable moves as a disable, a value moves with its value, and a list's empty selection moves as the empty selection. A reading that writer
 * composes no scoped spelling for - a bare enable - reduces through its own rule to nothing written, and the source entry is forgotten with the rest.
 *
 * The destination outranks the source. An option the destination already carries an entry for keeps the entry it has, and the source's entry for that option is
 * forgotten rather than moved, because the settings built against the identity in use are the ones the user is looking at. The array's own first-write-wins rule
 * carries over the same way: where the source carries two entries for one option, the one the lookup index resolves is the one that moves.
 *
 * A move onto the same scope, in any casing, answers the input reference untouched - it is the case a consumer hits on every save whose identity did not change,
 * and it must never read as a deletion. A source carrying nothing answers the input reference too, with no normalization pass, so "nothing moved" is exactly "the
 * array is the same reference".
 *
 * Pure: does not mutate the input array. The whole transform composes {@link applySetOption} and {@link applyClearScope}, which is what states the entry grammar
 * once, and a refusal either of them raises leaves nothing half-applied.
 *
 * @param options
 * @param options.args              - The two identities the move runs between. See {@link MoveScopeArgs}.
 * @param options.catalog           - The catalog index the entries decode against.
 * @param options.configuredOptions - The current configured-options array.
 *
 * @returns The new configured-options array, or the input array reference itself when the move was onto the same scope or the source carried nothing.
 *
 * @throws `Error` naming the destination when it cannot address a scope at all, raised before anything is read so a bad destination is refused whether or not the
 *         source carries entries, and the refusal {@link applySetOption} raises when the destination composed with a moved option is itself a catalog option.
 */
export function applyMoveScope(
  { args, catalog, configuredOptions }: { args: MoveScopeArgs; catalog: CatalogIndex; configuredOptions: readonly string[] }
): readonly string[] {

  if(!isValidScopeId(args.to)) {

    throw new Error("FeatureOptions: \"" + args.to + "\" cannot address a scope, because " + SCOPE_ID_RULE + ".");
  }

  // A move onto the identity the entries already sit at is a no-op rather than a round trip through the writers, which is what keeps a save whose identity did
  // not change from reading as a sweep of that identity.
  if(args.from.toLowerCase() === args.to.toLowerCase()) {

    return configuredOptions;
  }

  // The options the destination already speaks for, which the source cannot displace. The same set collects the options moved in this call, so a second source
  // entry for an option that already moved is forgotten with the source rather than overwriting what the first one wrote.
  const claimed = new Set<string>();

  for(const entry of enumerateScopeEntries({ catalog, configuredOptions, id: args.to })) {

    claimed.add(entry.option.toLowerCase());
  }

  let moved = false;
  let next = configuredOptions;

  // The source is read from the array as it was handed over, while the writes accumulate on the array they build...the two scopes are distinct, so no write can
  // disturb a reading still to come.
  for(const entry of enumerateScopeEntries({ catalog, configuredOptions, id: args.from })) {

    moved = true;

    const optionKey = entry.option.toLowerCase();

    if(claimed.has(optionKey)) {

      continue;
    }

    claimed.add(optionKey);
    next = applySetOption({ args: { enabled: entry.enabled, id: args.to, option: entry.option, value: entry.value }, catalog, configuredOptions: next });
  }

  // Nothing read at the source, so nothing is written and nothing is swept - and skipping the clear is what keeps the answer reference-identical rather than a
  // normalized copy of an array the caller never asked to have rewritten.
  if(!moved) {

    return configuredOptions;
  }

  return applyClearScope({ args: { id: args.from }, catalog, configuredOptions: next });
}

// Read one scoped entry from the lookup index, and only when the arbitration assigns the composed key to the option being asked about. A key the catalog claims as
// an option in its own right carries that option's own global entry, never a scope of a shorter name, so a scoped read passes over it and the caller's walk
// continues to the next level: a read answers a question rather than enforcing a write, so an address that cannot mean what was asked simply does not match. An
// option the catalog does not declare claims no key at all, which is what lets an entry left behind by a removed option go on resolving as it always has.
function scopedEntry(
  { catalog, configIndex, id, optionKey }: { catalog: CatalogIndex; configIndex: ConfigIndex; id: string; optionKey: string }
): ReturnType<ConfigIndex["get"]> {

  const key = optionKey + "." + id.toLowerCase();

  return keyAddressesOption({ catalog, key, optionKey }) ? configIndex.get(key) : undefined;
}

/**
 * Resolve a feature option through the scope hierarchy in a single traversal. Returns the scope where the option was found, its enabled state, and the raw value
 * for value-centric options. This is the core resolution primitive that every higher-level query builds on - {@link FeatureOptions.test}, {@link FeatureOptions.scope},
 * and {@link FeatureOptions.value} each consume the same `ResolvedOptionEntry` shape from one walk, and {@link FeatureOptions.logFeature} reads several levels,
 * each through the `test` and `value` readers built on it.
 *
 * Resolution precedence: device beats controller beats global beats default. An explicit entry at a higher-precedence scope short-circuits the lookup, so the
 * cost is O(1) in the configured-options array size.
 *
 * The walk visits only the levels the option's catalog entry declares through {@link FeatureOptionEntry.scopes}. An option that declares nothing is valid
 * everywhere and walks every level; one that names its levels resolves at those and skips a configured entry sitting at any other, so an entry written where the
 * option was never meant to apply cannot reach the accessories it was never meant to reach.
 *
 * @param args
 * @param args.catalog            - The catalog index (consulted for the default when no scope matched).
 * @param args.configIndex        - The configured-options lookup index.
 * @param args.controller         - Optional controller scope identifier.
 * @param args.defaultReturnValue - Fallback for options that don't appear in the catalog's defaults. Defaults to false.
 * @param args.device             - Optional device scope identifier.
 * @param args.option             - The option key to resolve (case-insensitive).
 *
 * @returns The resolved view: scope, enabled state, optional raw value.
 */
export function resolveScope({ catalog, configIndex, controller, defaultReturnValue = false, device, option }: {

  catalog: CatalogIndex;
  configIndex: ConfigIndex;
  controller?: string;
  defaultReturnValue?: boolean;
  device?: string;
  option: string;
}): ResolvedOptionEntry {

  const normalizedOption = option.toLowerCase();

  // The option's declared levels, looked up once and consulted by each of the level checks below. Undefined means the entry declared nothing, in which case every
  // level is walked. A configured entry at a level the option does not declare is skipped and the walk continues downward, exactly as though the user had never
  // written it - which is what makes the declaration true for every query built on this one traversal.
  const declaredScopes = catalog.scopes[normalizedOption];

  if(device && (!declaredScopes || declaredScopes.includes("device"))) {

    const deviceEntry = scopedEntry({ catalog, configIndex, id: device, optionKey: normalizedOption });

    if(deviceEntry) {

      return { enabled: deviceEntry.enabled, optionValue: deviceEntry.value, scope: "device" };
    }
  }

  if(controller && (!declaredScopes || declaredScopes.includes("controller"))) {

    const controllerEntry = scopedEntry({ catalog, configIndex, id: controller, optionKey: normalizedOption });

    if(controllerEntry) {

      return { enabled: controllerEntry.enabled, optionValue: controllerEntry.value, scope: "controller" };
    }
  }

  // The key at this level is the option's own name, which the arbitration assigns to that option by rule, so there is nothing here for a scoped read's guard
  // to decide.
  if(!declaredScopes || declaredScopes.includes("global")) {

    const globalEntry = configIndex.get(normalizedOption);

    if(globalEntry) {

      return { enabled: globalEntry.enabled, optionValue: globalEntry.value, scope: "global" };
    }
  }

  // The option hasn't been set at any scope it is valid at, so return the catalog default. A default belongs to the option itself rather than to any level, so it
  // applies whatever the declaration says - an option whose only configured entry sits at an undeclared level lands here. The defaultReturnValue parameter covers
  // the case where the option is not in the catalog at all - typically a misspelling or a stale call site referring to an option that was removed from the catalog.
  return { enabled: getDefaultValue({ catalog, defaultReturnValue, option }), scope: "none" };
}

/**
 * Answer a value option's default text at an identity: the selection of the option its {@link FeatureOptionEntry.defaultFrom} names when that selection is not
 * empty, and its own declared `defaultValue` otherwise. What an option follows is its entry in the catalog's {@link CatalogIndex.followedOptions}, the expanded
 * name the catalog build composed, so the read composes no name of its own, and an option declaring no `defaultFrom` answers its declaration, as
 * {@link FeatureOptions.valueDefault} does, for one registry miss more.
 *
 * The followed option's selection is read as a plugin reads it - {@link resolveValueList} with `defaultWhenUnset`, at the same identity and over the caller's
 * domain - so a followed option that is disabled, or whose selection is empty or names nothing the domain offers, hands the answer back to `defaultValue`, and one
 * that follows another option in turn answers through that one. The selection comes back in the list grammar, a single choice's as its one member. This is the
 * one statement of the default every read answers: {@link FeatureOptions.value} for an option nobody configured, {@link FeatureOptions.valueList} at its
 * `defaultWhenUnset` substitution, and the settings page's preview and the default its commits compare against.
 *
 * @param args
 * @param args.catalog     - The catalog index.
 * @param args.configIndex - The configured-options lookup index.
 * @param args.controller  - Optional controller scope identifier.
 * @param args.device      - Optional device scope identifier.
 * @param args.domain      - Optional. The values the option offers in this context, the domain a followed selection is read against. See
 *                           {@link ValueListArgs.domain}.
 * @param args.option      - The option key (case-insensitive).
 *
 * @returns The default text, or `undefined` for an option that is not value-centric and for one the catalog does not carry.
 *
 * @category Feature Options
 */
export function resolveValueDefault({ catalog, configIndex, controller, device, domain, option }: {

  catalog: CatalogIndex;
  configIndex: ConfigIndex;
  controller?: string;
  device?: string;
  domain?: readonly string[];
  option: string;
}): string | undefined {

  const key = option.toLowerCase();
  const followed = catalog.followedOptions[key];

  if(followed === undefined) {

    return catalog.valueOptions[key]?.toString();
  }

  const selection = resolveValueList({ catalog, configIndex, controller, defaultWhenUnset: true, device, domain, option: followed });

  return selection.length ? formatValueList(selection) : catalog.valueOptions[key]?.toString();
}

/**
 * Answer what a picker option's stored value selects, resolved through the scope hierarchy: the pure form of {@link FeatureOptions.valueList}, which delegates
 * here, so a reducer-driven consumer holding the catalog and configured-options indices reads a list exactly as a plugin does. See that method for the readings
 * each domain gives and for what `defaultWhenUnset` changes.
 *
 * @param args
 * @param args.catalog          - The catalog index.
 * @param args.configIndex      - The configured-options lookup index.
 * @param args.controller       - Optional controller scope identifier.
 * @param args.defaultWhenUnset - Optional. Read an option enabled with nothing stored as its default. See {@link ValueListArgs}.
 * @param args.device           - Optional device scope identifier.
 * @param args.domain           - Optional values available in this context.
 * @param args.option           - Feature option to read (case-insensitive).
 *
 * @returns The selected values, or an empty list when the option resolves to none.
 *
 * @category Feature Options
 */
export function resolveValueList({ catalog, configIndex, controller, defaultWhenUnset, device, domain, option }: ValueListArgs & {

  catalog: CatalogIndex;
  configIndex: ConfigIndex;
}): readonly string[] {

  const entry = catalog.optionsByName[option.toLowerCase()];

  if(!entry || !isValueOption(catalog, option)) {

    return [];
  }

  const reading: ValueReading = { catalog, configIndex, controller, device, domain, option };
  const resolvedValue = resolvedValueText(reading, resolveScope(reading));

  // The substitution keys on the one resolution that means "enabled here, nothing given" and on no other. `null` is disabled or not value-centric, where there
  // is nothing to default to, and the empty string is a list the user emptied on purpose, where the default is precisely what they said they did not want. An
  // option carrying no registered default substitutes undefined and falls through to the empty list below, exactly as it reads without the flag.
  const value = (defaultWhenUnset && (resolvedValue === undefined)) ? resolveValueDefault(reading) : resolvedValue;

  if((value === null) || (value === undefined)) {

    return [];
  }

  // The caller's domain wins, then the inline list the catalog already holds - restating a static list at the call site would give the same option a second
  // declaration of what it offers. A source-backed option has neither, since the domain it draws on lives on the page.
  const resolvedDomain = domain ?? inlineChoices(entry)?.map((choice) => choice.value);

  if(resolvedDomain) {

    return selectValues({ domain: resolvedDomain, multiple: isMultipleOption(entry), value }).selected;
  }

  return isMultipleOption(entry) ? parseValueList(value) : [value];
}

// The arguments one read of one option at one identity takes: the catalog and configured-options indices, the identity, the option, and the domain a list is read
// against. The scope walk accepts the same object, so a read that walks the hierarchy and then renders the result hands the walk and the rendering the one object
// it built.
interface ValueReading {

  catalog: CatalogIndex;
  configIndex: ConfigIndex;
  controller?: string;
  defaultReturnValue?: boolean;
  device?: string;
  domain?: readonly string[];
  option: string;
}

/* Render a resolved view into the value vocabulary every value read answers in - a string, `null` for a disabled option, `undefined` for one enabled at an
 * explicit scope with nothing stored - closing an option nobody configured with its default. The class's `value` and `consolidatedValue` render through here and
 * so does resolveValueList, so the order the readings are taken in is stated once and no read can come to take a resolution differently from another.
 *
 * The reading arrives whole, as the object the caller's scope walk was handed, rather than spread into an arguments object of its own. `value` is a hot path, and
 * sharing the walk's object holds a read to the one object its walk needs anyway, so following a default costs an option declaring no `defaultFrom` nothing but
 * one lookup more where nothing was configured.
 */
function resolvedValueText(reading: ValueReading, resolved: ResolvedOptionEntry): Nullable<string | undefined> {

  // If the option has been explicitly disabled at any scope, or wasn't configured and its default is disabled, there's no value.
  if(!resolved.enabled) {

    return null;
  }

  // If we found a non-empty explicit value in the index, return it. An empty string is deliberately treated as unspecified for an option storing a single value -
  // from the user's perspective an empty value is the same as not setting one - so it falls through to the default or "enabled, no value" resolution below rather
  // than being returned verbatim.
  if(resolved.optionValue) {

    return resolved.optionValue;
  }

  // A list reads its stored empty the other way: the user unchecked everything, which is a selection they made and not a value they omitted, so it comes back
  // verbatim. Only the stored empty reaches here - a non-empty value returned above - so the catalog lookup runs on the one state that needs it.
  if((resolved.optionValue === "") && isMultipleOption(reading.catalog.optionsByName[reading.option.toLowerCase()])) {

    return resolved.optionValue;
  }

  // The option is enabled but has no explicit value. If it wasn't configured at any scope (scope is "none"), its default answers, read at the same identity and
  // over the same domain as the option itself.
  if(resolved.scope === "none") {

    return resolveValueDefault(reading) ?? null;
  }

  // The option is enabled at an explicit scope but no value was provided...return undefined to indicate "enabled, no value."
  return undefined;
}

/**
 * Return the catalog-declared default for a feature option, falling back to a caller-supplied default for options that don't appear in the catalog at all.
 *
 * @param args
 * @param args.catalog            - The catalog index.
 * @param args.defaultReturnValue - Fallback when the option is not in the catalog's defaults map. Defaults to false.
 * @param args.option             - The option key (case-insensitive).
 *
 * @returns The default value: catalog declaration if present, fallback otherwise.
 */
export function getDefaultValue({ catalog, defaultReturnValue = false, option }: { catalog: CatalogIndex; defaultReturnValue?: boolean; option: string }): boolean {

  return catalog.defaults[option.toLowerCase()] ?? defaultReturnValue;
}

/**
 * Return whether a feature option is value-centric (carries a `defaultValue` in its catalog declaration). The presence of the option's lowercased key in the
 * catalog's `valueOptions` map is the SSOT for this predicate.
 *
 * @param catalog - The catalog index.
 * @param option  - The option key (case-insensitive). Empty string returns false.
 *
 * @returns True for value-centric options, false otherwise.
 */
export function isValueOption(catalog: CatalogIndex, option: string): boolean {

  if(!option) {

    return false;
  }

  return option.toLowerCase() in catalog.valueOptions;
}

/**
 * Return whether an option has been explicitly configured at the given scope. Distinct from {@link resolveScope}, which walks the hierarchy; this predicate
 * answers only "did the user set this entry at THIS scope?" without consulting any higher or lower scopes.
 *
 * It reads the configured entries alone and so is blind to {@link FeatureOptionEntry.scopes}: "is this configured" and "does this apply" are different questions,
 * and an entry written at a level the option does not declare is still an entry the user typed. Ask {@link resolveScope} when the question is whether the option
 * takes effect.
 *
 * A scoped question goes through the same arbitration every other reader and every writer consults, so an address the catalog claims for another option reads
 * false here: an entry at `Motion.Detect.Sensitivity` is the `Motion.Detect.Sensitivity` option's own entry, not the `Motion.Detect` option configured at a scope
 * named "Sensitivity".
 *
 * @param args
 * @param args.catalog     - The catalog index, which settles whether a scoped address belongs to this option or to another one.
 * @param args.configIndex - The configured-options lookup index.
 * @param args.id          - Optional scope identifier (device or controller). Omit to address the global scope.
 * @param args.option      - The option key (case-insensitive).
 *
 * @returns True when an explicit entry addresses this option-at-scope.
 */
export function optionExists({ catalog, configIndex, id, option }: { catalog: CatalogIndex; configIndex: ConfigIndex; id?: string; option: string }): boolean {

  const optionKey = option.toLowerCase();

  return id?.length ? (scopedEntry({ catalog, configIndex, id, optionKey }) !== undefined) : configIndex.has(optionKey);
}

/**
 * Return whether a grouped option's parent is currently enabled at the given scope. For options that aren't grouped (no `group` property in the catalog entry),
 * always returns `true` - there is no dependency to fail. For grouped options, traverses the scope hierarchy via {@link resolveScope} to evaluate the parent's
 * effective state at the requested device + controller view.
 *
 * This is the SSOT for "is this option's row currently usable?" Every caller that wants to know whether to render a grouped option's row, count it as visible,
 * or honor its dependency-hidden state asks this function rather than reconstructing the parent path themselves. The reverse-lookup from option to parent uses
 * the pre-built `catalog.groupParents` index, so the predicate is O(1) regardless of option-key length.
 *
 * @param args
 * @param args.catalog            - The catalog index.
 * @param args.configIndex        - The configured-options lookup index.
 * @param args.controller         - Optional controller scope identifier.
 * @param args.defaultReturnValue - Fallback default for options not in the catalog. Defaults to false.
 * @param args.device             - Optional device scope identifier.
 * @param args.option             - Fully-qualified feature option string (e.g., `"Motion.Sensitivity"`). Case-insensitive.
 *
 * @returns `true` when the option has no dependency or its parent is currently enabled at the requested scope; `false` when the parent is currently disabled.
 */
export function isDependencyMet({ catalog, configIndex, controller, defaultReturnValue = false, device, option }: {

  catalog: CatalogIndex;
  configIndex: ConfigIndex;
  controller?: string;
  defaultReturnValue?: boolean;
  device?: string;
  option: string;
}): boolean {

  const parent = catalog.groupParents[option.toLowerCase()];

  if(!parent) {

    return true;
  }

  return resolveScope({ catalog, configIndex, controller, defaultReturnValue, device, option: parent }).enabled;
}

// Utility function to parse and return a numeric configuration parameter. Distinguishes exactly two outcomes: null when the option is explicitly disabled, and
// undefined-or-a-parsed-number for everything else - unset, set but unparseable, or successfully parsed - matching the public getInteger/getFloat contract, which
// likewise groups "doesn't exist" and "couldn't be parsed" under a single undefined outcome.
function parseOptionNumeric(option: Nullable<string | undefined>, convert: (value: string) => number): Nullable<number | undefined> {

  // If the option is disabled (null) or we don't have it configured (undefined), preserve that distinction in the return value so callers can tell the two apart.
  if(!option) {

    return (option === null) ? null : undefined;
  }

  const convertedValue = convert(option);

  if(Number.isNaN(convertedValue)) {

    return undefined;
  }

  return convertedValue;
}

// One level's state of an option as logFeature compares it: whether the option is enabled there and, for an enabled value-centric option, the value it resolves
// to. The value is absent for a disabled option and for one that is not value-centric, so a value only ever compares against another level's value.
interface FeatureLogState {

  enabled: boolean;
  value?: string;
}

// One level a logFeature call reaches, beside the owner, logger, and label a line naming it carries. The owner id is absent at the global level, which has none.
interface FeatureLogLevel {

  id?: string;
  label: string;
  log: HomebridgePluginLogging;
  scope: FeatureOptionScope;
  state: FeatureLogState;
}

/**
 * FeatureOptions provides a hierarchical feature option system for plugins and applications.
 *
 * Supports global, controller, and device-level configuration, value-centric feature options, grouping, and category management.
 *
 * This class is the imperative façade over the pure functional core exposed by this module ({@link buildCatalogIndex}, {@link applySetOption},
 * {@link applyClearOption}, {@link resolveScope}, etc.). Reducer-driven consumers that want immutable state should call the pure functions directly; imperative
 * Node-side plugin code uses this class for the same semantics with mutation-friendly ergonomics.
 *
 * @example
 *
 * ```ts
 * // Define categories and options.
 * const categories = [
 *
 *   { name: "motion", description: "Motion Options" },
 *   { name: "audio", description: "Audio Options" }
 * ];
 *
 * const options = {
 *
 *   motion: [
 *     { name: "detect", default: true, description: "Enable motion detection." }
 *   ],
 *
 *   audio: [
 *     { name: "volume", default: false, defaultValue: 50, description: "Audio volume." }
 *   ]
 * };
 *
 * // Instantiate FeatureOptions.
 * const featureOpts = new FeatureOptions(categories, options, ["Enable.motion.detect"]);
 *
 * // Check if a feature is enabled.
 * const motionEnabled = featureOpts.test("motion.detect");
 *
 * // Get a value-centric feature option.
 * const volume = featureOpts.value("audio.volume");
 * ```
 *
 * @see FeatureOptionEntry
 * @see FeatureCategoryEntry
 * @see OptionScope
 */
export class FeatureOptions {

  /**
   * Default return value for unknown options (defaults to false).
   */
  public defaultReturnValue: boolean;

  #catalog: CatalogIndex;
  #configIndex: ConfigIndex;
  #configuredOptions: string[];

  // The lines logFeature has written, one key per line. #reset is the one place it is cleared, and `defaultReturnValue` is no reset point, so assigning it
  // re-arms no line.
  readonly #loggedFeatures = new Set<string>();

  /**
   * Create a new FeatureOptions instance.
   *
   * @param categories        - Array of feature option categories.
   * @param options           - Dictionary mapping category names to arrays of feature options.
   * @param configuredOptions - Optional. Array of currently configured option strings. A plugin's configuration arrives untyped, so a setting that is not a list
   *                            of strings is read for the strings it holds: a list keeps them and drops anything else, and any other value holds no entries.
   *
   * @example
   *
   * ```ts
   * const featureOpts = new FeatureOptions(categories, options, ["Enable.motion.detect"]);
   * ```
   */
  constructor(categories: FeatureCategoryEntry[], options: Record<string, FeatureOptionEntry[]>, configuredOptions: string[] = []) {

    this.#catalog = buildCatalogIndex(categories, options);
    this.#configuredOptions = readOptionsSetting(configuredOptions);
    this.#configIndex = buildConfigIndex(this.#catalog, this.#configuredOptions);
    this.defaultReturnValue = false;
  }

  // The one rebuild of the derived state after construction: install a catalog - the current one unless a setter hands in a new one - rebuild the config index over
  // it and the current configured options, and re-arm every line logFeature has written, since a changed catalog or configuration can move what each level earns.
  // Every setter and every mutator that changes the configuration rebuilds through here, so no rebuild can leave a line suppressed against state that is gone.
  #reset(catalog: CatalogIndex = this.#catalog): void {

    this.#catalog = catalog;
    this.#configIndex = buildConfigIndex(this.#catalog, this.#configuredOptions);
    this.#loggedFeatures.clear();
  }

  /**
   * Return the default value for an option.
   *
   * @param option        - Feature option to check.
   *
   * @returns Returns true or false, depending on the option default.
   */
  public defaultValue(option: string): boolean {

    return getDefaultValue({ catalog: this.#catalog, defaultReturnValue: this.defaultReturnValue, option });
  }

  /**
   * Return the value-centric default an option's catalog declaration registers, rendered as a string.
   *
   * The value-axis companion to {@link FeatureOptions.defaultValue | defaultValue}, which answers the boolean axis. This reports the declaration alone - no scope
   * resolution, no expansion, and no followed default, which {@link resolveValueDefault} answers - so an {@link ALL_CHOICES} default comes back as the wildcard
   * itself and reading it against a domain stays {@link FeatureOptions.valueList | valueList}'s job. A declared-empty default answers the empty string, which is
   * the declaration as written and a different answer from the `undefined` that says there is no value-centric default here at all.
   *
   * @param option        - Feature option to check (case-insensitive).
   *
   * @returns Returns the registered default rendered as a string, or `undefined` for an option that is not value-centric and for one the catalog does not carry.
   */
  public valueDefault(option: string): string | undefined {

    // A key in `valueOptions` exists exactly when the declaration carried a `defaultValue`, so that one lookup answers both "not value-centric" and "no such
    // option" with undefined, and a numeric declaration comes back in the string form every value-axis reader works in.
    return this.#catalog.valueOptions[option.toLowerCase()]?.toString();
  }

  /**
   * Return whether the option explicitly exists in the list of configured options.
   *
   * This reads the configured entries alone and is blind to {@link FeatureOptionEntry.scopes}: it reports what the user configured, not what takes effect. Ask
   * {@link FeatureOptions.test} when the question is whether the option applies at a given scope.
   *
   * A scoped question is arbitrated against the catalog, so an id whose composed address belongs to another option reads false - see {@link optionExists}, which
   * this delegates to.
   *
   * @param option        - Feature option to check.
   * @param id            - Optional device or controller scope identifier to check.
   *
   * @returns Returns true if the option has been explicitly configured, false otherwise.
   */
  public exists(option: string, id?: string): boolean {

    return optionExists({ catalog: this.#catalog, configIndex: this.#configIndex, id, option });
  }

  /**
   * Return whether a grouped option's parent is currently enabled at the given scope. For options that aren't grouped (no `group` property in the catalog entry),
   * always returns `true` - there is no dependency to fail. For grouped options, traverses the scope hierarchy via {@link resolveScope} to evaluate the parent's
   * effective state at the requested device + controller view.
   *
   * This is the SSOT for "is this option's row currently usable?" Every caller that wants to know whether to render a grouped option's row, count it as visible,
   * or honor its dependency-hidden state asks the model rather than reconstructing the parent path themselves. The reverse-lookup from option to parent uses the
   * pre-built {@link CatalogIndex.groupParents} index, so the predicate is O(1) regardless of option-key length.
   *
   * @param option        - Fully-qualified feature option string (e.g., `"Motion.Sensitivity"`). Case-insensitive.
   * @param device        - Optional device scope identifier, forwarded to {@link resolveScope}.
   * @param controller    - Optional controller scope identifier, forwarded to {@link resolveScope}.
   *
   * @returns `true` when the option has no dependency or its parent is currently enabled at the requested scope; `false` when the parent is currently disabled.
   */
  public isDependencyMet(option: string, device?: string, controller?: string): boolean {

    return isDependencyMet({ catalog: this.#catalog, configIndex: this.#configIndex, controller, defaultReturnValue: this.defaultReturnValue, device, option });
  }

  /**
   * Return a fully formed feature option string.
   *
   * @param category      - Feature option category entry or category name string.
   * @param option        - Feature option entry of option name string.
   *
   * @returns Returns a fully formed feature option in the form of `category.option`.
   */
  public expandOption(category: FeatureCategoryEntry | string, option: FeatureOptionEntry | string): string {

    return expandOption(category, option);
  }

  /**
   * Parse a floating point feature option value.
   *
   * @param option        - Feature option to check.
   * @param device        - Optional device scope identifier.
   * @param controller    - Optional controller scope identifier.
   *
   * @returns Returns the value of a value-centric option as a floating point number, `undefined` if it doesn't exist or couldn't be parsed, and `null` if disabled.
   */
  public getFloat(option: string, device?: string, controller?: string): Nullable<number | undefined> {

    return parseOptionNumeric(this.value(option, device, controller), Number.parseFloat);
  }

  /**
   * Parse an integer feature option value.
   *
   * @param option        - Feature option to check.
   * @param device        - Optional device scope identifier.
   * @param controller    - Optional controller scope identifier.
   *
   * @returns Returns the value of a value-centric option as an integer, `undefined` if it doesn't exist or couldn't be parsed, and `null` if disabled.
   */
  public getInteger(option: string, device?: string, controller?: string): Nullable<number | undefined> {

    return parseOptionNumeric(this.value(option, device, controller), Number.parseInt);
  }

  /**
   * Return whether an option has been set in either the device or controller scope context.
   *
   * @param option        - Feature option to check.
   *
   * @returns Returns true if the option is set at the device or controller level and false otherwise.
   */
  public isScopeDevice(option: string, device: string): boolean {

    return this.exists(option, device);
  }

  /**
   * Return whether an option has been set in the global scope context.
   *
   * @param option        - Feature option to check.
   *
   * @returns Returns true if the option is set globally and false otherwise.
   */
  public isScopeGlobal(option: string): boolean {

    return this.exists(option);
  }

  /**
   * Return whether an option is value-centric or not.
   *
   * @param option        - Feature option entry or string to check.
   *
   * @returns Returns true if it is a value-centric option and false otherwise.
   */
  public isValue(option: string): boolean {

    return isValueOption(this.#catalog, option);
  }

  // One level's state of an option, read through `test` and `value` so each level resolves exactly what they answer from that vantage. An enabled value-centric
  // option with nothing stored resolves its default at that level's identity - the one `value` answers for an option nobody configured - in string form, so the
  // stringified user input the registry stores and a catalog default typed as `number | string` always compare as strings. `value` answers null for an option
  // that is not value-centric and its default is undefined, so such an option carries no value, exactly as a disabled one does.
  #featureState(option: string, device?: string, controller?: string): FeatureLogState {

    const enabled = this.test(option, device, controller);

    return { enabled, value: enabled ? (this.value(option, device, controller) ?? this.#defaultText(option, device, controller)) : undefined };
  }

  // The line one level's state earns against the state it inherits, as the arguments a logger takes, or undefined where the level earns none. This one statement of
  // the deviation test serves the walk and the message alike, so logFeature can never name a level whose line would come out silent.
  #deviationLine({ inherited, label, option, state }: {

    inherited: FeatureLogState;
    label: string;
    option: string;
    state: FeatureLogState;
  }): readonly [message: string, label: string, value?: string] | undefined {

    const booleanDeviates = state.enabled !== inherited.enabled;

    // Disabled: a line only when the level turned off something it inherits on. Value-centric options collapse to the same shape here - the value is irrelevant
    // when the option is off, and the operator only needs to know it was disabled.
    if(!state.enabled) {

      return booleanDeviates ? [ "%s disabled.", label ] : undefined;
    }

    // Enabled. For plain boolean options that is the whole story.
    if(!this.isValue(option)) {

      return booleanDeviates ? [ "%s enabled.", label ] : undefined;
    }

    // Enabled, value-centric option. The value axis deviates when the level resolves a value and it differs from the one it inherits. A level that resolves no
    // value says nothing about the value axis, so it deviates only where its enabled state does - a device enabled through the trailing dot, on an option with no
    // registered default, beneath a global value restates the global setting rather than making one.
    const valueDeviates = (state.value !== undefined) && (state.value !== inherited.value);

    if(!booleanDeviates && !valueDeviates) {

      return undefined;
    }

    // Defensive fallback for the degenerate case of a value-centric catalog entry with no concrete value at this level - no registered default and no explicit value
    // where the level resolves. The option is enabled per the user's choice but there is nothing meaningful to render after "at" or "for"; emitting
    // "<label> enabled at ." or "<label> enabled for ." would mislead a reader, so we collapse to the boolean-axis message shape and let the catalog declaration's
    // malformed-ness surface elsewhere.
    if(state.value === undefined) {

      return [ "%s enabled.", label ];
    }

    // Whether the option stores a list decides how an empty selection reads and which word an enabled line puts before its value.
    const isList = isMultipleOption(this.#catalog.optionsByName[option.toLowerCase()]);

    // A list resolving to the empty selection is stated in words rather than rendered, because there is nothing to put after "for" or "to" and a catalog-declared
    // renderer is written for the values the option offers, not for their absence. This resolves ahead of the renderer so no plugin's formatter is handed the
    // empty string; every option storing a single value keeps the reading below, empty answers included.
    if(!state.value.length && isList) {

      return [ booleanDeviates ? "%s enabled with an empty selection." : "%s set to an empty selection.", label ];
    }

    const renderedValue = this.#catalog.renderers[option.toLowerCase()]?.(state.value) ?? state.value;

    // Message shape splits on which axis deviated. Where the level turned the feature on (boolean axis crossed), a single value is "enabled at" itself and a list
    // "enabled for" its entries, since "enabled at" ahead of a list reads as a place rather than a selection; where only the value moved away from the one it
    // inherits, a single value and a list alike are "set to" it. Each form carries the effective value, since for value-centric options the value is what the
    // operator most needs to see.
    if(booleanDeviates) {

      return [ isList ? "%s enabled for %s." : "%s enabled at %s.", label, renderedValue ];
    }

    return [ "%s set to %s.", label, renderedValue ];
  }

  /**
   * Announce a feature option's setting at INFO level, once, at the level the user made it, and only where it departs from what that level inherits.
   *
   * This is the executable form of the project-wide startup-log convention: restating a default is log noise, and deviations should be reported in both directions - a
   * default-off feature the user turned on, a default-on feature the user turned off, and a value the user customized away from the registered default. Callers pass
   * the option key, its labels, and the loggers; this method handles the level, the direction detection, the message synthesis, and the repeat suppression so every
   * plugin emits the same shape from one place. If the convention ever evolves, every call site picks up the change without any source modification.
   *
   * The caller names the owners it is configuring - a device, a controller, a device beneath its controller, or no owner at all - and the call reads the option at
   * each level they reach through {@link FeatureOptions.test} and {@link FeatureOptions.value}: the device as it resolves beneath its controller, the controller on
   * its own, the global level, and the option's default above them all. The walk runs lowest first, comparing each level with the one above it, and the first
   * level that differs from what it inherits is where the setting was made, so that level names the line. A device line writes through the device's logger under
   * `label`; a controller line writes through the controller's logger and a global line through the plugin's, each under `kindLabel` when the caller supplies one.
   * A level that restates the one above it - a device entry equal to the global one - is not where the setting was made and names nothing, and a call where every
   * level matches the option's default is silent. A level that sets nothing resolves the default `value` answers there, so an option declaring
   * {@link FeatureOptionEntry.defaultFrom} that nobody configured follows the option it names at every level, and reads as set only where what it follows
   * differs from the level above.
   *
   * Each line is written once. A written line is remembered by its level, its owner, the option, and the label it carried, so the devices a global or controller
   * setting governs announce it once between them and a repeated call stays silent. Changing the catalog or the configured options - through any setter, or through
   * a mutator that changes the configuration - re-arms every line, since what each level earns may have moved; a mutator that changes nothing re-arms nothing.
   *
   * Polymorphic over option type, mirroring how {@link FeatureOptions.test} and {@link FeatureOptions.value} already dispatch on whether the option is value-centric.
   * The distinct emitted-line shapes, with the named level's state measured against the state it inherits:
   *
   * | Option type      | Level state vs. inherited state                         | Emitted line                       |
   * |------------------|---------------------------------------------------------|------------------------------------|
   * | Boolean          | matches                                                 | (silent)                           |
   * | Boolean          | inherited off, enabled                                  | `<label> enabled.`                 |
   * | Boolean          | inherited on, disabled                                  | `<label> disabled.`                |
   * | Value-centric    | both axes match                                         | (silent)                           |
   * | Value-centric    | inherited on, disabled                                  | `<label> disabled.`                |
   * | Value-centric    | inherited off, enabled (value matches or differs)       | `<label> enabled at <value>.`      |
   * | List-valued      | inherited off, enabled (list matches or differs)        | `<label> enabled for <list>.`      |
   * | Value-centric    | inherited on, enabled, value differs                    | `<label> set to <value>.`          |
   *
   * A list-valued option, one declaring {@link FeatureOptionEntry.multiple}, takes the value-centric rows except where its level turned it on: there its entries
   * follow "for" rather than "at", since "enabled at" ahead of a list reads as a place rather than a selection.
   *
   * A value-centric option enabled with no resolvable value at its level - no catalog-declared default and no explicit value where the level resolves - collapses
   * to the plain `<label> enabled.` line above rather than the `enabled at <value>` or `enabled for <list>` form, since there is nothing meaningful to render after
   * "at" or "for". A level resolving no value says nothing about the value axis, so it differs from the level above only where its enabled state does.
   *
   * An option declaring {@link FeatureOptionEntry.multiple} that resolves to the empty selection keeps the same axis split and states the emptiness in words:
   * `<label> enabled with an empty selection.` where the boolean axis deviated, `<label> set to an empty selection.` where only the value axis did. Saying it
   * outright is what keeps the line a sentence, since interpolating the empty string into the shapes above would emit "enabled for ." instead.
   *
   * Value rendering consults the catalog-declared {@link FeatureOptionEntry.render} when present; otherwise the raw string returned by {@link FeatureOptions.value}
   * is used. The renderer may be either a {@link FeatureOptionFormatter} string naming a built-in formatter from the shared registry (preferred when the format exists
   * there, since this keeps the catalog JSON-serializable and lets every plugin share one implementation) or an inline function for bespoke cases. Declaring the
   * renderer at the option's catalog entry keeps display formatting a single source of truth that every surface displaying the value shares.
   *
   * @param args
   * @param args.controller - Optional. The controller being configured, or the one above the device being configured, beside its logger. See {@link LogFeatureOwner}.
   * @param args.device     - Optional. The device being configured, beside its logger. See {@link LogFeatureOwner}.
   * @param args.kindLabel  - Optional. The label a controller or global line carries. Defaults to `label`.
   * @param args.label      - Human-readable label that prefixes the emitted message, and the one a device line always carries. See {@link LogFeatureArgs}.
   * @param args.log        - The plugin's logger, which a global line writes through.
   * @param args.option     - Feature option to announce (case-insensitive).
   *
   * @example
   *
   * ```ts
   * // A camera beneath its controller. A per-camera setting announces on the camera's logger, a controller-wide one on the controller's, and a global one on the
   * // plugin's, each once however many cameras it governs.
   * featureOptions.logFeature({ controller: { id: nvr.mac, log: nvr.log }, device: { id: camera.mac, log: camera.log }, kindLabel: "Motion sensors",
   *   label: "Motion sensor", log, option: "Motion" });
   *
   * // A device with no controller above it, announcing a setting made at the device or globally.
   * featureOptions.logFeature({ device: { id: opener.mac, log: opener.log }, label: "Read-only mode", log, option: "Device.ReadOnly" });
   *
   * // A controller with no device in hand. The message shape adapts to which axis, boolean or value, deviated.
   * featureOptions.logFeature({ controller: { id: controller.serial, log: controller.log }, label: "Polling interval", log, option: "Controller.Polling" });
   *
   * // No owner at all: the global setting against the catalog default.
   * featureOptions.logFeature({ label: "Price alerts", log, option: "Alerts.Price" });
   * ```
   */
  public logFeature({ controller, device, kindLabel, label, log, option }: LogFeatureArgs): void {

    const levels: FeatureLogLevel[] = [];

    // The levels the call reaches, lowest first: the device as it resolves beneath its controller, the controller on its own, and the global level above them. A
    // level the caller names no owner for takes no part in the walk.
    if(device) {

      levels.push({ id: device.id, label, log: device.log, scope: "device", state: this.#featureState(option, device.id, controller?.id) });
    }

    if(controller) {

      levels.push({ id: controller.id, label: kindLabel ?? label, log: controller.log, scope: "controller",
        state: this.#featureState(option, undefined, controller.id) });
    }

    levels.push({ label: kindLabel ?? label, log, scope: "global", state: this.#featureState(option) });

    // The option's default is the state the global level inherits, its value the one an unconfigured global read answers. It closes the walk without ever naming a
    // line of its own.
    const defaultEnabled = this.defaultValue(option);
    const defaultState: FeatureLogState = { enabled: defaultEnabled, value: defaultEnabled ? this.#defaultText(option) : undefined };

    // The first level, lowest first, that differs from the level above it is where the setting was made, so it names the line and the walk ends there whether or not
    // the line is written. A level that restates what it inherits made no setting, and a call where no level differs is silent.
    for(const [ index, level ] of levels.entries()) {

      const line = this.#deviationLine({ inherited: levels[index + 1]?.state ?? defaultState, label: level.label, option, state: level.state });

      if(!line) {

        continue;
      }

      // The key folds case the way the readers do, so a repeat spelled differently is still a repeat, and it encodes its parts as a JSON array so no option and
      // label can run together into another pair's key.
      const key = JSON.stringify([ level.scope, level.id?.toLowerCase() ?? null, option.toLowerCase(), level.label ]);

      if(!this.#loggedFeatures.has(key)) {

        level.log.info(...line);
        this.#loggedFeatures.add(key);
      }

      return;
    }
  }

  /**
   * Remove every configured-options entry addressing the given option at the given scope.
   *
   * Callers express intent ("forget any configuration for option X at scope Y") and the model owns the entry-format end-to-end. The match is value-aware: for
   * value-centric options it covers the bare scoped entry and any entry carrying a value, in either the canonical or the legacy form, so a subsequent
   * {@link setOption} cleanly replaces whatever was there. No-op when no entry addresses the target scope, so callers can treat this as a repeatable reset.
   *
   * A scoped clear whose id cannot address the option is refused rather than performed: an id carrying a period or an equals sign has no spelling in the address
   * grammar, and an id whose composed address is itself a catalog option would delete that option's own entry in the name of clearing a scope of a shorter one. A
   * global clear has no id to check, and a legal scoped clear is unaffected.
   *
   * @param args - The addressing intent: option key and optional scope id. See {@link ClearOptionArgs}.
   *
   * @throws `Error` naming the id and the option when a present id cannot address a scope of that option.
   *
   * @example
   *
   * ```ts
   * // Remove any configured value for "Audio.Volume" on device ABC123, in any spelling (`Enable.Audio.Volume.ABC123=50` or `Enable.Audio.Volume.ABC123.50`).
   * featureOpts.clearOption({ option: "Audio.Volume", id: "ABC123" });
   * ```
   */
  public clearOption(args: ClearOptionArgs): void {

    const next = applyClearOption({ args, catalog: this.#catalog, configuredOptions: this.#configuredOptions });

    // Reference-stable no-op: nothing matched, so the array, the index, and the lines logFeature has written are already coherent. Skip the reset and preserve
    // the array reference so callers holding a snapshot see a stable identity for unchanged state.
    if(next === this.#configuredOptions) {

      return;
    }

    // Same readonly-to-mutable cast rationale as the categories getter below: the pure functional core returns a readonly array for purity, while this private
    // field keeps the historically mutable type its consumers depend on. See setOption below for the same cast at the other mutation site.
    this.#configuredOptions = next as string[];

    // The catalog is unchanged across config mutations, so the reset keeps it, rebuilding the index and re-arming logFeature for the new configuration.
    this.#reset();
  }

  /**
   * Remove every configured-options entry that reads at the given scope, whichever option it addresses.
   *
   * This is the scope-level companion to {@link clearOption}: a plugin sweeping an identity it no longer manages - a controller the user removed, a device that
   * left - forgets that identity's whole configuration in one call rather than walking the catalog option by option. What counts as "at the scope" is
   * {@link enumerateScopeEntries}' reading, so a plugin that enumerated first to show the user what would go removes exactly what it showed.
   *
   * An empty identifier addresses nothing and the call is a no-op, because the global level is addressed one option at a time through {@link clearOption} rather
   * than as a scope. Nothing here throws and a repeated call changes nothing, so callers can treat this as a reset.
   *
   * @param args - The addressing intent: the scope identifier to forget. See {@link ClearScopeArgs}.
   *
   * @example
   *
   * ```ts
   * // Forget everything the user configured for a controller that is no longer managed.
   * featureOpts.clearScope({ id: controller.mac });
   * ```
   */
  public clearScope(args: ClearScopeArgs): void {

    const next = applyClearScope({ args, catalog: this.#catalog, configuredOptions: this.#configuredOptions });

    // Reference-stable no-op: nothing was at the scope, so the array, the index, and the lines logFeature has written are already coherent. Skip the reset and
    // preserve the array reference so callers holding a snapshot see a stable identity for unchanged state.
    if(next === this.#configuredOptions) {

      return;
    }

    // Same readonly-to-mutable cast rationale as clearOption above.
    this.#configuredOptions = next as string[];

    // The catalog is unchanged across config mutations, so the reset keeps it, rebuilding the index and re-arming logFeature for the new configuration.
    this.#reset();
  }

  /**
   * Set the enabled state (and optionally the value) for an option at a given scope, replacing any prior entry for the same option-at-scope.
   *
   * This is the single mutation primitive for individual feature options. Callers express intent ("enable option X at scope Y, with value Z") and the model owns
   * both the encoding and the prior-entry replacement - the configured-options array is canonical, the lookup index is rebuilt automatically, and the entry-string
   * format never leaks past this method. Values are emitted only when `enabled` is true and the option is value-centric; passing `value` for a non-value or
   * disabled option is silently dropped because the resulting entry would be meaningless under the resolution rules. A value is free-form at either scope - it is
   * written behind a payload delimiter and trimmed of surrounding whitespace - and persists only when content survives the trim (see {@link hasValueContent}).
   * At the global scope an enable without content composes the bare entry; at a device or controller scope it reduces to clearing the scope, because a scoped
   * entry this composes for a single value always carries one. An option declaring {@link FeatureOptionEntry.multiple} persists a SUPPLIED empty value at any scope
   * instead, as the explicit empty selection; omitting the value keeps the behavior every other option gets.
   *
   * Saving also modernizes: any surviving entry still in the legacy dot form is rewritten into the canonical form as part of the same mutation. See
   * {@link normalizeConfiguredOptions} for what that does and does not touch.
   *
   * A scoped write whose id cannot address the option is refused rather than composed: an id carrying a period or an equals sign has no spelling in the address
   * grammar, and an id whose composed address is itself a catalog option would write that option's own entry under another option's name. A global write has no id
   * to check, and a legal scoped write is unaffected.
   *
   * @param args - The mutation intent: option key, optional scope id, enabled state, and optional value. See {@link SetOptionArgs}.
   *
   * @throws `Error` naming the id and the option when a present id cannot address a scope of that option.
   *
   * @example
   *
   * ```ts
   * // Disable "Motion.Detect" globally.
   * featureOpts.setOption({ enabled: false, option: "Motion.Detect" });
   *
   * // Enable "Audio.Volume" on device ABC123 with value 50, replacing any prior device-scoped entry for the same option.
   * featureOpts.setOption({ enabled: true, id: "ABC123", option: "Audio.Volume", value: 50 });
   * ```
   */
  public setOption(args: SetOptionArgs): void {

    const next = applySetOption({ args, catalog: this.#catalog, configuredOptions: this.#configuredOptions });

    // Reference-stable no-op: a scoped enable that reduced to a clear and found nothing to drop leaves the array, the index, and the lines logFeature has written
    // already coherent. Skip the reset and preserve the array reference so callers holding a snapshot see a stable identity for unchanged state.
    if(next === this.#configuredOptions) {

      return;
    }

    // Same readonly-to-mutable cast rationale as clearOption above.
    this.#configuredOptions = next as string[];

    // The catalog is unchanged across config mutations, so the reset keeps it, rebuilding the index and re-arming logFeature for the new configuration.
    this.#reset();
  }

  /**
   * Move every configured-options entry at one scope onto another, and report whether the configuration changed.
   *
   * This is the mutation a plugin runs when an identity it addresses feature options by changes - an address the settings were keyed to until credentials named
   * a serial, or an address the user edited - so the configuration built for that thing follows it rather than being stranded under a name nothing resolves any
   * more. Every form moves in the destination's canonical spelling: a disable as a disable, a value with its value, a list's empty selection as the empty
   * selection.
   *
   * The destination outranks the source: an option the destination already carries an entry for keeps the entry it has, and the source's entry for that option is
   * forgotten rather than moved. A move onto the same scope, in any casing, changes nothing, which is the case a save whose identity did not change hits every
   * time.
   *
   * @param args - The two identities the move runs between. See {@link MoveScopeArgs}.
   *
   * @returns Whether the configuration changed, which is what a caller persists on. A source entry the destination outranked is forgotten rather than moved, and
   *          that is a change the caller has to write out, so this answers true whenever the source carried anything at all.
   *
   * @throws `Error` naming the destination when it cannot address a scope, and the refusal a write raises when the destination composed with a moved option is
   *         itself a catalog option.
   *
   * @example
   *
   * ```ts
   * // The controller identifies itself by serial once credentials arrive, so the settings keyed to its address follow it.
   * if(featureOpts.moveScope({ from: controller.address, to: controller.serial })) {
   *
   *   await this.saveFeatureOptions(featureOpts.configuredOptions);
   * }
   * ```
   */
  public moveScope(args: MoveScopeArgs): boolean {

    const next = applyMoveScope({ args, catalog: this.#catalog, configuredOptions: this.#configuredOptions });

    // Reference-stable no-op: a same-scope move or a source carrying nothing leaves the array, the index, and the lines logFeature has written already coherent,
    // and it is the answer a caller reads as "nothing to write out".
    if(next === this.#configuredOptions) {

      return false;
    }

    // Same readonly-to-mutable cast rationale as clearOption above.
    this.#configuredOptions = next as string[];

    // The catalog is unchanged across config mutations, so the reset keeps it, rebuilding the index and re-arming logFeature for the new configuration.
    this.#reset();

    return true;
  }

  // The arguments every read of an option at an identity takes, stated once rather than at each reader. The reads that answer what an option resolves to walk the
  // hierarchy with them, and `value` and `consolidatedValue` render their walk's result with the same object, which is what keeps `scope`, `test`, `value`, and
  // `consolidatedValue` from coming to disagree about what an option resolves to for a given identity. `isDependencyMet` is the exception by design: it delegates
  // whole to its pure function, which resolves the parent option through the same core.
  #reading(option: string, device?: string, controller?: string): ValueReading {

    return { catalog: this.#catalog, configIndex: this.#configIndex, controller, defaultReturnValue: this.defaultReturnValue, device, option };
  }

  #resolve(option: string, device?: string, controller?: string): ResolvedOptionEntry {

    return resolveScope(this.#reading(option, device, controller));
  }

  /**
   * Return the scope hierarchy location of an option.
   *
   * @param option        - Feature option to check.
   * @param device        - Optional device scope identifier.
   * @param controller    - Optional controller scope identifier.
   *
   * @returns Returns the location in the scope hierarchy of `option`.
   */
  public scope(option: string, device?: string, controller?: string): OptionScope {

    return this.#resolve(option, device, controller).scope;
  }

  /**
   * Return the current state of a feature option, traversing the scope hierarchy.
   *
   * @param option        - Feature option to check.
   * @param device        - Optional device scope identifier.
   * @param controller    - Optional controller scope identifier.
   *
   * @returns Returns true if the option is enabled, and false otherwise.
   */
  public test(option: string, device?: string, controller?: string): boolean {

    return this.#resolve(option, device, controller).enabled;
  }

  // An option's default at an identity, as resolveValueDefault answers it with no domain - the reading `value` gives an option nobody configured. logFeature
  // reads a level's default through here, so the state it compares a level against is the one the reads answer.
  #defaultText(option: string, device?: string, controller?: string): string | undefined {

    return resolveValueDefault(this.#reading(option, device, controller));
  }

  /**
   * Return the value associated with a value-centric feature option, traversing the scope hierarchy.
   *
   * An option nobody configured at any scope answers its default, as {@link resolveValueDefault} answers it with no domain: the selection of the option its
   * {@link FeatureOptionEntry.defaultFrom} names, in the spelling that option's own read gives it, and its registered default otherwise, which
   * {@link FeatureOptions.valueDefault} goes on answering whatever the option follows.
   *
   * @param option        - Feature option to check.
   * @param device        - Optional device scope identifier.
   * @param controller    - Optional controller scope identifier.
   *
   * @returns Returns the current value associated with `option` if the feature option is enabled, `null` if disabled (or not a value-centric feature option), or
   *          `undefined` if it's not specified. An option declaring {@link FeatureOptionEntry.multiple} answers the empty string where its stored selection is
   *          explicitly empty, which is a configured state rather than an unspecified one; for every option storing a single value an empty stored value reads
   *          as unspecified and resolves onward.
   */
  public value(option: string, device?: string, controller?: string): Nullable<string | undefined> {

    // If this isn't a value-centric feature option, we're done.
    if(!this.isValue(option)) {

      return null;
    }

    // One reading serves the walk and the rendering alike, so the read allocates nothing past what its walk needs. See resolvedValueText.
    const reading = this.#reading(option, device, controller);

    return resolvedValueText(reading, resolveScope(reading));
  }

  // The precedence {@link FeatureOptions.consolidatedValue} and {@link FeatureOptions.consolidatedFlag} both implement: an explicit entry at the resolved scope
  // wins outright, in every state it can be in; otherwise the caller's fallback; otherwise the value the render function itself answers at scope "none", which
  // for the boolean axis is already the catalog default (resolveScope's own "none" branch computes resolved.enabled through the identical call defaultValue()
  // makes) and for the value axis is resolvedValueText's own default-closing branch. One statement of the precedence; each public method supplies only how it
  // reads a resolved entry. The render is handed the reading the walk took, so a render that reads a default reads it at the identity the walk resolved, through
  // the one object the walk needs anyway.
  #resolveConsolidated<T>({ controller, device, fallback, option, render }: {

    controller?: string;
    device?: string;
    fallback?: T;
    option: string;
    render: (resolved: ResolvedOptionEntry, reading: ValueReading) => T;
  }): T {

    const reading = this.#reading(option, device, controller);
    const resolved = resolveScope(reading);

    return (resolved.scope !== "none") ? render(resolved, reading) : (fallback ?? render(resolved, reading));
  }

  /**
   * Return the effective state of a feature option for a plugin that still carries a configuration property as that option's transition fallback.
   *
   * The boolean-axis companion to {@link FeatureOptions.consolidatedValue | consolidatedValue}, sharing its precedence exactly: an explicit entry at the
   * resolved scope wins outright, enabled or disabled alike, because configuring an option is the user saying what they want; an option nobody has configured
   * yields to the property; the catalog's registered default closes the chain for an unconfigured option with no property beside it, answering exactly what
   * {@link FeatureOptions.test | test} answers.
   *
   * Configured-ness here is the resolution's own scope, the same rule {@link FeatureOptions.consolidatedValue | consolidatedValue} reads by. The walk honors the
   * entry's declared scopes, so an entry written where the option does not apply cannot make it configured for an identity it never reaches.
   *
   * @param args
   * @param args.controller - Optional controller scope identifier.
   * @param args.device     - Optional device scope identifier.
   * @param args.fallback   - Optional. The configuration property that answers for an option nobody has configured.
   * @param args.option     - Feature option to read (case-insensitive).
   *
   * @returns The configured entry's state, the fallback, or the registered default, in that precedence.
   *
   * @example
   *
   * ```ts
   * // A boolean setting the plugin still accepts as a configuration property while the option takes it over.
   * const verbose = featureOpts.consolidatedFlag({ fallback: config.debug, option: "Log.Verbose" });
   * ```
   *
   * @category Feature Options
   */
  public consolidatedFlag({ controller, device, fallback, option }: ConsolidatedFlagArgs): boolean {

    return this.#resolveConsolidated({ controller, device, fallback, option, render: (resolved) => resolved.enabled });
  }

  /**
   * Return the effective value of a value-centric option for a plugin that still carries a configuration property as that option's transition fallback.
   *
   * One rule decides it, and it is one rule because a setting a user can reach in two places needs a single statement of which one answers. A configured option
   * rules in every state it can be in - enabled with a value, disabled, or enabled with no value at all - because configuring an option is the user saying what
   * they want, so `fallback` never outranks an entry the user wrote. An option nobody has configured yields to the property. The option's default, as
   * {@link resolveValueDefault} answers it, closes the chain, so an unconfigured option with no property beside it answers exactly what
   * {@link FeatureOptions.value | value} answers.
   *
   * Configured-ness here is the resolution's own scope rather than {@link FeatureOptions.exists | exists}. The walk honors the entry's declared scopes, so an entry
   * written where the option does not apply cannot make it configured for an identity it never reaches; `exists` reads the configured entries alone and is blind to
   * those declarations.
   *
   * The answer vocabulary is `value`'s: `null` for a disabled option and for one that is not value-centric, `undefined` for one enabled at an explicit scope with
   * nothing stored, and the string otherwise. A caller that turns its feature off on `null` or `undefined` therefore needs no second read to tell those states
   * apart. `fallback` is read exactly as it is supplied, an empty string included, because what counts as an empty property is the caller's rule rather than the
   * engine's.
   *
   * @param args
   * @param args.controller - Optional controller scope identifier.
   * @param args.device     - Optional device scope identifier.
   * @param args.fallback   - Optional. The configuration property that answers for an option nobody has configured. See {@link ConsolidatedValueArgs}.
   * @param args.option     - Feature option to read (case-insensitive).
   *
   * @returns The configured entry's value, the fallback, or the option's default, in the vocabulary described above.
   *
   * @example
   *
   * ```ts
   * // An API key the plugin still accepts as a configuration property while the option takes the setting over.
   * const apiKey = featureOpts.consolidatedValue({ fallback: config.apiKey, option: "Api.Key" });
   *
   * // The same read for a catalog declaring the option at controller scope, resolved at one controller's identity.
   * const brokerUrl = featureOpts.consolidatedValue({ controller: mac, fallback: config.mqttUrl, option: "Mqtt.Url" });
   * ```
   */
  public consolidatedValue({ controller, device, fallback, option }: ConsolidatedValueArgs): Nullable<string | undefined> {

    // An option that is not value-centric has no value for a property to stand in for, so the fallback has nothing to answer and `value`'s own null answers here.
    if(!this.isValue(option)) {

      return null;
    }

    // The precedence itself is the shared step's, so the only thing left here is how a resolved entry reads on the value axis: what the user wrote decides at
    // any scope that answers for this identity, and at no scope the property answers first with the option's default behind it.
    return this.#resolveConsolidated({ controller, device, fallback, option, render: (resolved, reading) => resolvedValueText(reading, resolved) });
  }

  /**
   * Return what a picker option's stored value selects, resolved through the scope hierarchy. The list read that pairs with {@link FeatureOptions.value | value}:
   * it delegates to {@link resolveValueList}, which renders the resolution through the same reading `value` does and then reads that text against a domain, so
   * the two can never disagree about what an option resolves to.
   *
   * The domain decides how much reading happens. Supply one - the values the device actually reports - and the result is the members of that domain the stored
   * value selects, in domain order, with an {@link ALL_CHOICES} default expanded and any value the device no longer offers dropped. Supply none and an option
   * whose catalog entry declares its choices inline reads against those, since the catalog already holds them. Supply none for a source-backed option and the
   * stored text answers for itself: a `multiple` option's entries as the user's order named them, a single-valued option's value as the one member.
   *
   * An option that resolves to nothing reads as the empty list - disabled at some scope, enabled with no value, emptied on purpose, unknown to the catalog, or
   * not value-centric at all. There is no separate "nothing here" answer to check for, so a caller iterates the result and is done.
   *
   * An option nobody configured reads its default, and asking for `defaultWhenUnset` extends that to exactly one more of the readings above: an option enabled at
   * an explicit scope with nothing stored answers its default too. In each case the default is {@link resolveValueDefault}'s - the followed option's selection for
   * an option declaring {@link FeatureOptionEntry.defaultFrom}, its registered default otherwise - read against the same domain and expanded the same way a stored
   * value would be. The others hold - an emptied selection is a choice the user made and stays empty, and a disabled option has no value to substitute for.
   *
   * @param args
   * @param args.controller       - Optional controller scope identifier.
   * @param args.defaultWhenUnset - Optional. Read an option enabled with nothing stored as its default. See {@link ValueListArgs}.
   * @param args.device           - Optional device scope identifier.
   * @param args.domain           - Optional values available in this context.
   * @param args.option           - Feature option to read.
   *
   * @returns The selected values, or an empty list when the option resolves to none.
   *
   * @example
   *
   * ```ts
   * // A domain the device reported: unknown members drop and an all-choices default expands to everything the camera offers.
   * const types = featureOpts.valueList({ device: camera.mac, domain: camera.featureFlags.smartDetectTypes, option: "Motion.SmartDetect" });
   *
   * // No domain: an inline catalog list answers for itself, and a free-form list reads back exactly as the user entered it.
   * const plates = featureOpts.valueList({ device: camera.mac, option: "Motion.Plates" });
   * ```
   */
  public valueList({ controller, defaultWhenUnset, device, domain, option }: ValueListArgs): readonly string[] {

    return resolveValueList({ catalog: this.#catalog, configIndex: this.#configIndex, controller, defaultWhenUnset, device, domain, option });
  }

  /**
   * Return the list of available feature option categories.
   *
   * @returns Returns the current list of available feature option categories.
   */
  public get categories(): FeatureCategoryEntry[] {

    // The catalog stores the categories as readonly to encode the immutability guarantee the pure functional core relies on. The public getter returns the
    // historical mutable type for backward compatibility - the array is the same identity the caller passed at construction (or via the setter), so consumers
    // mutating it would be mutating the catalog regardless of the return type. The readonly annotation is the discipline, not a runtime enforcement.
    return this.#catalog.categories as FeatureCategoryEntry[];
  }

  /**
   * Set the list of available feature option categories.
   *
   * @param category      - Array of available categories.
   */
  public set categories(category: FeatureCategoryEntry[]) {

    // The catalog derivation depends on categories, and the value-options registry (rebuilt by the catalog pass) feeds the index parser, so both stages must run
    // in order. The class assembles a new catalog from the new categories + current options, and the reset installs it, builds a new config index from it + current
    // configured options, and re-arms logFeature.
    this.#reset(buildCatalogIndex(category, this.#catalog.options));
  }

  /**
   * Return the list of currently configured feature options.
   *
   * @returns Returns the currently configured list of feature options.
   */
  public get configuredOptions(): string[] {

    return this.#configuredOptions;
  }

  /**
   * Set the list of currently configured feature options.
   *
   * @param options       - Array of configured feature options. A nullish value holds no entries, and any other value that is not a list of strings is read as the
   *                        constructor reads it.
   */
  public set configuredOptions(options: string[] | null | undefined) {

    this.#configuredOptions = readOptionsSetting(options);

    // The catalog-derived state is unchanged across config mutations, so the reset keeps the catalog, rebuilding only the lookup index and re-arming logFeature.
    this.#reset();
  }

  /**
   * Return a reverse index mapping each child option to its parent group. This provides O(1) child-to-parent lookups, complementing the forward `groups` map that maps
   * parents to their children. It is keyed on the lowercased canonical option name, as every registry the catalog index carries is, so a lookup answers for
   * whatever spelling the caller holds.
   *
   * @returns Returns a record keyed by each child option's lowercased canonical name, whose values are the parent group names in the catalog's own casing.
   */
  public get groupParents(): Record<string, string> {

    return this.#catalog.groupParents;
  }

  /**
   * Return the list of available feature option groups.
   *
   * @returns Returns the current list of available feature option groups.
   */
  public get groups(): Record<string, string[]> {

    // Same readonly-to-mutable cast rationale as the categories getter above: this is the same object identity held internally, so a caller mutating it would be
    // mutating the catalog regardless of the return type. The readonly annotation is the discipline, not a runtime enforcement.
    return this.#catalog.groups as Record<string, string[]>;
  }

  /**
   * Return the list of available feature options.
   *
   * @returns Returns the current list of available feature options.
   */
  public get options(): Record<string, FeatureOptionEntry[]> {

    // Same readonly-to-mutable cast rationale as the categories getter above: this is the same object identity held internally, so a caller mutating it would be
    // mutating the catalog regardless of the return type. The readonly annotation is the discipline, not a runtime enforcement.
    return this.#catalog.options as Record<string, FeatureOptionEntry[]>;
  }

  /**
   * Set the list of available feature options.
   *
   * @param options       - Array of available feature options.
   */
  public set options(options: Record<string, FeatureOptionEntry[]> | null | undefined) {

    // The catalog derivation depends on the option definitions, and the index parser consults the resulting value-options registry, so both stages must run in
    // order. The class assembles a new catalog from the current categories + new options, and the reset installs it, builds a new config index from it + current
    // configured options, and re-arms logFeature.
    this.#reset(buildCatalogIndex(this.#catalog.categories, options ?? {}));
  }
}
