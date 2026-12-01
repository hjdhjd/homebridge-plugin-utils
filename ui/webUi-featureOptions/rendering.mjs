/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * webUi-featureOptions/rendering.mjs: Pure DOM construction for the feature options webUI.
 */
"use strict";

import { applySecretMasking, createSecretToggle } from "../webUi-secret.mjs";
import { formatValueList, hasValueContent, isValueOption, optionExists, parseValueList, selectValues } from "../featureOptions.js";
import { createElement } from "./utils.mjs";
import { createSvgElement } from "../webUi-svg.mjs";

/**
 * Pure DOM construction for the feature options webUI.
 *
 * Every export here is a pure function from data to DOM:
 *
 *   - {@link categoryShell} - builds the `<details>` shell for one category (header + empty rows container). Lazy materialization: the rows container is intentionally
 *     empty; the view fills it the first time that category needs its rows - the user's own disclosure toggle, or the first projection pass that finds the category
 *     open - to keep initial render bounded by category count, not option count.
 *   - {@link optionRow} - builds one option row's bare structure (checkbox, label, optional value-input) and applies its initial state via {@link applyRowState}.
 *   - {@link applyRowState} - the single writer for every state-dependent attribute of a row (tri-state, value-input state, label color, visibility, dependency
 *     badge), derived from the projection entry. The construction path and the per-mutation update walk both call it, so a freshly-built row and a re-derived row run
 *     identical code - no derived attribute can be set on one path and forgotten on the other. This is what makes the row DOM a pure function of the projection.
 *   - {@link optionTable} - builds the block a category's table declaration lays its options out in, each column the option's own row element, and applies its
 *     initial layout via {@link applyTableState}.
 *   - {@link applyTableState} - the writer for what a table adds to its rows: which row each member sits on, the leading row labels, the row count, the
 *     description lines and the block's own visibility and dress. It runs after the row writer, which owns every column's state as it owns any row's.
 *   - {@link controlValueText} - reads what a row's value control currently holds, in the form storing it would take, a forced member as its own selection
 *     rather than its tick. The single answer to that question, shared by the transitions below and by the view's abandonment check, so no caller has to know
 *     which controls answer to `.value` and which compose theirs from parts.
 *   - {@link focusControl} - hands focus to the part of a control a user would act in, which an arming gesture owes them.
 *   - {@link triStateTransition} - the click-time state machine. Given the current DOM state of a checkbox plus the projection entry and configuration, computes only
 *     the action to dispatch. The resulting DOM state is not returned: the dispatch updates the store, and the view re-derives the row through {@link applyRowState}
 *     against the post-dispatch projection. Pure - takes data, returns data.
 *   - {@link valueCommitTransition} - the input-side counterpart for value-centric rows. Given the committed text plus the projection entry and configuration,
 *     computes the action to dispatch, or none when the commit has nothing to say. Same discipline: pure, no DOM writes, the view dispatches and re-derives.
 *
 * The functions take projection entries (the view-relative records built by {@link projection}), the current view's scope kind, and any view-context identifiers
 * they need (controllerId, deviceId). They do not read from a store, do not subscribe to events, do not call selectors. The view layer assembles the inputs and
 * applies the outputs.
 *
 * A secret option's reveal is the page's own secret primitive, `webUi-secret.mjs`, which a plugin's own fields share: the row builder takes its toggle from there
 * and the row writer locks it through the same masking writer, while the flip a click asks for answers to a gesture rather than to the projection and lives there
 * with the rest of it.
 *
 * Splitting the tri-state click logic out as a pure function ({@link triStateTransition}) means the inheritance state machine's action selection can be tested in
 * isolation with plain DOM stubs - no store, no view layer, no event scaffolding. The view layer calls it on the change event, dispatches the returned action, and
 * lets the reactive re-projection drive the DOM through {@link applyRowState}.
 *
 * @module
 */

/**
 * Build the `<details>` shell for a category. Returns the disclosure element with its header (`<summary>`) and an empty `<div class="fo-category-rows">` rows
 * container. The rows container is intentionally empty; the view materializes its option rows lazily via {@link optionRow}, the first time the category needs them -
 * which is either the user's own disclosure toggle or the first projection pass that finds the category open.
 *
 * The category header carries a scope-suffix label - `(Global)` / `(Controller-specific)` / `(Device-specific)` - so the user always knows which scope they are
 * editing at. Each variant maps directly from the view's PRESENTED scope, which {@link projection} derives: the scope tag's own kind for an ordinary view, folded
 * to "controller" for a page whose selected device is the in-scope controller, where every edit is stored at the controller's serial. Taking the presented scope
 * rather than the raw tag is what makes the suffix name the scope an edit actually lands at, and it is a question the scope DU cannot answer on its own - the tag
 * says a device is selected without saying which device that is.
 *
 * @param {Object} args
 * @param {import("../featureOptions.js").FeatureCategoryEntry} args.category - The catalog entry for the category.
 * @param {"controller" | "device" | "global"} args.scopeKind - The view's presented scope, from the projection's `viewScope`.
 * @returns {HTMLDetailsElement} The category shell, ready for insertion into the config table.
 */
export const categoryShell = ({ category, scopeKind }) => {

  const arrow = createElement("span", { "aria-hidden": "true", classList: ["fo-category-arrow"] }, ["▶"]);
  const title = createElement("span", { classList: ["fo-category-title"] }, [category.description + scopeLabel(scopeKind)]);
  const summary = createElement("summary", { classList: ["fo-category-header"], title: "Expand or collapse this category." }, [ arrow, title ]);
  const rows = createElement("div", { classList: ["fo-category-rows"] });
  const details = createElement("details", { classList: ["fo-category"], "data-category": category.name });

  details.appendChild(summary);
  details.appendChild(rows);

  return details;
};

/**
 * Build one option row: its bare structure plus the initial state applied through {@link applyRowState}.
 *
 * Every row has one uniform shape - a checkbox followed by a `<div class="fo-option-content">` cell - regardless of option kind:
 *
 *   - **Boolean options**: the content cell holds only the `<label>`.
 *   - **Value-centric options**: the content cell stacks the `<label>` and an `<input type="text">` directly beneath it. The label always reads at full width and the
 *     field sits below at the width declared by the option's `inputSize` (5 ch when unspecified). The field never occupies a shared grid column, so its width cannot
 *     crush its own label or widen sibling rows. `inputSize` controls only the field's declared width.
 *   - **Secret value options**: the same stack, with the masked field and its reveal toggle sharing a horizontal wrapper so the control sits beside the field rather
 *     than beneath it. An option that declares no secret gets neither the wrapper nor the toggle, so the unflagged row's shape is exactly the one described above.
 *   - **Choice options**: the same stack with a picker in place of the field - either a `<select>` that takes its width from its own widest member, or a
 *     group of radio buttons, whichever the option's declaration settles on. Its members come from the projection, which resolves whatever the catalog
 *     declared - an inline list, or a list a plugin's source derives from the device in view.
 *   - **Multiple-choice options**: the same stack with a group of checkboxes, one per member, laid out as a wrapping row.
 *   - **Free-form list options**: the same stack with an editor holding one removable entry per value plus the field the next one is typed into. It edits itself
 *     through its own gestures and reports the result the way a text field does, with one `change` event carrying the whole value.
 *
 * The row structure is uniform regardless of option kind: one row, one stacked content cell, so a long descriptive label and a compact value render through exactly
 * the same path and differ only in the control the value is edited through. Every value control carries the `fo-option-value` class, which is how the view finds
 * it - the delegation, the row writer, the focus hand-off, and the lock all reach a control by that class - so the row's DOM shape is one contract regardless of
 * which control fills the slot. A typed field carries `fo-field` beside it, which is how the skin finds a field to dress. The two are separate because a control
 * the view finds is not always a field: a picker group and a list editor are boxes around native inputs of their own.
 *
 * The element factories ({@link createCheckbox}, {@link createLabel}, {@link createValueInput}) build only the bare, state-independent shape. Every state-dependent
 * attribute - the checkbox tri-state, the value-input's value / disabled state, the label color, row visibility, the dependency badge - is set by {@link applyRowState}
 * once the structure exists. Sharing that single writer between construction here and the per-mutation update walk in the view is what keeps a freshly-built row and a
 * re-derived row identical.
 *
 * @param {Object} args
 * @param {boolean} [args.armed=false] - Whether this row is the store's armed value row (checked with a live input, awaiting its first value).
 * @param {string | null} args.deviceId - The currently-selected device's serial, or null for the global view.
 * @param {import("./selectors.mjs").ProjectionEntry} args.entry - The projection entry for this option.
 * @param {"controller" | "device" | "global"} args.scopeKind - The view's presented scope, from the projection's `viewScope`.
 * @returns {HTMLDivElement} The constructed row element.
 */
export const optionRow = ({ armed = false, deviceId, entry, scopeKind }) => {

  const { expandedName, option } = entry;
  const row = createElement("div", { classList: rowClasses(entry), id: "row-" + expandedName });

  // The content cell stacks the label and, for a value-centric option, its value-input directly beneath it. The label always reads at full width and the field sits
  // below at the declared inputSize width, so one layout serves both the compact and the descriptive case and no value-input ever occupies a shared right-hand column.
  // The projection carries a default text for exactly the value-centric options, so its presence is the one answer to whether the row edits a value.
  const content = [createLabel({ entry, expandedName })];

  if(entry.defaultText !== undefined) {

    content.push(createValueControl({ expandedName, option }));
  }

  row.appendChild(createCheckbox({ deviceId, expandedName, option }));
  row.appendChild(createElement("div", { classList: ["fo-option-content"] }, content));

  // The structure is in place; apply every state-dependent attribute from the projection entry. This is the same writer the view's per-mutation walk uses, so a
  // freshly-materialized row arrives correct from its first render without a separate "set the initial state here" path that could drift from the update path.
  applyRowState({ armed, entry, row, scopeKind });

  return row;
};

/**
 * Apply every state-dependent attribute of an option row from its projection entry. The single source of truth for "what does this row look like given the model" -
 * called once at construction (from {@link optionRow}) and again on every projection-affecting dispatch (from the view's update walk), so the row DOM is a pure
 * function of the projection at all times.
 *
 * What it derives:
 *
 *   - **Visibility** (`fo-hidden`) and the **dependency badge** (dimmed opacity + disabled checkbox) - a grouped option whose parent is currently disabled is shown
 *     dimmed and non-interactive when a filter or search keeps it visible; every other row carries no dim treatment.
 *   - **Checkbox tri-state** - inheriting from a higher scope reads as indeterminate + readOnly (the "borrowing from above" state the click machine cycles out of);
 *     otherwise the checkbox reflects the resolved enabled state directly.
 *   - **Label color** - the "where did this value come from / has it been modified" cue. Re-applying it here on every projection change is what makes a toggle that
 *     modifies (or reverts) an option re-color its label in place, rather than freezing the color at construction time.
 *   - **Value-control state** (value-centric options only) - the control is live exactly while the option can take a value at this scope: the row is enabled, or it
 *     is ARMED (the checkbox gesture opened the control and the first committed value is what will actually enable it - a checked-but-empty row has made no choice
 *     yet, so it persists nothing and lives only in the store's armedOption, a list included: its explicit empty selection is reached by unchecking the boxes of a
 *     row that already has an entry). Every other row locks its control, so a disabled or unset option
 *     can never take an edit, and inheriting or parent-disabled rows lock regardless. The value is re-derived from the projection through {@link writeControlValue},
 *     which is where the one exception lives: a control that can hold an UNCOMMITTED edit is left alone while it has focus, since the `change` event commits on
 *     blur or Enter and a re-derive would clobber what the user is still typing. A dropdown and a checkbox group commit the moment they are operated and so hold
 *     nothing uncommitted, which is why they are written from the projection whether they have focus or not. A secret option's reveal toggle locks and unlocks with
 *     the field it belongs to, and a row that locks returns to masked, so a row the user cannot type into is also a row they cannot read the value out of. A row
 *     that is still live keeps whatever reveal the user chose.
 *
 * @param {Object} args
 * @param {boolean} [args.armed=false] - Whether this row is the store's armed value row. An armed row renders checked with a live input while persisting nothing.
 * @param {import("./selectors.mjs").ProjectionEntry} args.entry - The projection entry for this option.
 * @param {HTMLDivElement} args.row - The option row element to update in place.
 * @param {"controller" | "device" | "global"} args.scopeKind - The view's presented scope, from the projection's `viewScope`.
 */
export const applyRowState = ({ armed = false, entry, row, scopeKind }) => {

  const inheriting = isInheritingView(scopeKind, entry.scope);

  row.classList.toggle("fo-hidden", !entry.visible);
  row.style.opacity = entry.requiresParentBadge ? "var(--fo-opacity-disabled)" : "";

  const checkbox = row.querySelector(".fo-option-checkbox");

  if(checkbox) {

    // The inherit axis (indeterminate + readOnly) and the dependency-badge axis (disabled) are independent; a row can be both inheriting and parent-disabled. An
    // armed row reads checked even though nothing is persisted yet - the checked state is the arming gesture's own affordance.
    checkbox.checked = entry.enabled || armed;
    checkbox.indeterminate = inheriting;
    checkbox.readOnly = inheriting;
    checkbox.disabled = entry.requiresParentBadge;
  }

  const label = row.querySelector(".fo-option-label");

  if(label) {

    applyLabelColor({ entry, inheriting, label });
  }

  const control = row.querySelector(".fo-option-value");

  if(control) {

    // The control is live exactly while the option can take a value at this scope: enabled, or armed and awaiting its first value. A disabled or unset row locks
    // its control - the checkbox is the affordance that arms it - and inheriting or parent-disabled rows lock regardless.
    const locked = inheriting || entry.requiresParentBadge || (!entry.enabled && !armed);

    // The value is written before the lock is applied, because a composite control's parts ARE its value: a group's boxes come from the projection, so a lock
    // applied ahead of the write would have nothing to reach on a freshly-built row and the members would arrive live inside a locked row.
    writeControlValue({ armed, control, entry });
    applyControlLock({ control, locked });

    // A secret row's reveal answers to the same lock as its field: the toggle disables, and the field returns to masked. Both halves are needed for the rule to
    // hold - a field revealed while the row was live would otherwise sit there in clear text with the only control that could re-mask it disabled. A row still
    // live keeps whatever reveal the user chose, which is why the re-mask is bound to the locked state rather than run on every derive. Only a secret option
    // carries a toggle, so a plain value row finds nothing here.
    const secretToggle = row.querySelector(".fo-secret-toggle");

    if(secretToggle) {

      secretToggle.disabled = locked;

      if(locked) {

        applySecretMasking({ input: control, revealed: false, toggle: secretToggle });
      }
    }
  }
};

/**
 * Build one option table: the block a category's table declaration lays its options out in, standing in the category's rows where the first of its options would
 * otherwise render.
 *
 * The block holds the table's caption, the grid, and one description line per column beneath it, the column's heading first. The grid's leading column carries the
 * row heading and one label per row, which is the visible text a user reads each row by and is hidden from assistive tech, since each cell carries its row's text
 * as its own name. Every further column is the option's own row element - the id, the classes and the enable checkbox an ordinary row carries, plus the column
 * class - holding a header with the checkbox and the column's heading, then the option's choice group, one member per row. A column is always a group, whatever an
 * ordinary row would offer a single choice as, because each cell is a member and a dropdown has none to place. Being the row element is what lets the row writer,
 * the change handler and the update walk serve a column through the paths they serve every row through.
 *
 * The columns are the table's options the projection carries, in the table's order, so an option the page does not offer here has no column at all. The builder ends
 * by running {@link applyTableState}, as {@link optionRow} ends by running {@link applyRowState}: a category's first expand builds its rows with no projection walk
 * after it, so a table has to arrive laid out from its first render.
 *
 * @param {Object} args
 * @param {string | null} args.armedOption - The store's armed option, so a column whose option is armed renders armed as its row would.
 * @param {import("./state.mjs").Catalog} args.catalog - The catalog index, whose table registry pairs each column with the option it lays out.
 * @param {string | null} args.deviceId - The currently-selected device's serial, or null for the global view.
 * @param {readonly import("./selectors.mjs").ProjectionEntry[]} args.entries - The category's projection entries, the entries of the table's options among them.
 * @param {"controller" | "device" | "global"} args.scopeKind - The view's presented scope, from the projection's `viewScope`.
 * @param {import("../featureOptions.js").FeatureOptionTable} args.table - The table's declaration.
 * @returns {HTMLDivElement} The table block, ready for insertion into the category's rows container.
 */
export const optionTable = ({ armedOption, catalog, deviceId, entries, scopeKind, table }) => {

  const columns = table.columns.flatMap((column) => entries.filter((entry) => catalog.tableColumns[entry.expandedName.toLowerCase()]?.column === column)
    .map((entry) => ({ column, entry })));
  const captionId = "caption-" + columns[0].entry.expandedName;
  const head = createElement("div", { classList: ["fo-table-head"] }, [table.rowLabel]);
  const rowLabels = createElement("div", { "aria-hidden": "true", classList: ["fo-table-rowlabels"] }, [head]);
  const columnElements = columns.map(({ column, entry }) => tableColumn({ armed: armedOption === entry.expandedName, column, deviceId, entry, scopeKind }));
  const grid = createElement("div", { "aria-labelledby": captionId, classList: ["fo-option-table"], role: "group" }, [ rowLabels, ...columnElements ]);
  const lines = columns.map(({ column, entry }) => createElement("p", { classList: ["fo-table-description"], id: descriptionId(entry.expandedName) }, [
    createElement("strong", {}, [column.label + ":"]), " " + entry.description ]));
  const caption = createElement("div", { classList: ["fo-table-caption"], id: captionId }, [table.description]);
  const scroll = createElement("div", { classList: ["fo-table-scroll"] }, [grid]);
  const body = createElement("div", { classList: ["fo-table-body"] }, [ caption, scroll, createElement("div", { classList: ["fo-table-descriptions"] }, lines) ]);
  const block = createElement("div", { classList: ["fo-option-table-block"] }, [body]);

  applyTableState({ block, entries: columns.map(({ entry }) => entry) });

  return block;
};

/**
 * Apply what a table adds to its columns' own state, from the projection. The row writer owns everything a column shares with a row, so this runs after it - from
 * {@link optionTable} at construction, and after the rows in the view's update walk - and places what that writer has just written.
 *
 * What it derives:
 *
 *   - **The rows** - every member of the columns the projection carries, shown or hidden, in the order the columns first offer it (one list, for columns sharing
 *     an inline declaration), then each column's unknown members in column order, a member matching a row as {@link selectValues} matches a stored value, by its
 *     case-folded value. Each member goes on its row, so a row a column does not offer leaves that column's cell empty, and a stored value only one column holds is
 *     ticked in that column alone. The leading column takes one label per row, an appended row's label wearing the unknown member's class and title, since the
 *     member's own text is hidden in its cell. The row count goes on the grid as a custom property the skin's row template reads.
 *   - **Visibility** - each description line shows exactly while its column does, a column whose option is absent from the projection hides, since it has no
 *     members to place, and the block hides when no column shows.
 *   - **The grouped dress** - the block wears it when every column the projection carries is a grouped option's, the one case in which the whole table reads as
 *     subordinate to a parent. A column wears none of a row's grouped dress itself.
 *
 * @param {Object} args
 * @param {HTMLDivElement} args.block - The table block, as {@link optionTable} built it.
 * @param {readonly import("./selectors.mjs").ProjectionEntry[]} args.entries - The projection entries to find the table's options among, a category's whole list
 *        as readily as the table's own.
 */
export const applyTableState = ({ block, entries }) => {

  const byName = new Map(entries.map((entry) => [ entry.expandedName, entry ]));
  const columns = [...block.querySelectorAll(".fo-table-column")].map((element) => ({ element, entry: byName.get(element.querySelector(".fo-option-checkbox").id) }));
  const present = columns.flatMap(({ entry }) => (entry ? [entry] : []));
  const rows = tableRows(present);

  for(const { element, entry } of columns) {

    if(!entry) {

      element.classList.add("fo-hidden");

      continue;
    }

    // The cells pair with the members positionally, which the row writer guarantees: it rebuilds a group whose members say anything other than the projection's.
    const cells = element.querySelectorAll(".fo-choice");

    for(const [ index, member ] of entry.choices.entries()) {

      cells[index].style.gridRow = String(rows.get(member.value.toLowerCase()).index + 1);
    }
  }

  // The row labels are rebuilt only when one says something other than its row, in its text or its unknown mark, compared by value as the group writers compare
  // their members. A walk that moves no row then leaves every label node in place, and with it a selection inside a label or the title a pointer rests on.
  const rowLabels = block.querySelector(".fo-table-rowlabels");
  const rendered = [...rowLabels.querySelectorAll(".fo-table-rowlabel")];
  const wanted = [...rows.values()];

  if((rendered.length !== wanted.length) || !wanted.every((row, index) => (rendered[index].textContent === row.label) &&
    (rendered[index].classList.contains("fo-choice-unknown") === row.unknown))) {

    rowLabels.replaceChildren(rowLabels.firstElementChild, ...wanted.map(createRowLabel));
  }

  block.querySelector(".fo-option-table").style.setProperty("--fo-table-rows", String(rows.size));

  // The description lines pair with the columns positionally, since the builder lays the lines out from the same list it lays the columns out from.
  for(const [ index, line ] of [...block.querySelectorAll(".fo-table-description")].entries()) {

    line.classList.toggle("fo-hidden", !columns[index].entry?.visible);
  }

  block.classList.toggle("fo-hidden", !present.some((entry) => entry.visible));
  block.classList.toggle("grouped-option", present.every((entry) => entry.isGrouped));
};

// Build one column of a table: the option's row element, carrying the row's id, its classes and the checkbox an ordinary row carries, laid out as a header above
// the option's choice group. The header is a label around the checkbox and the column's heading, so the heading toggles the option as a row's label does, and the
// heading wears the label class the row writer colors by scope. The column's description line sits beneath the grid rather than inside the column, so the group
// names that line as its description and assistive tech reads it with the column. As optionRow does, it ends by applying the row's state through the one row
// writer.
const tableColumn = ({ armed, column, deviceId, entry, scopeKind }) => {

  const { expandedName, option } = entry;
  const heading = createElement("span", { classList: ["fo-option-label"], id: labelId(expandedName) }, [column.label]);
  const head = createElement("label", { classList: ["fo-table-head"] }, [ createCheckbox({ deviceId, expandedName, option }), heading ]);
  const element = createElement("div", { classList: [ ...rowClasses(entry), "fo-table-column" ], id: "row-" + expandedName }, [ head,
    createChoiceGroup({ describedBy: descriptionId(expandedName), expandedName }) ]);

  applyRowState({ armed, entry, row: element, scopeKind });

  return element;
};

// The rows a table lays its members on, keyed by the case-folded value a member matches its row by and in the order applyTableState states: every offered member
// as the columns first offer it, then the unknown members. Each row records its place, the label it reads by, and whether it stands for an unknown member.
const tableRows = (entries) => {

  const members = entries.flatMap((entry) => entry.choices);
  const rows = new Map();

  for(const member of [ ...members.filter((candidate) => !candidate.unknown), ...members.filter((candidate) => candidate.unknown) ]) {

    const key = member.value.toLowerCase();

    if(!rows.has(key)) {

      rows.set(key, { index: rows.size, label: member.label, unknown: member.unknown });
    }
  }

  return rows;
};

// Build one label of a table's leading column. A row standing for an unknown member wears that member's class and title, which its hidden cell text cannot show.
const createRowLabel = (row) => createElement("div", {

  classList: [ "fo-table-rowlabel", ...(row.unknown ? ["fo-choice-unknown"] : []) ],
  ...(row.unknown ? { title: UNKNOWN_CHOICE_TITLE } : {})
}, [row.label]);

/**
 * The tri-state click-time state machine. Given the current DOM state of a clicked checkbox (post-browser-toggle) plus the projection entry, configuration index, and
 * view context, compute the action to dispatch.
 *
 * The transitions, distinguished by the checkbox's pre-call state and the row's armed state:
 *
 *   - **armed, just unchecked** -> the user stood the armed row down before committing a value. Action: disarm - nothing was ever persisted, so there is nothing
 *     to clear or disable, and a write-shaped action would disturb state the arming gesture never touched.
 *   - **readOnly (was indeterminate)** -> the user asked an inheriting row to stop inheriting at this scope. Action: an explicit disable, whichever way the inherited
 *     value points, or a clear when the write rule says the entry-less resolution already matches that intent. The transition never consults the checkbox's
 *     post-toggle state here, so both inherited directions land on one predictable explicit state; the next click sets the value like any other explicit row.
 *   - **just unchecked (was checked)** -> if an upstream entry exists, clear so resolution falls back to inheritance (the row returns to indeterminate); otherwise the
 *     explicit disable stays, recorded or normalized to a clear per the write rule.
 *   - **just checked (was unchecked)** -> set explicitly (or clear when the post-state matches default with no upstream). A value-centric row whose input carries no
 *     content ARMS instead: checking a box is not yet a choice of value, so there is nothing to persist, and arming is what unlocks the input for the value that
 *     will be.
 *
 * Write rule (parallels {@link FeatureOptions} semantics): a clearOption is correct when the resulting resolution equals the user's intent at this scope - that is,
 * when the catalog default matches AND no upstream entry exists. In that case the entry-less lookup naturally produces the right value. A setOption is needed when
 * any of those conditions break (default differs, value differs, upstream needs overriding).
 *
 * The function neither mutates nor returns DOM state: it returns only the action. The caller dispatches it, and the reactive re-projection drives the row's DOM
 * through {@link applyRowState} against the post-dispatch projection - the resolved tri-state the projection produces is, by construction, exactly the state this
 * transition intends, so there is no second DOM-writing path to keep in sync.
 *
 * @param {Object} args
 * @param {boolean} [args.armed=false] - Whether this row is the store's armed value row at gesture time.
 * @param {import("./state.mjs").Catalog} args.catalog - The catalog index (for value-centric detection and upstream lookup).
 * @param {HTMLInputElement} args.checkbox - The clicked checkbox, with its post-browser-toggle state.
 * @param {import("../featureOptions.js").ConfigIndex} args.configIndex - The current config lookup index.
 * @param {string | null} args.controllerId - The in-scope controller's scoping identity (the serial its entries are keyed by, from
 *        {@link scopingControllerId}), or null when no controller is in context.
 * @param {HTMLElement | null} args.control - The value control, when the option is value-centric; null otherwise.
 * @param {string | null} args.deviceId - The current view's device serial, or null for global view.
 * @param {import("./selectors.mjs").ProjectionEntry} args.entry - The projection entry for the option.
 * @returns {{ action: Object }} The action to dispatch.
 */
export const triStateTransition = ({ armed = false, catalog, checkbox, configIndex, control, controllerId, deviceId, entry }) => {

  const { expandedName } = entry;
  const upstream = hasUpstreamOption({ catalog, configIndex, controllerId, deviceId, expandedName });

  // Transition 0: an armed row just unchecked. Nothing was ever persisted, so the row simply stands down - a write-shaped action here would disable or clear
  // state the arming gesture never touched.
  if(armed && !checkbox.checked) {

    return { action: { type: "option:disarmed" } };
  }

  // Transition 1: was indeterminate (readOnly). The first click on an inheriting row says "stop inheriting at this scope", and it resolves to an explicit disable
  // whichever way the inherited value pointed and whichever way the browser just toggled the box - which is why the write below never consults `checked`. Both
  // inherited directions landing on one explicit state is what gives the gesture a single meaning on every inheriting row, and from there the row cycles through
  // the transitions below like any other explicit row.
  if(checkbox.readOnly) {

    return { action: writeAction({ control, deviceId, enabled: false, entry, expandedName, upstream, valueCentric: isValueOption(catalog, expandedName) }) };
  }

  // Transition 2: just transitioned to unchecked. With an upstream entry the clearOption returns the row to inheritance; without one the explicit disable stays
  // (recorded or normalized to a clear per the write rule).
  if(!checkbox.checked) {

    if(upstream) {

      return { action: { args: { id: deviceId ?? undefined, option: expandedName }, type: "option:cleared" } };
    }

    return { action: writeAction({ control, deviceId, enabled: false, entry, expandedName, upstream, valueCentric: isValueOption(catalog, expandedName) }) };
  }

  // Transition 3: just transitioned to checked. A SCOPED value-centric row carrying no value content arms rather than writes - checking the box says the option
  // applies here, not what it should carry, so there is nothing to persist until a value is given and arming is what unlocks the control to take it. A list is
  // no exception: its explicit empty selection is a commit made on the control, reached by unchecking the boxes of a row that already carries an entry. The
  // global view is deliberately outside this arm: a bare valueless enable is a legal global entry, so the write below persists it and the enabled row's control
  // unlocks through the ordinary lock rule.
  if((deviceId !== null) && isValueOption(catalog, expandedName) && !hasValueContent(controlValueText(control))) {

    return { action: { option: expandedName, type: "option:armed" } };
  }

  // Explicit enable at this scope.
  return { action: writeAction({ control, deviceId, enabled: true, entry, expandedName, upstream, valueCentric: isValueOption(catalog, expandedName) }) };
};

/**
 * The value-input commit state machine, the input-side counterpart of {@link triStateTransition} for value-centric rows. Given the committed input plus the
 * projection entry, configuration index, and view context, compute the action to dispatch - `null` when the commit has nothing to say.
 *
 * A commit carrying content (per hasValueContent, the same predicate the entry writer applies) sets the value at this scope, whatever the row's current state -
 * typing a value is the gesture that enables a value option here, so it works from unset and explicitly disabled rows alike. The {@link writeAction} write rule
 * still decides between an explicit entry and a clear that reaches the same resolution.
 *
 * A commit without content clears the entry of a row that is explicitly enabled at this scope, and resolution falls back to whatever the hierarchy answers -
 * an upstream entry where one exists, the catalog default otherwise. Clearing rather than composing a valueless enable is what makes emptying a pre-filled
 * field restore the default: a bare enable carries no value at all, so on a default-on value option it would override the declared default with nothing and
 * the user who cleared the field to get the default back would silently lose it. On any other row - unset, or explicitly disabled - there is no value to
 * remove and an enable-shaped dispatch would disturb state the gesture never addressed, so the commit yields no action and the caller restores the row from
 * the projection instead.
 *
 * A LIST row is where that reasoning stops. Unchecking every box says "on, with nothing selected", which the entry grammar spells and the writer stores, so an
 * empty commit there flows to the write rule exactly as a content-bearing one does and the selection compare decides what happens: an empty selection differing
 * from the default is written, and one matching a default that is itself empty clears, which keeps the configuration minimal on the row where clearing and
 * storing say the same thing.
 *
 * The function neither mutates nor returns DOM state, mirroring {@link triStateTransition}: the caller dispatches the action (when there is one) and the
 * reactive re-projection drives the row's DOM through {@link applyRowState}.
 *
 * @param {Object} args
 * @param {import("./state.mjs").Catalog} args.catalog - The catalog index (for the upstream probe).
 * @param {import("../featureOptions.js").ConfigIndex} args.configIndex - The current config lookup index.
 * @param {HTMLElement} args.control - The value control carrying the committed value.
 * @param {string | null} args.controllerId - The in-scope controller's scoping identity (the serial its entries are keyed by, from
 *        {@link scopingControllerId}), or null when no controller is in context.
 * @param {string | null} args.deviceId - The current view's device serial, or null for global view.
 * @param {import("./selectors.mjs").ProjectionEntry} args.entry - The projection entry for the option.
 * @returns {{ action: Object | null }} The action to dispatch, or null when the commit has nothing to write.
 */
export const valueCommitTransition = ({ catalog, configIndex, control, controllerId, deviceId, entry }) => {

  const { expandedName } = entry;

  // A row is explicitly enabled at this scope when its own entry - not an inherited one - resolves it enabled: an entry exists at exactly this scope and the
  // resolved state is enabled, which a local disable would have overruled.
  const locallyEnabled = entry.enabled && optionExists({ catalog, configIndex, id: deviceId ?? undefined, option: expandedName });
  const emptyCommit = !hasValueContent(controlValueText(control));

  // An empty commit means two different things depending on what the row edits. On a list it is the explicit empty selection, a state the grammar spells, so it
  // flows through to the write rule below. On every other row it is the clear gesture the two exits answer. The two readings are complements by construction,
  // so no row can take both paths or neither.
  const emptySelectionCommit = emptyCommit && entry.multiple;
  const clearingCommit = emptyCommit && !entry.multiple;

  if(clearingCommit && !locallyEnabled) {

    return { action: null };
  }

  // Emptying the field on a row enabled here drops its entry outright, handing resolution back to the hierarchy. The alternative - composing an enable with no
  // value behind it - would answer the option with nothing at all, which is the opposite of what clearing a pre-filled field asks for.
  if(clearingCommit) {

    return { action: { args: { id: deviceId ?? undefined, option: expandedName }, type: "option:cleared" } };
  }

  const upstream = hasUpstreamOption({ catalog, configIndex, controllerId, deviceId, expandedName });

  return { action: writeAction({ control, deviceId, emptySelectionCommit, enabled: true, entry, expandedName, upstream, valueCentric: true }) };
};

// Map a view scope kind to the suffix label rendered on category headers. Switch on the tag; every scope kind maps to its own label.
const scopeLabel = (scopeKind) => {

  switch(scopeKind) {

    case "global":

      return " (Global)";

    case "controller":

      return " (Controller-specific)";

    case "device":

      return " (Device-specific)";

    default:

      return "";
  }
};

// Decide whether the entry is "inherited from above" relative to the current view. The view is at viewKind; the entry resolved at resolvedScope. An entry is
// inherited when the resolved scope is strictly higher than the view scope. The switch covers every declared scope kind; an unrecognized kind silently resolves to
// "not inheriting" rather than throwing.
const isInheritingView = (viewKind, resolvedScope) => {

  switch(viewKind) {

    case "global":

      // The view IS the highest scope - nothing is inherited from above.
      return false;

    case "controller":

      // From a controller view, only global is higher.
      return resolvedScope === "global";

    case "device":

      // From a device view, both global and controller are higher.
      return (resolvedScope === "global") || (resolvedScope === "controller");

    default:

      return false;
  }
};

// Build the checkbox element. Pure: returns a fresh element carrying only its bare, state-independent shape. The tri-state is applied by {@link applyRowState}.
const createCheckbox = ({ deviceId, expandedName, option }) => {

  const checkbox = createElement("input", {

    classList: ["fo-option-checkbox"],
    "data-device-serial": deviceId ?? "",
    id: expandedName,
    name: expandedName,
    type: "checkbox"
  });

  // Record the option's default-on/off as the checkbox's default state, kept separate from the live `.checked` tri-state that applyRowState owns. Nothing reads this
  // default today - there is no form reset, clone, or `:default` rule - but it keeps the element honest for any future consumer that relies on default-state semantics.
  checkbox.defaultChecked = option.default;

  return checkbox;
};

// The classes every element standing for an option carries, an ordinary row and a table's column alike: the row class the view finds it by, and the grouped
// marker for an option a parent governs.
const rowClasses = (entry) => [ "fo-option-row", ...(entry.isGrouped ? ["grouped-option"] : []) ];

// The id of the element naming an option, which a choice group takes its accessible name from: a row's label, or the heading a table's column shows. An option
// renders as a row or as a column, never as a row and a column at once, so the one id names whichever it is.
const labelId = (expandedName) => "label-" + expandedName;

// The id a table's description line carries for an option, which that option's column group names as its description.
const descriptionId = (expandedName) => "description-" + expandedName;

// Build the description label for an option. The `for` attribute connects it to the checkbox so native label-for click semantics work. The color class is applied
// separately by {@link applyLabelColor} (via {@link applyRowState}) so the label's structure stays state-independent.
const createLabel = ({ entry, expandedName }) => createElement("label", {

  classList: [ "fo-option-label", "user-select-none", "my-0", "py-0", "cursor-pointer" ],
  for: expandedName,
  id: labelId(expandedName)
}, [entry.description]);

// Apply the label's scope-color class, replacing any color previously applied. The color classes are mutually exclusive, so we strip every one of them before adding
// the current one - this makes the function safe to re-run on every projection change, which is what lets a toggle re-color a modified option's label
// in place. The construction path and the per-mutation update path share this one writer, so the initial color and every subsequent color come from the same map.
const applyLabelColor = ({ entry, inheriting, label }) => {

  label.classList.remove("text-body", "text-info", "text-success", "text-warning");
  label.classList.add(scopeColorClass({ entry, inheriting }));
};

// Map the row's display state to its Bootstrap utility class. Two cases by inheritance:
//
//   - **Inheriting from a higher scope**: the row is showing a value sourced from an ancestor scope. Color identifies the source - text-success for controller,
//     text-warning for global (warning because the global entry is the most distant source, the row is "borrowing" from far away).
//   - **Explicit at this scope or below** (not inheriting): the entry IS set at the current view's scope (or unset entirely). When the explicit state differs
//     from the catalog default, mark it text-info as a "this row has been modified" cue. Default-matching unset rows render text-body.
//
// The webUI's sole scope-to-class mapping. It consumes the `inheriting` boolean that {@link applyRowState} derives via {@link isInheritingView} from the view's
// scopeKind and the projection's `entry.scope`, rather than re-deriving that boolean itself; the switch below still reads `entry.scope` directly to pick the color.
const scopeColorClass = ({ entry, inheriting }) => {

  if(inheriting) {

    switch(entry.scope) {

      case "controller":

        return "text-success";

      case "global":

        return "text-warning";

      default:

        return "text-body";
    }
  }

  // Explicit at this scope or below. The modification highlight is boolean-deviation-only by design: a row lights up text-info only when its
  // enabled-state differs from the catalog default. A value-centric option whose value was changed but whose enabled-state still matches the default is intentionally
  // NOT highlighted - the cue tracks the boolean axis, not the value axis. A default-matching row renders plain body color.
  if(entry.isModified && (entry.enabled !== entry.option.default)) {

    return "text-info";
  }

  return "text-body";
};

// Build the value input for a value-centric option. Pure: returns a fresh element carrying only its bare, state-independent shape - the class set, the input type,
// and the width derived from the option's `inputSize` declaration (or 5 ch when unspecified), capped at the content cell's width so a wide field never overflows the
// row on a narrow panel. The value, readOnly, and disabled state are applied by {@link applyRowState}.
//
// A secret option masks its field, and a masked field asks the browser's credential manager to stay out of it: `new-password` is the autocomplete token that stops
// a manager both from offering a saved credential and from prompting to save what is typed, neither of which belongs in a settings frame editing a plugin's
// configuration. An unmasked field declares no autocomplete at all, so the secret declaration is the only thing that changes the element the builder returns.
const createValueInput = ({ option }) => createElement("input", {

  ...(option.secret ? { autocomplete: "new-password" } : {}),
  classList: [ "form-control", "shadow-none", "fo-option-value", "fo-field" ],
  style: {

    boxSizing: "content-box",
    fontFamily: "var(--fo-font-monospace)",
    maxWidth: "100%",
    width: (option.inputSize ?? 5) + "ch"
  },
  type: option.secret ? "password" : "text"
});

// The title an unknown member carries, naming why it reads differently from the rest of the list.
const UNKNOWN_CHOICE_TITLE = "Not offered for this device.";

// The longest inline list a single choice still offers as a radio group. Up to this many members the whole list reads at once, which is the affordance a radio
// group buys; past it the group outgrows the row it sits in and the dropdown's one-line face is the better trade.
const RADIO_AUTOSELECT_MAX = 6;

// Build the control a value-centric option is edited through, chosen by what the option declares. A picker offers a list - a group of checkboxes for several
// choices, and for one choice whichever face {@link choicePresentation} settles on - and an option declaring no list keeps the free-text field, masked when it
// holds a secret. Every branch returns an element carrying `fo-option-value`, which is the one class the view addresses the control by whatever fills the slot.
// The skin's marker, `fo-field`, is stamped separately on the typed fields alone, since a picker group and a list editor's wrapper are controls without being
// fields.
const createValueControl = ({ expandedName, option }) => {

  if(option.choices !== undefined) {

    return (option.multiple || (choicePresentation(option) === "radio")) ? createChoiceGroup({ expandedName }) : createChoiceSelect();
  }

  if(option.multiple) {

    return createListEditor({ option });
  }

  return option.secret ? createSecretField({ option }) : createValueInput({ option });
};

/* How a single choice offers its list. The declared style wins outright and in both directions, which is the escape hatch a plugin reaches for when it knows
 * something the length alone does not say. Absent a declaration, a source-backed list is always a dropdown: its members are derived per device, so a list that
 * happened to be short on one page would otherwise change control family on the next and move the user's target under them. An inline list is settled by its own
 * length against {@link RADIO_AUTOSELECT_MAX}.
 *
 * The read is of the CATALOG declaration alone and never of the resolved per-device domain, which is what makes an option's presentation the same wherever it
 * renders - a pure function of what the plugin wrote rather than of what a device happens to report.
 */
const choicePresentation = (option) => {

  if(option.style !== undefined) {

    return option.style;
  }

  if(typeof option.choices === "string") {

    return "dropdown";
  }

  return (option.choices.length <= RADIO_AUTOSELECT_MAX) ? "radio" : "dropdown";
};

// Build a single-choice option's dropdown. Pure: the bare element carrying only the leading placeholder option, since the members themselves come from the
// projection and are written by {@link applyRowState}. It declares no width of its own, so the browser sizes it to its widest member under the skin's rule, and it
// carries no inline font - a label is prose and reads in the body font by inheritance, while the monospace token belongs to a field where the user types a raw value.
//
// The empty first option is structure rather than a member. It is the spelling of "no value" that a scoped row arms through, that an empty commit reads as a
// clear-to-fall-back, and that a row whose stored value the list does not offer rests at. Disabled and hidden, it is a rest state the row lands on
// programmatically - neither of those attributes binds a scripted selection - and never a row the user can pick, so the dropdown offers no blank choice at all.
const createChoiceSelect = () => {

  const select = createElement("select", { classList: [ "form-control", "shadow-none", "fo-option-value", "fo-field" ] });

  select.appendChild(createElement("option", { disabled: true, hidden: true, value: "" }));

  return select;
};

/* Build a picker group. Pure and empty: every member comes from the projection's resolved list, written by {@link applyRowState}, which is also where the members
 * take their flavor - checkboxes for a multiple choice, radio buttons for a single one that reads as a group. The group is what makes them one control rather than
 * several - the class the view finds and the lock addresses, beside the class the skin lays out as a wrapping row. It carries the view's marker alone, since a
 * group is a control without being a field and its members follow `color-scheme` on their own. It takes its accessible name from the element naming its option,
 * the row's label or the column's heading, so assistive tech announces which option a member belongs to wherever it renders.
 *
 * The group is a `div` carrying the group role rather than HTML's own element for grouping form controls. A column's group lays its members on its table's rows
 * as a subgrid, and that native element lays its contents out in an anonymous box of its own, which not every engine lets take part in the parent's grid: Chrome
 * lays a column's cells on rows of the group's own, out of line with the row labels beside them. The role gives assistive tech the group the native element
 * would have given it. A column's group also names its description line, which a table lays out apart from the column; a row's label is its description already,
 * so a row's group names none.
 */
const createChoiceGroup = ({ describedBy, expandedName }) => createElement("div", { ...(describedBy ? { "aria-describedby": describedBy } : {}),
  "aria-labelledby": labelId(expandedName), classList: [ "fo-option-value", "fo-choice-group" ], role: "group" });

// Build one member of a dropdown. An unknown member - a stored value the list no longer offers - carries its own class and a title saying so, since it is on
// screen to be seen and removed rather than to be chosen again.
const createChoiceOption = (member) => createElement("option", {

  ...(member.unknown ? { classList: ["fo-choice-unknown"], title: UNKNOWN_CHOICE_TITLE } : {}),
  value: member.value
}, [member.label]);

/* Build a free-form list option's editor: the entries the option currently holds, each removable on its own, followed by the field the next one is typed into.
 *
 * A list edited as one comma-joined string in a text field asks the user to do the grammar's bookkeeping by hand - find the right comma, delete the right span,
 * leave the neighbours intact. Entries the user can see and remove individually put that work where it belongs, and the stored form is unchanged: the editor
 * composes the same canonical text the grammar has always read.
 *
 * The gestures live here, on the elements they belong to, rather than in the view's delegation, because they are how this control edits ITSELF - the same way a
 * text field's own caret handling is not the view's business. What the view sees is what it sees from a text field: one `change` event on the control, carrying
 * the whole value.
 *
 * The two markers land on different elements here. The wrapper is the control the view finds, so it carries `fo-option-value`, while the entry the next item is
 * typed into is the only field in the editor, so it alone carries `fo-field` and the skin's field treatment reaches it directly.
 */
const createListEditor = ({ option }) => {

  const field = createElement("input", {

    classList: [ "fo-list-entry", "fo-field" ],
    style: {

      boxSizing: "content-box",
      maxWidth: "100%",
      width: (option.inputSize ?? 5) + "ch"
    },
    type: "text"
  });

  const editor = createElement("div", { classList: [ "fo-option-value", "fo-list-editor" ] }, [field]);

  /* Enter and the comma both mean "this entry is finished", so both convert the pending text into an item and neither reaches the field as a character - the comma
   * above all, since it is the grammar's delimiter and typing it into an entry would spell a value the grammar cannot store.
   *
   * Backspace on an EMPTY field removes the last item, the erasing gesture a chip list conventionally offers. The test is for the empty string exactly rather than
   * for empty-after-trimming: a field holding a space is a field the user is typing in, and erasing their neighbour's entry out from under them would be a
   * surprise no keystroke asked for.
   */
  field.addEventListener("keydown", (event) => {

    if((event.key === "Enter") || (event.key === ",")) {

      event.preventDefault();
      commitPendingEntry(editor);

      return;
    }

    if((event.key === "Backspace") && (field.value === "")) {

      const last = [...editor.querySelectorAll(".fo-list-item")].at(-1);

      if(last) {

        last.remove();
        announceListChange(editor);
      }
    }
  });

  // Text left in the field when focus departs is text the user meant, so it becomes an item rather than being discarded. The commit that follows reads the item
  // along with the rest, which is also what makes the pending-text rule in controlValueText a second line of defense rather than the only one.
  field.addEventListener("blur", () => commitPendingEntry(editor));

  editor.addEventListener("click", (event) => {

    const remove = event.target.closest(".fo-list-remove");

    if(!remove) {

      return;
    }

    remove.closest(".fo-list-item").remove();
    announceListChange(editor);
  });

  return editor;
};

// Turn the entry field's pending text into an item, or do nothing at all when there is none. Trimming is what makes "nothing" mean whitespace too, so a stray
// space and a bare Enter both leave the list as it was.
const commitPendingEntry = (editor) => {

  const field = editor.querySelector(".fo-list-entry");
  const pending = field.value.trim();

  if(!pending.length) {

    return;
  }

  editor.insertBefore(createListItem(pending), field);
  field.value = "";
  announceListChange(editor);
};

// Tell the view that the list moved, in the one vocabulary it already listens for. A text field fires `change` when its value settles, so the editor fires the
// same event on itself and every commit - the delegation, the write rule, the store - runs the path a text field's own commit runs.
const announceListChange = (editor) => editor.dispatchEvent(new Event("change", { bubbles: true }));

// Build one entry of a list editor: its text and the control that removes it. The value is carried by the element as data rather than being read back out of its
// text, so the rebuild comparison and the value read both address what the entry IS rather than how it happens to render.
const createListItem = (value) => createElement("span", { classList: ["fo-list-item"], "data-value": value }, [ value, createElement("button", {

  "aria-label": "Remove " + value + ".",
  classList: ["fo-list-remove"],
  type: "button"
}, [createRemoveGlyph()]) ]);

// The cross the remove control wears: two strokes through the middle of the box. Drawn the way the reveal toggle draws its eye - in currentColor, sized in em - so
// it takes the color and the scale of the text beside it.
const REMOVE_GLYPH_PATH = "M4.5 4.5l7 7M11.5 4.5l-7 7";

// Hidden from assistive tech for the same reason the reveal toggle's eye is: the button's own aria-label already names the action, so a decorative graphic beside
// it would only repeat what assistive tech has already read.
const createRemoveGlyph = () => {

  const glyph = createSvgElement({

    attributes: {

      "aria-hidden": "true",
      "fill": "none",
      "height": "1em",
      "stroke": "currentColor",
      "stroke-linecap": "round",
      "stroke-width": "1.5",
      "viewBox": "0 0 16 16",
      "width": "1em"
    },
    tag: "svg"
  });

  glyph.appendChild(createSvgElement({ attributes: { "d": REMOVE_GLYPH_PATH }, tag: "path" }));

  return glyph;
};

/* Build one member of a picker group: a label wrapping its own input, so the text is part of the control's hit area without needing an id to pair them. Unknown
 * members are marked exactly as they are in a dropdown.
 *
 * One builder serves every flavor, since a member of a multiple choice and a member of a single one differ only in the input they wear and in the group name that
 * binds them. The name is what makes native exclusivity reach: the radios of one row share the option's expanded name, the radios of the row beneath carry their
 * own, and picking a member releases the one that was picked before. A checkbox expresses no such grouping and takes no name. The row's own
 * enable checkbox already answers to that same name, which costs nothing - exclusivity reaches same-type inputs alone, so a member can never release the box that
 * enabled the row. The member class sits on both flavors, since it is how the value read, the focus hand-off, and the lock all find what a group is made of.
 *
 * The member's text sits in an element of its own in every group. A table's column shows its members' text once, in the row labels beside it, so the skin hides
 * the text visually there while it goes on naming the input for assistive tech - and because this one builder is how the row writer rebuilds a member, a member
 * rebuilt inside a column comes back the same cell it was built as.
 */
const createChoiceLabel = ({ member, name, type }) => createElement("label", {

  classList: [ "fo-choice", ...(member.unknown ? ["fo-choice-unknown"] : []) ],
  ...(member.unknown ? { title: UNKNOWN_CHOICE_TITLE } : {})
}, [ createElement("input", { classList: ["fo-choice-checkbox"], ...((type === "radio") ? { name } : {}), type, value: member.value }),
  createElement("span", { classList: ["fo-choice-text"] }, [member.label]) ]);

/**
 * Read the value a control currently holds, in the storage grammar. One of the functions that branch on control kind to read, write, or focus its value, and the
 * single answer to "what would committing this control store" - the transitions, the write rule, and the view's abandonment check all ask here rather than
 * reaching for a `.value` that only some controls have.
 *
 * A boolean row has no control at all and reads as the empty string, which is what lets every caller pass whatever the row carries without checking first. A
 * group's forced member reads its own selection rather than the tick it shows, so a commit stores what the option itself selects: being forced never adds a
 * member to the stored list and never drops one the list already held.
 *
 * @param {HTMLElement | null} control - The row's value control, or null when the row has none.
 * @returns {string} The value the control holds, in the form storing it would take.
 */
export const controlValueText = (control) => {

  if(!control) {

    return "";
  }

  if(control.matches(".fo-choice-group")) {

    return formatValueList([...control.querySelectorAll(".fo-choice-checkbox")].filter((box) => (isForcedMember(box) ? (box.dataset.ownSelected === "true") :
      box.checked)).map((box) => box.value));
  }

  /* A list editor reads as its items FOLLOWED BY whatever is still sitting in its entry field. The trailing text matters because a commit can arrive without the
   * field ever blurring: the pre-Save window blur fires while the field still holds focus, and a rule that read only the items would drop the entry the user had
   * just finished typing on their way to clicking Save.
   */
  if(control.matches(".fo-list-editor")) {

    const items = [...control.querySelectorAll(".fo-list-item")].map((item) => item.dataset.value);
    const pending = control.querySelector(".fo-list-entry").value.trim();

    return formatValueList(pending.length ? [ ...items, pending ] : items);
  }

  return control.value;
};

/* Write a control's value from the projection entry - one of the functions that branch on control kind to read, write, or focus its value, and the only writer
 * of a control's value. Its one caller has already found a control on the row, so unlike its sibling functions there is no boolean-row case to answer here.
 *
 * Where an uncommitted edit is possible the write yields to it: text sitting in a focused field has not been committed yet - the `change` event does that on blur
 * or Enter - so re-deriving over it would destroy what the user is typing. A dropdown and a checkbox group have no such state, since operating either one commits
 * it immediately, so they are written whether they hold focus or not. The value-equality rebuild below is what makes that safe for a focused dropdown: its option
 * nodes stay in place when the list has not changed, so the control the user has open does not shift underneath them.
 *
 * An armed row is the deliberate exception to showing the resolved value: arming asks for the option's FIRST value, so the control presents empty - nothing typed,
 * nothing picked, no box checked but a forced one, which another option decides - and the default display belongs to rows describing what resolution already
 * yields rather than to a prompt awaiting entry.
 */
const writeControlValue = ({ armed, control, entry }) => {

  if(control.matches(".fo-choice-group")) {

    writeChoiceGroup({ armed, control, entry });

    return;
  }

  if(control.matches("select")) {

    writeChoiceSelect({ armed, control, entry });

    return;
  }

  if(control.matches(".fo-list-editor")) {

    writeListEditor({ armed, control, entry });

    return;
  }

  if(document.activeElement !== control) {

    control.value = armed ? "" : (entry.value ?? entry.defaultText);
  }
};

/**
 * Hand focus to whatever part of a control the user would act in. One of the functions that branch on control kind to read, write, or focus its value, called
 * when an arming gesture opens a row and owes the user somewhere to go next. A group's focus belongs on its first enabled member, since the group itself is
 * not focusable and a forced member stays locked in a live row, and a row with no control at all is a quiet no-op. The first such member serves every flavor: an
 * armed group has nothing of its own checked, so there is no picked member for focus to prefer over it, and taking focus is not taking a choice - a radio is
 * selected by being operated, never by being focused.
 *
 * @param {HTMLElement | null} control - The row's value control, or null when the row has none.
 */
export const focusControl = (control) => {

  if(!control) {

    return;
  }

  if(control.matches(".fo-choice-group")) {

    control.querySelector(".fo-choice-checkbox:not(:disabled)")?.focus();

    return;
  }

  if(control.matches(".fo-list-editor")) {

    control.querySelector(".fo-list-entry").focus();

    return;
  }

  control.focus();
};

// Whether the members already rendered say the same thing as the projection's list. The comparison is by VALUE rather than by reference because a plugin's source
// may allocate a fresh array on every recompute while describing exactly the same list - and rebuilding on every projection pass would replace the option nodes
// under an open dropdown and drop a focused control out from under the user.
const sameChoiceMembers = (rendered, members) => (rendered.length === members.length) &&
  members.every((member, index) => (rendered[index].label === member.label) && (rendered[index].unknown === member.unknown) && (rendered[index].value === member.value));

// Write a dropdown from the projection: rebuild its members only when they differ from what is already there, then select the one the projection marked. An armed
// row and a row whose selection names nothing both rest on the leading empty option, whose empty value is what a commit reads as "no value here."
const writeChoiceSelect = ({ armed, control, entry }) => {

  // A dropdown exists only on an option that declares a list, and the projection resolves one for every such option, so the members are always there to read.
  const members = entry.choices;
  const rendered = [...control.options].slice(1);

  if(!sameChoiceMembers(rendered.map((node) => ({ label: node.textContent, unknown: node.classList.contains("fo-choice-unknown"), value: node.value })), members)) {

    for(const node of rendered) {

      node.remove();
    }

    for(const member of members) {

      control.appendChild(createChoiceOption(member));
    }
  }

  control.value = (armed ? undefined : members.find((member) => member.selected)?.value) ?? "";
};

// Write a picker group from the projection under the same rules as a dropdown: rebuild the members only when the list has changed, then check each one from its
// own member. The projection decided the selection - including which stored values the list no longer offers - so this only shows it. The rebuild is where the
// members take their flavor, which the entry answers on its own: a multiple choice builds checkboxes, a single one builds radios sharing the row's name.
const writeChoiceGroup = ({ armed, control, entry }) => {

  const members = entry.choices;
  const rendered = [...control.querySelectorAll(".fo-choice")];

  if(!sameChoiceMembers(rendered.map((node) => ({ label: node.textContent, unknown: node.classList.contains("fo-choice-unknown"),
    value: node.querySelector(".fo-choice-checkbox").value })), members)) {

    for(const node of rendered) {

      node.remove();
    }

    for(const member of members) {

      control.appendChild(createChoiceLabel({ member, name: entry.expandedName, type: entry.option.multiple ? "checkbox" : "radio" }));
    }
  }

  // The boxes pair with the members positionally, which the sync above is what guarantees: either the rendered members already said the same thing as the
  // projection's, or they were just rebuilt from them.
  const boxes = [...control.querySelectorAll(".fo-choice-checkbox")];

  for(const [ index, member ] of members.entries()) {

    writeChoiceMember({ armed, box: boxes[index], member });
  }
};

// The title a forced member carries, opening the sentence that names the option deciding it.
const FORCED_CHOICE_TITLE = "Always included with the selection of ";

/* Write one member of a picker group. An ordinary member is checked exactly when the projection selects it, and never while the row is armed. A forced member -
 * one the option an `includes` names selects - shows checked whatever the row holds, armed or not, because the plugin includes it whatever this option holds. It
 * records its own selection on its input, which is what a commit reads in its place, and it names the option deciding it twice: on its label, where a pointer
 * resting anywhere on the member finds it, and on its box, because assistive tech reads a box's own title as its description and not every engine hands it the
 * label's. A member that stops being forced sheds the record and both titles, so from the next pass on its box reads as any other's.
 */
const writeChoiceMember = ({ armed, box, member }) => {

  const label = box.closest(".fo-choice");
  const own = !armed && member.selected;

  if(member.forced) {

    box.checked = true;
    box.dataset.ownSelected = String(own);
    label.title = FORCED_CHOICE_TITLE + member.forcedBy + ".";
    box.title = label.title;

    return;
  }

  box.checked = own;
  box.removeAttribute("title");
  delete box.dataset.ownSelected;

  // An unknown member keeps the title its builder gave it. A member the option offers carries a title only while it is forced, so this is where the title goes.
  if(!member.unknown) {

    label.removeAttribute("title");
  }
};

// Whether a group member is forced. The writer records a forced member's own selection on its input and no other member's, so the record is the mark, and the
// lock and the value read ask the same question of the same attribute.
const isForcedMember = (box) => box.dataset.ownSelected !== undefined;

/* Write a list editor from the projection: rebuild its items only when they differ from what is already shown, and empty the entry field.
 *
 * The focus guard reaches INSIDE the control here, because the uncommitted edit lives in the editor's own field rather than on the control the row is addressed
 * by. Yielding to it is the same rule a plain text field follows, for the same reason - text a user is still typing is not the projection's to overwrite - and
 * skipping the field's clearing along with it is what keeps that text where they left it.
 */
const writeListEditor = ({ armed, control, entry }) => {

  if(control.contains(document.activeElement)) {

    return;
  }

  // An armed row shows an empty list for the same reason an armed field shows empty text: arming asks for the option's first value, and previewing a default here
  // would put entries on screen that the user would then have to remove to say what they meant.
  const items = armed ? [] : parseValueList(entry.value ?? entry.defaultText);
  const rendered = [...control.querySelectorAll(".fo-list-item")];
  const field = control.querySelector(".fo-list-entry");

  if((rendered.length !== items.length) || !items.every((item, index) => rendered[index].dataset.value === item)) {

    for(const node of rendered) {

      node.remove();
    }

    for(const item of items) {

      control.insertBefore(createListItem(item), field);
    }
  }

  field.value = "";
};

// Apply a row's lock to whichever control it carries. A text field locks on readOnly and disabled together - the pair that both refuses typing and takes the field
// out of the tab order - a dropdown has no readOnly to speak of and locks on disabled alone, and a group locks each of its own boxes, since the boxes are what a
// user would otherwise click. A forced member stays locked whatever the row's lock says, since the option deciding it is what moves it. Every kind carries
// aria-disabled, which is what assistive tech reads regardless of how the lock was applied.
const applyControlLock = ({ control, locked }) => {

  if(control.matches(".fo-choice-group")) {

    for(const box of control.querySelectorAll(".fo-choice-checkbox")) {

      box.disabled = locked || isForcedMember(box);
    }
  } else if(control.matches(".fo-list-editor")) {

    for(const part of control.querySelectorAll(".fo-list-entry, .fo-list-remove")) {

      part.disabled = locked;
    }
  } else if(control.matches("select")) {

    control.disabled = locked;
  } else {

    control.readOnly = locked;
    control.disabled = locked;
  }

  if(locked) {

    control.setAttribute("aria-disabled", "true");
  } else {

    control.removeAttribute("aria-disabled");
  }
};

// Build a secret option's field: the masked input and its reveal toggle side by side. The wrapper is what puts them side by side at all - the content cell stacks
// its children vertically, so without it the toggle would land on its own line beneath the field - and it is the same wrapper a plugin's own secret field wears, so
// the reveal finds a row's field through it as it finds a plugin's. Only a secret option is built this way; every other value option pushes its bare input straight
// into the cell, so an option that declares no secret carries no wrapper at all.
const createSecretField = ({ option }) => createElement("div", { classList: ["fo-secret-field"] },
  [ createValueInput({ option }), createSecretToggle({ subject: "value" }) ]);

// Whether the option is set at a strictly higher scope that the current view actually inherits from. Drives the "fall back to inheritance" branch of the tri-state
// machine: a checked checkbox that goes unchecked returns to indeterminate when upstream is set, otherwise stays explicitly unchecked.
//
// Each level counts only when the option's declared scopes admit it, because this is a prediction of what resolution will do once the local entry is gone and it has
// to agree with resolution exactly. Counting an entry the engine would skip would promise the user an inheritance that never arrives: the click would dispatch a
// clear, resolution would land on the catalog default instead of the entry the probe saw, and the checkbox would spring back against the click.
const hasUpstreamOption = ({ catalog, configIndex, controllerId, deviceId, expandedName }) => {

  // Global view (no device) is the top - nothing above it. A device view where the device IS the controller-as-device collapses to "controller view" which only
  // inherits from global; the controllerIsUpstream check below handles that case.
  if(!deviceId) {

    return false;
  }

  const declaredScopes = catalog.scopes[expandedName.toLowerCase()];
  const controllerIsUpstream = (controllerId !== null) && (deviceId !== controllerId) && (!declaredScopes || declaredScopes.includes("controller"));

  if(controllerIsUpstream && optionExists({ catalog, configIndex, id: controllerId, option: expandedName })) {

    return true;
  }

  return (!declaredScopes || declaredScopes.includes("global")) && optionExists({ catalog, configIndex, option: expandedName });
};

/* Whether the committed value differs from what the option would resolve to on its own. The comparison is by what the value MEANS, which is not the same question
 * as whether the text matches, and each control family below compares its own committed text against the default through its own grammar.
 *
 * The default is the projection's, the one the plugin's reads answer for the option with nothing stored. For an option following another's selection that is
 * the followed selection, so a commit equal to it clears and goes on following, while one equal only to the declared default is a choice of its own and is kept.
 *
 * A choice group's value is a SET. The same members chosen in a different order say the same thing, and every member chosen says exactly what an all-choices
 * default says - so the two sides are read through the shared selection derivation and compared as selections. That is what lets a group the user brings back to
 * fully checked clear its entry and resume tracking a domain the plugin derives, rather than freezing today's members into the configuration as a literal list.
 * Unknown members are excluded from the domain the comparison reads against, since they are values the option no longer offers and the default could never name.
 *
 * A free-form list is ORDERED - the sequence is part of what the user entered - so only the grammar's own normalization is applied to each side before comparing,
 * and re-typing the same entries with different spacing is correctly no change while reordering them is.
 *
 * Every other value is its own text, compared as it always has been.
 */
const valueDeviatesFromDefault = ({ committed, entry }) => {

  const { defaultText } = entry;

  if(entry.multiple && entry.choices) {

    const domain = entry.choices.filter((choice) => !choice.unknown).map((choice) => choice.value);

    return formatValueList(selectValues({ domain, multiple: true, value: committed }).selected) !==
      formatValueList(selectValues({ domain, multiple: true, value: defaultText }).selected);
  }

  if(entry.multiple) {

    return formatValueList(parseValueList(committed)) !== formatValueList(parseValueList(defaultText));
  }

  return committed !== defaultText;
};

// The text a commit actually stores. A free-form list settles through the grammar, so stray spacing and empty entries the user typed normalize into the canonical
// form the read side parses rather than persisting as written. A checkbox group already composes canonical text and every other control stores exactly what it
// holds, so both pass through untouched.
const storedText = ({ committed, entry }) => (entry.multiple && !entry.choices) ? formatValueList(parseValueList(committed)) : committed;

// Decide whether the post-transition state warrants writing a new entry, or whether clearing the option falls back to the default. We write when the user's intent
// differs from the catalog default on the boolean axis, when an enabled post-state carries a value differing from the default, or when there is an upstream entry
// that the local state needs to override. Otherwise clearing is equivalent and keeps the configuredOptions array minimal.
//
// The value axis counts only toward an enabled post-state, because a disabled entry never carries a value: the entry writer strips it, so a value left sitting in
// the control has no bearing on what a disable would persist. This rule is a prediction of what the writer will actually store and it has to agree with the writer
// exactly...treating a residual value as a deviation would compose an explicit disable that says nothing the catalog default does not already say.
//
// An empty value normally composes no payload at all, which is what a checkbox gesture on a global list row needs: checking the box with an untouched picker is
// a bare valueless enable, not a claim about the selection. `emptySelectionCommit` is the caller's statement that the empty text IS the gesture - the value
// transition sets it when a list row's own control was committed empty - so the marker is carried by what the user did rather than by the row's kind, which is what
// keeps the two callers of this shared writer apart.
const writeAction = ({ control, deviceId, emptySelectionCommit = false, enabled, entry, expandedName, upstream, valueCentric }) => {

  const committed = controlValueText(control);
  const valueDeviates = enabled && (control !== null) && valueDeviatesFromDefault({ committed, entry });
  const booleanDeviates = enabled !== entry.option.default;
  const writeNeeded = booleanDeviates || valueDeviates || upstream;
  const id = deviceId ?? undefined;

  if(!writeNeeded) {

    return { args: { id, option: expandedName }, type: "option:cleared" };
  }

  const stored = storedText({ committed, entry });
  const value = (valueCentric && enabled && ((stored.length > 0) || emptySelectionCommit)) ? stored : undefined;

  return { args: { enabled, id, option: expandedName, value }, type: "option:set" };
};
