/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * formatters.ts: Browser-safe magnitude and percentage formatters shared between the server-side `util.ts` surface and the browser-shipped `featureOptions.ts`
 * model.
 */

/**
 * **Why this file exists.** `featureOptions.ts` ships into `dist/ui/` for the browser to load (via the browser-module copy step). The catalog's built-in
 * formatter registry needs `formatBps`, `formatBytes`, `formatMs`, `formatPercent`, and `formatSeconds` at runtime - and pulling them from `util.ts` would drag in
 * `util.ts`'s Node-only dependency graph, which the browser cannot resolve. This module is the SSOT for the magnitude-rendering policy. It has zero runtime imports
 * of any kind, so shipping it alongside `featureOptions.js` is safe in any runtime that can execute ES2024+ JavaScript.
 *
 * **Precision policy.** Every value renders rounded to one decimal place, and a value whose rounded form is a whole number renders without a decimal ("5" not
 * "5.0", "45.8" for 45.84, "24" for 23.9997), so a decimal appears exactly when it carries information. Centralizing the precision policy in `formatMagnitude`
 * means tightening it later - more precision, a thousands separator, locale-aware formatting - is a single-line change rather than a sweep across every format
 * helper.
 *
 * **Consumers.** `util.ts` re-exports these for the server-side surface; `featureOptions.ts` imports directly from here to keep its browser-runnable dependency
 * graph free of `util.ts`. Both consumers share one implementation - the file is the join point.
 *
 * @module
 */

// The magnitude ladders that `formatBytes` and `formatMs` test and divide against. Each rung is written as a multiple of the rung below it rather than as a long
// digit run, so the 1024-based and 60-based relationships read straight off the declarations and no value has to be checked digit by digit to be trusted.
// `formatBps` and `formatSeconds` keep their thresholds inline, because their values stay legible as plain digits at the comparison that uses them.
const BYTES_PER_KB = 1024;
const BYTES_PER_MB = 1024 * BYTES_PER_KB;
const BYTES_PER_GB = 1024 * BYTES_PER_MB;
const BYTES_PER_TB = 1024 * BYTES_PER_GB;

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

// Shared magnitude-rendering helper used by every magnitude-based formatter, applying the module's precision policy (see the module doc): round to one decimal
// place, then let the number's own shortest spelling render the result, so a value that rounds to a whole reads whole and a fractional one keeps its decimal.
// The order is what makes that hold...a whole-number test taken before the rounding answers on the raw value and leaves a decimal on a value that rounds whole.
function formatMagnitude(value: number): string {

  return String(Number(value.toFixed(1)));
}

// Shared helper for the duration rungs whose label pluralizes ("min", "hr", "day"). The singular or plural choice is made on the rendered magnitude rather than the
// raw value, so a count that rounds to one reads singular ("1 day" for 1.04 days) and every other count reads plural ("1.5 days").
function formatCountedUnit(value: number, unit: string): string {

  const magnitude = formatMagnitude(value);

  return magnitude + " " + unit + ((magnitude === "1") ? "" : "s");
}

/**
 * Format a bitrate value into a human-readable form as bps, kbps, or Mbps.
 *
 * @param value           - The bitrate value to convert, in bits per second.
 *
 * @returns Returns the value as a human-readable string.
 *
 * @example
 *
 * ```ts
 * formatBps(500);        // "500 bps".
 * formatBps(2000);       // "2 kbps".
 * formatBps(15000);      // "15 kbps".
 * formatBps(2560);       // "2.6 kbps".
 * formatBps(1000000);    // "1 Mbps".
 * formatBps(2560000);    // "2.6 Mbps".
 * ```
 *
 * @category Utilities
 */
export function formatBps(value: number): string {

  if(value < 1000) {

    return formatMagnitude(value) + " bps";
  }

  if(value < 1000000) {

    return formatMagnitude(value / 1000) + " kbps";
  }

  return formatMagnitude(value / 1000000) + " Mbps";
}

/**
 * Format a byte count into a human-readable form as bytes, KB, MB, GB, or TB. Uses 1024-based thresholds matching the convention every operating system uses for
 * displaying file and buffer sizes.
 *
 * @param value           - The byte count to convert.
 *
 * @returns Returns the value as a human-readable string.
 *
 * @example
 *
 * ```ts
 * formatBytes(512);              // "512 bytes".
 * formatBytes(2048);             // "2 KB".
 * formatBytes(1536);             // "1.5 KB".
 * formatBytes(1048576);          // "1 MB".
 * formatBytes(2621440);          // "2.5 MB".
 * formatBytes(1073741824);       // "1 GB".
 * formatBytes(1099511627776);    // "1 TB".
 * ```
 *
 * @category Utilities
 */
export function formatBytes(value: number): string {

  if(value < BYTES_PER_KB) {

    return formatMagnitude(value) + " bytes";
  }

  if(value < BYTES_PER_MB) {

    return formatMagnitude(value / BYTES_PER_KB) + " KB";
  }

  if(value < BYTES_PER_GB) {

    return formatMagnitude(value / BYTES_PER_MB) + " MB";
  }

  if(value < BYTES_PER_TB) {

    return formatMagnitude(value / BYTES_PER_GB) + " GB";
  }

  return formatMagnitude(value / BYTES_PER_TB) + " TB";
}

/**
 * Format a millisecond duration into a human-readable form as ms, s, min, hr, or day. Tiered thresholds match how operators naturally read elapsed time: sub-second
 * values stay in milliseconds for precision, longer durations promote to seconds, minutes, hours, and days. The ms and s symbols never take a plural, while the min,
 * hr, and day labels read plural (mins, hrs, days) for any rendered count other than one.
 *
 * @param value           - The duration to convert, in milliseconds.
 *
 * @returns Returns the value as a human-readable string.
 *
 * @example
 *
 * ```ts
 * formatMs(250.25);       // "250.3 ms".
 * formatMs(250);          // "250 ms".
 * formatMs(1500);         // "1.5 s".
 * formatMs(15000);        // "15 s".
 * formatMs(60000);        // "1 min".
 * formatMs(90000);        // "1.5 mins".
 * formatMs(5400000);      // "1.5 hrs".
 * formatMs(86400000);     // "1 day".
 * formatMs(129600000);    // "1.5 days".
 * ```
 *
 * @category Utilities
 */
export function formatMs(value: number): string {

  if(value < MS_PER_SECOND) {

    return formatMagnitude(value) + " ms";
  }

  if(value < MS_PER_MINUTE) {

    return formatMagnitude(value / MS_PER_SECOND) + " s";
  }

  if(value < MS_PER_HOUR) {

    return formatCountedUnit(value / MS_PER_MINUTE, "min");
  }

  if(value < MS_PER_DAY) {

    return formatCountedUnit(value / MS_PER_HOUR, "hr");
  }

  return formatCountedUnit(value / MS_PER_DAY, "day");
}

/**
 * Format a numeric percentage value into a human-readable form with a trailing percent sign. Applies the same precision policy as the magnitude-based formatters
 * via the shared internal helper: whole numbers render without a trailing decimal, fractional numbers render to one decimal place.
 *
 * @param value           - The percentage value to convert. Treated as already-scaled into percent units (50 means 50%, not 0.5).
 *
 * @returns Returns the value as a human-readable string ending in `%`.
 *
 * @example
 *
 * ```ts
 * formatPercent(0);        // "0%".
 * formatPercent(50);       // "50%".
 * formatPercent(100);      // "100%".
 * formatPercent(33.333);   // "33.3%".
 * ```
 *
 * @category Utilities
 */
export function formatPercent(value: number): string {

  return formatMagnitude(value) + "%";
}

/**
 * Format a second-resolution duration into a human-readable form as s, min, hr, or day. Same tier and plural semantics as {@link formatMs}, scaled for inputs that
 * arrive already in seconds rather than milliseconds.
 *
 * @param value           - The duration to convert, in seconds.
 *
 * @returns Returns the value as a human-readable string.
 *
 * @example
 *
 * ```ts
 * formatSeconds(45.84);     // "45.8 s".
 * formatSeconds(45);        // "45 s".
 * formatSeconds(90);        // "1.5 mins".
 * formatSeconds(1800);      // "30 mins".
 * formatSeconds(3600);      // "1 hr".
 * formatSeconds(5400);      // "1.5 hrs".
 * formatSeconds(129600);    // "1.5 days".
 * ```
 *
 * @category Utilities
 */
export function formatSeconds(value: number): string {

  if(value < 60) {

    return formatMagnitude(value) + " s";
  }

  if(value < 3600) {

    return formatCountedUnit(value / 60, "min");
  }

  if(value < 86400) {

    return formatCountedUnit(value / 3600, "hr");
  }

  return formatCountedUnit(value / 86400, "day");
}
