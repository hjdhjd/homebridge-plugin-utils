/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * webUi-featureOptions/followedDefault.fixtures.mjs: The shared case table for a followed default, read by the engine's suite and the settings page's alike.
 */
"use strict";

/* A followed default is answered by one function for the engine and the page alike, and this table is what holds them to it: the engine's suite reads each row
 * through `FeatureOptions.valueList` with `defaultWhenUnset`, the page's suite reads it through the projection's preview of the same row, and each expects the one
 * selection the row names. It is data alone, so neither suite can read it differently from the other.
 *
 * Every dependent is on by default and configured nowhere, which is the state in which the engine and the page each answer its default. The deciding option is
 * what each row varies: unset, stored, emptied, disabled, holding a value its list does not offer, and set at another scope than the one the row reads at.
 */
const QUALITIES = [ { label: "High", value: "high" }, { label: "Medium", value: "medium" }, { label: "Low", value: "low" } ];

export const FOLLOWED_CATEGORIES = [{ description: "Stream Options", name: "Stream" }];

export const FOLLOWED_OPTIONS = {

  Stream: [

    { choices: QUALITIES, default: true, defaultValue: "high", description: "The quality recordings are taken from.", name: "Recorded" },
    { choices: QUALITIES, default: true, defaultFrom: "Recorded", defaultValue: "low", description: "The qualities a buffer keeps.", multiple: true,
      name: "Buffered" },
    { choices: QUALITIES, default: true, defaultValue: "high,low", description: "The qualities a camera offers.", multiple: true, name: "Offered" },
    { choices: QUALITIES, default: true, defaultFrom: "Offered", defaultValue: "medium", description: "The qualities a mirror carries.", multiple: true,
      name: "Mirrored" }
  ]
};

// The device a device-scope row reads at. The page reads it in device-only mode, so no controller stands between the device and the global level.
export const FOLLOWED_DEVICE = "cam1";

// Each row: the configured options, the device the row reads at (absent for the global identity), the dependent it reads, and the selection it answers.
export const FOLLOWED_CASES = [

  { configuredOptions: [], expected: ["high"], name: "a single deciding option nobody configured answers its own default", option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Recorded=medium"], expected: ["medium"], name: "a stored single choice is what the list follows",
    option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Recorded"], expected: ["high"], name: "a bare enable of the deciding option answers its default",
    option: "Stream.Buffered" },
  { configuredOptions: ["Disable.Stream.Recorded"], expected: ["low"], name: "a disabled deciding option selects nothing, so the declared default answers",
    option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Recorded=gone"], expected: ["low"],
    name: "a deciding value the list does not offer selects nothing, so the declared default answers", option: "Stream.Buffered" },
  { configuredOptions: [], expected: [ "high", "low" ], name: "a list nobody configured is followed as its own default", option: "Stream.Mirrored" },
  { configuredOptions: ["Enable.Stream.Offered=low,high"], expected: [ "high", "low" ], name: "a stored list is followed in the order the list declares",
    option: "Stream.Mirrored" },
  { configuredOptions: ["Enable.Stream.Offered="], expected: ["medium"], name: "an emptied deciding list selects nothing, so the declared default answers",
    option: "Stream.Mirrored" },
  { configuredOptions: [ "Enable.Stream.Recorded=low", "Enable.Stream.Recorded.cam1=medium" ], device: FOLLOWED_DEVICE, expected: ["medium"],
    name: "a device follows the deciding option's own entry at that device", option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Recorded=medium"], device: FOLLOWED_DEVICE, expected: ["medium"],
    name: "a device with no entry of its own follows the deciding option's global entry", option: "Stream.Buffered" },
  { configuredOptions: ["Disable.Stream.Recorded.cam1"], device: FOLLOWED_DEVICE, expected: ["low"],
    name: "a deciding option disabled at the device hands the device the declared default", option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Recorded.cam2=low"], device: FOLLOWED_DEVICE, expected: ["high"],
    name: "another device's entry leaves this device on the deciding option's default", option: "Stream.Buffered" },
  { configuredOptions: ["Enable.Stream.Offered.cam1=low"], device: FOLLOWED_DEVICE, expected: ["low"],
    name: "a deciding list stored at the device is what the device follows", option: "Stream.Mirrored" }
];
