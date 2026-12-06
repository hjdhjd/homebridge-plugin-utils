/* Copyright(C) 2017-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * cli/index.test.ts: Unit tests for the CLI module, covering every transform the module exports, the {@link runCli} dispatcher (argument routing, exit codes, the
 * usage banner, and the check mode that reports every target that would change without writing any of them), and the entry-point execution invoked through a
 * symlink (the real bin invocation path that a direct-path test never exercises). Every surface runs against an AsyncDisposable tmpdir scratch root; only the
 * entry-point test forgoes the in-process `captureStderr()` helper, instead spawning the CLI as a real subprocess and reading its stderr pipe directly.
 * No test touches a real install or modifies the working tree.
 */
import * as docChrome from "../docChrome.ts";
import * as webuiLoader from "../webui-loader.ts";
import { FEATURE_OPTIONS_DOC_BEGIN, FEATURE_OPTIONS_DOC_END, renderFeatureOptionsReference } from "../featureOptions-docs.ts";
import { MQTT_PUBLISHED_DOC_BEGIN, MQTT_PUBLISHED_DOC_END, MQTT_SUBSCRIBED_DOC_BEGIN, MQTT_SUBSCRIBED_DOC_END,
  renderMqttTopicsReference } from "../mqtt-topics-docs.ts";
import { USAGE, copyWebUi, prepareChrome, prepareDocs, prepareMqttDocs, prepareUi, runCli } from "./index.ts";
import { cp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makeScratchRoot } from "../testing/index.ts";
import { parseJson } from "../util.ts";
import { spawn } from "node:child_process";
import { spliceJsonStringValue } from "../doc-json.ts";
import { spliceMarkedRegion } from "../doc-markdown.ts";

// The prefix every row's scratch folder is named with, so a folder a killed run leaves behind names this suite.
const SCRATCH_PREFIX = "hbpu-cli-";

/**
 * Populate a tmpdir as a synthetic HBPU source root. Writes a minimal `package.json` and a `dist/ui` tree containing the files the caller names. Each file's
 * content is its own name (so tests can detect mis-copied files by reading them back), which keeps the fixture trivially debuggable without a parallel
 * "expected content" structure the test would otherwise need to maintain.
 *
 * @param args
 * @param args.files   - File paths relative to `dist/ui`. Each path is created with content equal to the path string.
 * @param args.root    - The tmpdir directory to populate as the source root.
 * @param args.version - The version string to write into `package.json`.
 */
async function setupSource({ files, root, version }: { files: readonly string[]; root: string; version: string }): Promise<void> {

  await writeFile(join(root, "package.json"), JSON.stringify({ name: "homebridge-plugin-utils", version }, null, 2));

  await Promise.all(files.map(async (relative) => {

    const absolute = join(root, "dist", "ui", relative);

    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, relative);
  }));
}

/**
 * Compute the content hash `prepare-ui` writes into its manifest, consuming the named `dist/ui` files in the caller's order. Mirrors the CLI's hash-input
 * construction - the relative POSIX path, a null delimiter, the file's bytes, a null delimiter - over the {@link setupSource} convention that each file's content is
 * its own relative path, then truncates to the same 16 hex characters the manifest carries. Taking the order from the caller is what lets a test state the canonical
 * ordering as an expectation and contrast it against a different one.
 *
 * @param order - The `dist/ui`-relative POSIX paths, in the order the hasher consumes them.
 *
 * @returns The truncated hex digest.
 */
function expectedHash(order: readonly string[]): string {

  const hasher = createHash("sha256");

  for(const rel of order) {

    hasher.update(rel);
    hasher.update("\0");
    hasher.update(Buffer.from(rel));
    hasher.update("\0");
  }

  return hasher.digest("hex").slice(0, 16);
}

/**
 * Write the compiled dist modules the `prepare-ui` dispatch reaches through computed dynamic imports for its loader stamp: `dist/webui-loader.js`,
 * `dist/featureOptions-docs.js`, and `dist/doc-markdown.js`, each a thin re-export of the real source through a `file:` URL. This mirrors how the `prepare-docs`
 * dispatch tests supply their renderer, so a `runCli` (or subprocess) `prepare-ui` invocation exercises the genuine dynamic-import path rather than a mock, and
 * hard-fails the same way when these are absent.
 *
 * @param root - The synthetic HBPU source root whose `dist/` receives the re-export modules.
 */
async function writeLoaderDist(root: string): Promise<void> {

  const realLoader = fileURLToPath(new URL("../webui-loader.ts", import.meta.url));
  const realDocs = fileURLToPath(new URL("../featureOptions-docs.ts", import.meta.url));
  const realMarkdown = fileURLToPath(new URL("../doc-markdown.ts", import.meta.url));

  await mkdir(join(root, "dist"), { recursive: true });
  await writeFile(join(root, "dist", "webui-loader.js"), "export * from " + JSON.stringify(pathToFileURL(realLoader).href) + ";\n");
  await writeFile(join(root, "dist", "featureOptions-docs.js"), "export { FEATURE_OPTIONS_DOC_BEGIN, FEATURE_OPTIONS_DOC_END, " +
    "renderFeatureOptionsReference } from " + JSON.stringify(pathToFileURL(realDocs).href) + ";\n");
  await writeFile(join(root, "dist", "doc-markdown.js"), "export { spliceMarkedRegion } from " + JSON.stringify(pathToFileURL(realMarkdown).href) + ";\n");
}

/**
 * Capture writes to a stream-like sink. Returned `stderr` matches the shape {@link runCli} consumes; `chunks` joins the accumulated writes for a final
 * comparison. Per-test instances eliminate cross-test contamination without needing a beforeEach hook.
 *
 * @returns A `{ chunks, stderr }` pair where `chunks()` returns the concatenated captured output and `stderr` is the sink to pass to {@link runCli}.
 */
function captureStderr(): { chunks: () => string; stderr: { write: (chunk: string) => boolean } } {

  const captured: string[] = [];

  return {

    chunks: (): string => captured.join(""),
    stderr: {

      write: (chunk: string): boolean => {

        captured.push(chunk);

        return true;
      }
    }
  };
}

describe("prepareUi", () => {

  test("on a fresh destination creates the hashed-versioned subdir and writes the manifest", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: [ "webUi.mjs", "webUi-featureOptions.mjs", "webUi-featureOptions/state.mjs" ], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    // Read the manifest first to discover the canonical subdir name. This matches how a real plugin's index.html navigates - it never reconstructs the join from
    // version + hash, just trusts what prepare-ui writes. The subdir name's format is verified in a separate test below.
    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string; subdir: string; version: string };

    // The versioned subdir contains the mirrored files at their relative paths; each file's content equals its relative path (per the setupSource convention) so
    // the assertion below verifies both presence and content in one read.
    assert.equal(await readFile(join(dest, manifest.subdir, "webUi.mjs"), "utf8"), "webUi.mjs");
    assert.equal(await readFile(join(dest, manifest.subdir, "webUi-featureOptions.mjs"), "utf8"), "webUi-featureOptions.mjs");
    assert.equal(await readFile(join(dest, manifest.subdir, "webUi-featureOptions", "state.mjs"), "utf8"), "webUi-featureOptions/state.mjs");

    assert.equal(manifest.version, "2.0.0", "manifest carries the human-readable version");
    assert.equal(manifest.subdir, manifest.version + "-" + manifest.hash, "subdir is the version + hash join");
  });

  test("manifest.subdir matches the version-hash format the importmap consumer relies on", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string; subdir: string; version: string };

    // The subdir format is part of the consumer contract - plugins that parse the manifest field rely on the `<semver>-<16hex>` shape. Asserting it here so any
    // future drift surfaces as a test failure before reaching consumers.
    assert.match(manifest.hash, /^[0-9a-f]{16}$/, "hash is the truncated SHA-256 prefix (16 hex chars)");
    assert.match(manifest.subdir, /^2\.0\.0-[0-9a-f]{16}$/, "subdir combines semver + hash with a hyphen");
  });

  test("creates the destination directory when it does not yet exist", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "nested", "deep", "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "1.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { subdir: string };

    assert.equal(await readFile(join(dest, manifest.subdir, "webUi.mjs"), "utf8"), "webUi.mjs");
  });

  test("re-running with unchanged source content produces an identical subdir name and manifest", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: [ "webUi.mjs", "webUi-featureOptions/state.mjs" ], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const firstManifest = await readFile(join(dest, "manifest.json"), "utf8");

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const secondManifest = await readFile(join(dest, "manifest.json"), "utf8");

    // Same content -> same hash -> same subdir -> same manifest bytes. This is the content-determinism property that makes the cache invalidation structural:
    // browsers caching a release-version's URLs stay valid across any number of prepare-ui re-runs against unchanged source.
    assert.equal(firstManifest, secondManifest, "manifest must be byte-identical across runs with unchanged source");
  });

  test("re-running with mutated source content produces a different subdir and sweeps the prior one", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const firstManifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string; subdir: string };

    // The maintainer-iteration case: source changes without a version bump. The hash must change, the subdir name must change, and the prior subdir must be
    // swept so the destination doesn't accumulate stale builds.
    await writeFile(join(sourceRoot, "dist", "ui", "webUi.mjs"), "MODIFIED");
    await writeFile(join(sourceRoot, "dist", "ui", "added.mjs"), "added.mjs");

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const secondManifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string; subdir: string };

    assert.notEqual(secondManifest.hash, firstManifest.hash, "content change must produce a different hash");
    assert.notEqual(secondManifest.subdir, firstManifest.subdir, "content change must produce a different subdir");

    assert.equal(await readFile(join(dest, secondManifest.subdir, "webUi.mjs"), "utf8"), "MODIFIED", "modified file content must propagate");
    assert.equal(await readFile(join(dest, secondManifest.subdir, "added.mjs"), "utf8"), "added.mjs", "newly-added file must appear");

    const entries = await readdir(dest);

    assert.deepEqual(entries.toSorted(), [ secondManifest.subdir, "manifest.json" ].toSorted(), "the prior subdir is swept; only the current build + manifest remain");
  });

  test("writes the manifest through a temp file and a rename, so a failed manifest write leaves the previous manifest and its subdir in place", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });
    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const previous = await readFile(join(dest, "manifest.json"), "utf8");
    const { subdir: previousSubdir } = JSON.parse(previous) as { subdir: string };

    // A directory where the manifest's temp file goes makes the manifest write fail after the new subdir is mirrored and before the sweep runs, the check the copy's
    // order row makes of its own manifest. A manifest written straight to its own name would succeed here instead.
    await writeFile(join(sourceRoot, "dist", "ui", "webUi.mjs"), "MODIFIED");
    await mkdir(join(dest, "manifest.json.tmp"));
    await assert.rejects(prepareUi({ dest, pluginRoot: scratch.path, sourceRoot }));

    const mirrored = (await readdir(dest)).filter((name) => /^2\.0\.0-[0-9a-f]{16}$/.test(name) && (name !== previousSubdir));

    assert.equal(mirrored.length, 1, "the changed source's subdir is mirrored before the manifest is written");
    assert.equal(await readFile(join(dest, "manifest.json"), "utf8"), previous, "the manifest still names the previous subdir when its write fails");
    assert.equal(await readFile(join(dest, previousSubdir, "webUi.mjs"), "utf8"), "webUi.mjs", "the sweep runs only after the manifest names the new subdir");
  });

  test("renaming a source file without content change produces a different hash", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: [ "webUi.mjs", "old-name.mjs" ], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const firstManifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string };

    // Rename: the SAME content lives at a different path. Path inclusion in the hash input means this is detected as a change - which is the correct semantic
    // for a cache-bust scheme, since consumers import by name and a renamed file is a different import target even if the bytes are unchanged.
    await rm(join(sourceRoot, "dist", "ui", "old-name.mjs"));
    await writeFile(join(sourceRoot, "dist", "ui", "new-name.mjs"), "old-name.mjs");

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const secondManifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string };

    assert.notEqual(secondManifest.hash, firstManifest.hash, "rename without content change must still produce a different hash");
  });

  test("hashes every file in relative-POSIX-path order, so the digest does not depend on the host's separator", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });

    /* `ui` and `uiZ` are the sibling pair whose ordering depends on the separator joining them to their children. Read as POSIX paths the tree sorts `ui/a.js` ahead
     * of `uiZ/b.js`, because "/" (0x2F) sorts below "Z" (0x5A); read as Windows paths "\" (0x5C) sorts above "Z", putting `uiZ\b.js` first. The hash input is built
     * from the relative POSIX path on every host, so the expectation below is the digest a Windows run produces as well.
     */
    const files = [ "ui/a.js", "uiZ/b.js" ];

    await setupSource({ files, root: sourceRoot, version: "2.0.0" });
    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { hash: string };

    assert.equal(manifest.hash, expectedHash(files), "the digest must equal the one computed over the relative POSIX ordering");

    // The control for the assertion above: the same two files hashed in the order a native-separator sort yields on Windows. The two digests must differ, which is
    // what shows the expectation tracks the ordering rather than agreeing with any sequence of these files.
    assert.notEqual(manifest.hash, expectedHash([ "uiZ/b.js", "ui/a.js" ]), "hashing the same files in a different order must produce a different digest");
  });

  test("removes stale prior-build subdirs while keeping the current build", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    // Pre-seed the destination with multiple historical builds to verify the sweep targets every prior-shape entry: bare-semver dirs matching the pattern but
    // lacking a hash suffix, hash-suffixed dirs from earlier iterations of the same release version, and pre-release-tagged versions. All three shapes match
    // the VERSION_PATTERN regex and should be removed.
    await mkdir(join(dest, "1.0.0"), { recursive: true });
    await writeFile(join(dest, "1.0.0", "old.mjs"), "v1");
    await mkdir(join(dest, "1.37.0-abc1234567890def0"), { recursive: true });
    await writeFile(join(dest, "1.37.0-abc1234567890def0", "old.mjs"), "v1.37");
    await mkdir(join(dest, "2.0.0-deadbeefcafef00d"), { recursive: true });
    await writeFile(join(dest, "2.0.0-deadbeefcafef00d", "stale.mjs"), "earlier build of the current version");
    await mkdir(join(dest, "2.0.0-rc.1"), { recursive: true });
    await writeFile(join(dest, "2.0.0-rc.1", "old.mjs"), "rc");

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { subdir: string };
    const entries = await readdir(dest);

    // Every prior build is gone; only the current build's subdir + manifest survive at the destination root.
    assert.deepEqual(entries.toSorted(), [ manifest.subdir, "manifest.json" ].toSorted());
  });

  test("preserves non-version-shaped entries in the destination", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    // Plugin author has their own files in the destination: a sibling directory, a markdown file, and a non-semver named directory. None of these should be
    // disturbed by the sweep. This is the discipline that lets prepare-ui coexist with whatever else lives in homebridge-ui/public/lib.
    await mkdir(join(dest, "plugin-assets"), { recursive: true });
    await writeFile(join(dest, "plugin-assets", "logo.svg"), "<svg/>");
    await writeFile(join(dest, "README.md"), "consumer notes");
    await mkdir(join(dest, "i18n"), { recursive: true });
    await writeFile(join(dest, "i18n", "en.json"), "{}");

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    assert.equal(await readFile(join(dest, "plugin-assets", "logo.svg"), "utf8"), "<svg/>", "non-version sibling directory must survive");
    assert.equal(await readFile(join(dest, "README.md"), "utf8"), "consumer notes", "non-version root file must survive");
    assert.equal(await readFile(join(dest, "i18n", "en.json"), "utf8"), "{}", "non-version directory at root must survive");
  });

  test("throws a corrective-action error when the source has not been built", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    // Source root exists but lacks dist/ui. The error message should name the corrective action (npm run build) rather than the operation that failed, because
    // the user's next step matters more than the implementation detail of which stat call returned ENOENT.
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "package.json"), JSON.stringify({ version: "2.0.0" }));

    await assert.rejects(prepareUi({ dest, pluginRoot: scratch.path, sourceRoot }), /HBPU has not been built/);
  });

  test("throws when the source dist/ui path exists but is not a directory", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    // Pathological setup: dist/ui exists as a regular file (perhaps from a botched build). The function must distinguish "directory" from "exists but wrong shape"
    // and surface the latter as a typed error, not silently proceed to fail downstream in the cp call.
    await mkdir(join(sourceRoot, "dist"), { recursive: true });
    await writeFile(join(sourceRoot, "dist", "ui"), "I am not a directory");
    await writeFile(join(sourceRoot, "package.json"), JSON.stringify({ version: "2.0.0" }));

    await assert.rejects(prepareUi({ dest, pluginRoot: scratch.path, sourceRoot }), /is not a directory/);
  });

  test("throws when the source package.json has no version", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(join(sourceRoot, "dist", "ui"), { recursive: true });
    await writeFile(join(sourceRoot, "package.json"), JSON.stringify({ name: "homebridge-plugin-utils" }));

    await assert.rejects(prepareUi({ dest, pluginRoot: scratch.path, sourceRoot }), /no version field/);
  });

  test("manifest is well-formed JSON terminated with a newline", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, pluginRoot: scratch.path, sourceRoot });

    const raw = await readFile(join(dest, "manifest.json"), "utf8");
    const manifest = JSON.parse(raw) as { hash: string; subdir: string; version: string };

    // The trailing-newline discipline is what every modern POSIX text-file producer follows; pretty-printing keeps the file readable for human debugging.
    assert.equal(raw.endsWith("\n"), true, "manifest must end with a trailing newline");
    assert.equal(manifest.version, "2.0.0");
    assert.equal(manifest.subdir, manifest.version + "-" + manifest.hash);
  });
});

describe("prepareUi - webUI loader stamp", () => {

  /* Build a scratch layout for the stamp tests the way a plugin lays its page out: a synthetic HBPU source root beside a plugin root whose `homebridge-ui/public/`
   * holds the `index.html`, the entry module and a sibling page module, with the `lib` destination beside them, so the stamp resolves the page from the
   * destination's parent and the derived libPath is the family-convention `./lib/`. The plugin root carries no `src/webui/` unless a row makes one. The real
   * webui-loader module and the real splice primitive are injected, exercising the genuine parse/render/splice path rather than a mock.
   */
  async function setupStamp(scratchPath: string, indexHtml: string): Promise<{ dest: string; indexPath: string; page: string; pluginRoot: string; sourceRoot: string }> {

    const sourceRoot = join(scratchPath, "source");
    const pluginRoot = join(scratchPath, "plugin");
    const page = join(pluginRoot, "homebridge-ui", "public");
    const dest = join(page, "lib");
    const indexPath = join(page, "index.html");

    await mkdir(sourceRoot, { recursive: true });
    await mkdir(page, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });
    await writeFile(indexPath, indexHtml);
    await writeFile(join(page, "ui.mjs"), "ui.mjs");
    await writeFile(join(page, "protect-config.mjs"), "protect-config.mjs");

    return { dest, indexPath, page, pluginRoot, sourceRoot };
  }

  // The importmap keys a stamped page busts, in the order the loader lists them.
  function bustedKeys(html: string): string[] {

    return [...html.matchAll(/"(\.\/[^"]+)": bust\("\1"\)/g)].map((match) => match[1] ?? "");
  }

  const CONFIG_COMMENT = "<!-- WEBUI LOADER CONFIG {\"entry\":\"./ui.mjs\"} -->";
  const MARKED_INDEX = "<html>\n<body></body>\n" + CONFIG_COMMENT + "\n" + webuiLoader.WEBUI_LOADER_BEGIN + "\n" + webuiLoader.WEBUI_LOADER_END + "\n</html>\n";

  test("no index.html beside the destination is a no-op - the mirror still runs and no index.html is created", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "lib");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    await prepareUi({ dest, loader: webuiLoader, pluginRoot: scratch.path, sourceRoot, splice: spliceMarkedRegion });

    assert.ok(await readFile(join(dest, "manifest.json"), "utf8"), "the mirror still produced its manifest");
    await assert.rejects(async () => readFile(join(scratch.path, "index.html"), "utf8"), { code: "ENOENT" });
  });

  test("an index.html without the loader markers is left byte-untouched", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const plain = "<html>\n<body>no loader region here</body>\n</html>\n";
    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, plain);

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    assert.equal(await readFile(indexPath, "utf8"), plain, "an index.html with no BEGIN marker is not opted in and stays byte-identical");
  });

  test("a marked index.html with a valid config is stamped, and a second run is byte-identical", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    const stamped = await readFile(indexPath, "utf8");

    assert.match(stamped, /<script type="module">/, "the loader block is stamped between the markers");
    assert.match(stamped, /"homebridge-plugin-utils\/": new URL\("\.\/lib\/" \+ manifest\.subdir \+ "\/"/,
      "the importmap prefix uses the mirrored package name and the derived ./lib/ libPath");
    assert.match(stamped, /await import\("\.\/ui\.mjs"\)/, "the entry import is present");
    assert.match(stamped, new RegExp(CONFIG_COMMENT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "the config comment survives outside the marked region");
    assert.deepEqual(bustedKeys(stamped), [ "./protect-config.mjs", "./ui.mjs" ], "the page's own modules are found and busted with no list to declare them");
    assert.ok(!stamped.includes("webui.json"), "a plugin without src/webui/ requests no compiled-module manifest");

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    assert.equal(await readFile(indexPath, "utf8"), stamped, "a second stamp run is byte-identical");
  });

  test("busts every .mjs and .js file under the page folder at any depth, and nothing in the destination, a declaration twin or any other file", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, page, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    // Beside the entry and its sibling: a declaration twin, a module in a nested subfolder, and files no page imports as a module. The destination holds a module at its
    // top level and one in a hashed folder, the shapes the mirror and the compiled copy leave there, and neither may be busted.
    await writeFile(join(page, "protect-config.d.mts"), "export {};");
    await mkdir(join(page, "sub", "deep"), { recursive: true });
    await writeFile(join(page, "sub", "deep", "helper.js"), "helper.js");
    await writeFile(join(page, "sub", "notes.txt"), "notes");
    await writeFile(join(page, "styles.css"), "body {}");
    await mkdir(join(dest, "webui-0123456789abcdef"), { recursive: true });
    await writeFile(join(dest, "webui-0123456789abcdef", "a.js"), "a.js");
    await writeFile(join(dest, "stray.mjs"), "stray.mjs");

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    assert.deepEqual(bustedKeys(await readFile(indexPath, "utf8")), [ "./protect-config.mjs", "./sub/deep/helper.js", "./ui.mjs" ]);
  });

  test("a plugin with src/webui/ is stamped to load its compiled modules from the folder the compiled-module manifest names", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    await mkdir(join(pluginRoot, "src", "webui"), { recursive: true });
    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    const stamped = await readFile(indexPath, "utf8");

    assert.match(stamped, /fetch\("\.\/lib\/webui\.json", \{ cache: "no-store" \}\)/, "the compiled-module manifest is fetched past the HTTP cache");
    assert.match(stamped, /"\.\/lib\/webui\/": new URL\("\.\/lib\/" \+ compiledManifest\.subdir \+ "\/", import\.meta\.url\)\.href,/, "the compiled prefix is mapped");
    assert.deepEqual(bustedKeys(stamped), [ "./protect-config.mjs", "./ui.mjs" ], "the hand-written page modules stay busted");
  });

  test("a plugin with src/webui/ refuses a destination other than homebridge-ui/public/lib, naming it and the copy's folder, and leaves the page as it was", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { indexPath, page, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);
    const elsewhere = join(page, "assets");

    // Without src/webui/ the same destination stamps, so the refusal belongs to the compiled modules the copy can place under lib/ alone.
    await prepareUi({ dest: elsewhere, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });
    await writeFile(indexPath, MARKED_INDEX);
    await mkdir(join(pluginRoot, "src", "webui"), { recursive: true });

    await assert.rejects(async () => prepareUi({ dest: elsewhere, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion }), (error: Error) => {

      assert.ok(error.message.includes("The plugin compiles settings-page modules, and copy-webui places them only under " + join(page, "lib") +
        ", so the destination " + elsewhere + " cannot be stamped to load them"), error.message);

      return true;
    });
    assert.equal(await readFile(indexPath, "utf8"), MARKED_INDEX, "the refused stamp writes nothing");
  });

  test("a file at src/webui is no folder of compiled modules, so the page is stamped without the compiled-module manifest", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    await mkdir(join(pluginRoot, "src"), { recursive: true });
    await writeFile(join(pluginRoot, "src", "webui"), "not a folder");
    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    const stamped = await readFile(indexPath, "utf8");

    assert.match(stamped, /<script type="module">/, "the page is stamped");
    assert.ok(!stamped.includes("webui.json"), "only a directory at src/webui/ makes the page request the compiled-module manifest");
  });

  test("prepare-ui after copy-webui keeps the compiled folder and its manifest and re-stamps the page byte for byte", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    // The order a plugin's scripts run in: the stamp before the build, the build's copy, and the stamp again when the plugin lints.
    await mkdir(join(pluginRoot, "src", "webui"), { recursive: true });
    await writeWebUiBuild({ files: ["a.js"], root: pluginRoot });
    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    const stamped = await readFile(indexPath, "utf8");

    await copyWebUi({ pluginRoot });

    const copied = await filesUnder(dest);

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    assert.equal(await readFile(indexPath, "utf8"), stamped, "the stamp reads source facts alone, so it is the same before the copy and after it");
    assert.deepEqual(await filesUnder(dest), copied, "the mirror's sweep leaves the compiled folder and its manifest where the copy put them");
    assert.ok(copied.includes("webui-" + expectedHash(["a.js"]) + "/a.js") && copied.includes("webui.json"), "and the copy put the folder and its manifest there");
  });

  test("neighboring marked regions in the same html are left byte-identical through the stamp", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const other = "<html>\n" + docChrome.DOCUMENTATION_BEGIN + "\ndocs region content\n" + docChrome.DOCUMENTATION_END + "\n" + CONFIG_COMMENT + "\n" +
      webuiLoader.WEBUI_LOADER_BEGIN + "\n" + webuiLoader.WEBUI_LOADER_END + "\n" + docChrome.PROJECTS_BEGIN + "\nprojects region content\n" + docChrome.PROJECTS_END +
      "\n</html>\n";
    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, other);

    await prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion });

    const result = await readFile(indexPath, "utf8");

    assert.ok(result.includes(docChrome.DOCUMENTATION_BEGIN + "\ndocs region content\n" + docChrome.DOCUMENTATION_END), "the DOCUMENTATION region is byte-identical");
    assert.ok(result.includes(docChrome.PROJECTS_BEGIN + "\nprojects region content\n" + docChrome.PROJECTS_END), "the PROJECTS region is byte-identical");
    assert.match(result, /<script type="module">/, "the loader region was the only region stamped");
  });

  test("duplicated loader markers propagate the splice ambiguity error under the stamp-phase frame", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const dupMarkers = "<html>\n" + CONFIG_COMMENT + "\n" + webuiLoader.WEBUI_LOADER_BEGIN + "\n" + webuiLoader.WEBUI_LOADER_END + "\n" + webuiLoader.WEBUI_LOADER_BEGIN +
      "\n" + webuiLoader.WEBUI_LOADER_END + "\n</html>\n";
    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, dupMarkers);

    await assert.rejects(async () => prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion }),
      /mirror succeeded but stamping the loader[\s\S]*ambiguous/);

    // The failed stamp writes nothing over the original: the marked region still holds no stamped block.
    assert.doesNotMatch(await readFile(indexPath, "utf8"), /<script type="module">/, "a failed stamp leaves the index.html unstamped");
  });

  test("a stamp-phase error ends in one period, whether or not the message it frames ends in one", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, page, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    // A directory where the stamped page's temp file goes fails its write with the file system's own message, which ends in no period, so the frame ends the sentence.
    await mkdir(indexPath + ".tmp");
    await assert.rejects(async () => prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion }), (error: Error) => {

      assert.ok(error.message.includes(indexPath + ".tmp"), error.message);
      assert.match(error.message, /[^.]\.$/, "the frame closes a message that ends in no period");

      return true;
    });

    // The destination refusal is a sentence of its own, ending in the period the frame does not repeat.
    await mkdir(join(pluginRoot, "src", "webui"), { recursive: true });
    await assert.rejects(async () => prepareUi({ dest: join(page, "assets"), loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion }),
      (error: Error) => {

        assert.ok(error.message.includes(" cannot be stamped to load them"), error.message);
        assert.match(error.message, /[^.]\.$/, "the frame adds no period to a message that ends in one");

        return true;
      });
  });

  test("a package.json without a name field fails the stamp with the framed derivation error", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { dest, indexPath, pluginRoot, sourceRoot } = await setupStamp(scratch.path, MARKED_INDEX);

    // The stamp derives the importmap prefix from the package name, so a name-less package.json is a precondition failure the stamp names; the mirror itself needs
    // only the version and completes first.
    await writeFile(join(sourceRoot, "package.json"), JSON.stringify({ version: "2.0.0" }, null, 2));

    await assert.rejects(async () => prepareUi({ dest, loader: webuiLoader, pluginRoot, sourceRoot, splice: spliceMarkedRegion }), /has no name field/);

    assert.equal(await readFile(indexPath, "utf8"), MARKED_INDEX, "the index.html is untouched when the stamp fails its precondition");
  });
});

// The `featureOptions-docs` namespace the transform takes: the two marker constants and the renderer, exactly as the dispatch site hands them over from the compiled
// module. Named once here so every row below injects the same shape rather than respelling it.
const FEATURE_OPTIONS_DOCS = { FEATURE_OPTIONS_DOC_BEGIN, FEATURE_OPTIONS_DOC_END, renderFeatureOptionsReference };

// A minimal well-formed catalog module body: two categories, one of which carries a value option, sufficient to render a non-trivial fragment (including the
// `=<value>` legend) so the splice has substantive content to verify. Held as a module-scope constant rather than inlined as a parameter default so the multi-line
// ESM source stays out of the destructuring signature.
const VALID_CATALOG_BODY = "export const featureOptionCategories = [ { description: \"Audio\", name: \"Audio\" }, { description: \"Recording\", name: \"Nvr\" } ];\n" +
  "export const featureOptions = { Audio: [ { default: true, description: \"Audio support.\", name: \"\" } ], Nvr: [ { default: true, defaultValue: 10, " +
  "description: \"Days of recordings to retain.\", name: \"Recording.Retention\" } ] };\n";

// The two scope-hook export lines an annotated plugin (Protect/Access) would ship alongside its catalog. `describeCategoryScope` contributes a device-scope sentence
// under each category heading; `describeOptionScope` contributes a "<BR>"-prefixed suffix on each option's description cell. Both produce text that does not otherwise
// appear in the rendered fragment, so a test can assert their presence unambiguously, and both echo the entry's name so a test can confirm the hook saw the right
// catalog entry. Kept as standalone export lines so a catalog body can compose exactly the subset (both, neither, or one) each test needs.
const DESCRIBE_CATEGORY_SCOPE_EXPORT = "export const describeCategoryScope = (category) => \"Scope: applies to every \" + category.name + \" device.\";\n";
const DESCRIBE_OPTION_SCOPE_EXPORT = "export const describeOptionScope = (option) => \"<BR>Annotated scope for \" + option.name + \".\";\n";

/**
 * Write a synthetic plugin catalog module into a scratch root as a `.mjs` file (always ESM regardless of any ambient package.json) and return its absolute path.
 * The body is plain ESM with the two named exports {@link prepareDocs} validates and the renderer consumes. Writing real module source - rather than mocking the
 * dynamic import - exercises the genuine `pathToFileURL` + `import()` path the production code takes.
 *
 * @param args
 * @param args.body - The module body text. Defaults to {@link VALID_CATALOG_BODY}, a minimal two-category catalog with one value option.
 * @param args.root - The scratch directory the catalog file is written into.
 *
 * @returns The absolute path to the written catalog module.
 */
async function writeCatalog({ body = VALID_CATALOG_BODY, root }: { body?: string; root: string }): Promise<string> {

  const catalogPath = join(root, "catalog.mjs");

  await writeFile(catalogPath, body);

  return catalogPath;
}

/**
 * Write a synthetic plugin doc carrying the shared begin/end markers wrapped in hand-written prose, and return its absolute path. The prose on either side of the
 * marker pair lets each assertion confirm the splice replaces only the marked region and leaves the surrounding document untouched.
 *
 * @param args
 * @param args.root    - The scratch directory the doc file is written into.
 * @param args.markers - When `false`, the marker pair is omitted so the splice's missing-marker throw can be exercised. Defaults to `true`.
 *
 * @returns The absolute path to the written doc.
 */
async function writeDoc({ markers = true, root }: { markers?: boolean; root: string }): Promise<string> {

  const docPath = join(root, "FeatureOptions.md");
  const region = markers ? (FEATURE_OPTIONS_DOC_BEGIN + "\nstale content to be replaced\n" + FEATURE_OPTIONS_DOC_END) : "no markers here";

  await writeFile(docPath, "# Header\n\nHand-written intro.\n\n" + region + "\n\nHand-written footer.\n");

  return docPath;
}

// The `mqtt-topics-docs` namespace the MQTT transform takes: the four marker constants and the renderer, exactly as the dispatch site hands them over from the
// compiled module.
const MQTT_TOPICS_DOCS = { MQTT_PUBLISHED_DOC_BEGIN, MQTT_PUBLISHED_DOC_END, MQTT_SUBSCRIBED_DOC_BEGIN, MQTT_SUBSCRIBED_DOC_END, renderMqttTopicsReference };

// A minimal well-formed topic catalog module body. The CLI validates the export's SHAPE, not its provenance, so the fixture declares a plain object literal rather
// than building one through `mqttTopicCatalog` - the builder's declaration-time checks belong to the vocabulary's own suite, not to this transform's.
const VALID_MQTT_CATALOG_BODY = "export const mqttTopics = {\n" +
  "  lock: { get: \"`true` requests a publish of the current lock state.\", label: \"lock\", " +
  "publish: \"`true` when locked, `false` when unlocked.\", set: \"`true` to lock, `false` to unlock.\", topic: \"lock\" },\n" +
  "  motion: { label: \"motion\", publish: \"`true` when motion is detected.\", topic: \"motion\" }\n" +
  "};\n";

// The same catalog with a device column attached under the real symbol, which the fixture reaches through the scratch tree's own stub of the built library. Reading
// the symbol from the library rather than spelling a second one is what keeps the fixture and the renderer looking at the same key.
const MQTT_CATALOG_WITH_COLUMN_BODY = "import { MQTT_DEVICE_COLUMN } from \"./mqtt-topics.mjs\";\n\n" +
  "export const mqttTopics = {\n" +
  "  [MQTT_DEVICE_COLUMN]: { heading: \"Device Type\", vocabulary: { hub: \"Hub\" } },\n" +
  "  lock: { devices: [\"hub\"], label: \"lock\", publish: \"`true` when locked, `false` when unlocked.\", topic: \"lock\" }\n" +
  "};\n";

// The same shape with a column that declares no heading, so the renderer's own refusal is what the transform propagates.
const MQTT_CATALOG_BAD_COLUMN_BODY = "import { MQTT_DEVICE_COLUMN } from \"./mqtt-topics.mjs\";\n\n" +
  "export const mqttTopics = {\n" +
  "  [MQTT_DEVICE_COLUMN]: { vocabulary: { hub: \"Hub\" } },\n" +
  "  lock: { devices: [\"hub\"], label: \"lock\", publish: \"`true` when locked.\", topic: \"lock\" }\n" +
  "};\n";

/**
 * Write a synthetic plugin topic-catalog module into a scratch root as a `.mjs` file, beside a stub that re-exports the library's device-column symbol, and return
 * the catalog's absolute path. Writing real module source - rather than mocking the dynamic import - exercises the genuine `pathToFileURL` + `import()` path the
 * production code takes.
 *
 * @param args
 * @param args.body - The module body text. Defaults to {@link VALID_MQTT_CATALOG_BODY}.
 * @param args.root - The scratch directory the catalog file is written into.
 *
 * @returns The absolute path to the written catalog module.
 */
async function writeMqttCatalog({ body = VALID_MQTT_CATALOG_BODY, root }: { body?: string; root: string }): Promise<string> {

  const catalogPath = join(root, "topics.mjs");
  const realTopics = fileURLToPath(new URL("../mqtt-topics.ts", import.meta.url));

  await writeFile(join(root, "mqtt-topics.mjs"), "export { MQTT_DEVICE_COLUMN } from " + JSON.stringify(pathToFileURL(realTopics).href) + ";\n");
  await writeFile(catalogPath, body);

  return catalogPath;
}

/**
 * Write a synthetic plugin MQTT document carrying both marker pairs wrapped in hand-written prose - before the first region, between the two, and after the second -
 * and return its absolute path. The prose is what each assertion reads to confirm the two splices touch only their own regions.
 *
 * @param args
 * @param args.root       - The scratch directory the document is written into.
 * @param args.subscribed - When `false`, the subscribed marker pair is omitted so the second splice's throw can be exercised. Defaults to `true`.
 *
 * @returns The absolute path to the written document.
 */
async function writeMqttDoc({ root, subscribed = true }: { root: string; subscribed?: boolean }): Promise<string> {

  const docPath = join(root, "MQTT.md");
  const subscribedRegion = subscribed ? (MQTT_SUBSCRIBED_DOC_BEGIN + "\nstale subscribed tables\n" + MQTT_SUBSCRIBED_DOC_END) : "no subscribed markers here";

  await writeFile(docPath, "# MQTT\n\nHand-written intro.\n\n### Topics Published\n\n" + MQTT_PUBLISHED_DOC_BEGIN + "\nstale published tables\n" +
    MQTT_PUBLISHED_DOC_END + "\n\nHand-written prose between the sections.\n\n### Topics Subscribed\n\n" + subscribedRegion + "\n\nHand-written footer.\n");

  return docPath;
}

/**
 * Write the compiled dist modules the `prepare-mqtt` dispatch reaches through computed dynamic imports: `dist/mqtt-topics-docs.js`, `dist/doc-markdown.js`, and
 * `dist/mqtt-topics.js`, each a thin re-export of the real source through a `file:` URL.
 *
 * @param sourceRoot - The synthetic HBPU source root whose `dist/` receives the re-export modules.
 */
async function writeMqttDist(sourceRoot: string): Promise<void> {

  const realDocs = fileURLToPath(new URL("../mqtt-topics-docs.ts", import.meta.url));
  const realMarkdown = fileURLToPath(new URL("../doc-markdown.ts", import.meta.url));
  const realTopics = fileURLToPath(new URL("../mqtt-topics.ts", import.meta.url));

  await mkdir(join(sourceRoot, "dist"), { recursive: true });
  await writeFile(join(sourceRoot, "dist", "mqtt-topics-docs.js"), "export * from " + JSON.stringify(pathToFileURL(realDocs).href) + ";\n");
  await writeFile(join(sourceRoot, "dist", "doc-markdown.js"), "export { spliceMarkedRegion } from " + JSON.stringify(pathToFileURL(realMarkdown).href) + ";\n");
  await writeFile(join(sourceRoot, "dist", "mqtt-topics.js"), "export { MQTT_DEVICE_COLUMN } from " + JSON.stringify(pathToFileURL(realTopics).href) + ";\n");
}

describe("prepareDocs", () => {

  test("replaces the marked region with the rendered reference, repeatably, leaving surrounding prose intact", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeCatalog({ root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion });

    const first = await readFile(docPath, "utf8");

    // The hand-written prose on both sides of the marker pair must survive, and the stale placeholder between the markers must be gone, replaced by the rendered
    // tables. We assert against rendered structure (the category index bullets, a per-row anchor, the value-option placeholder) rather than a brittle full-string
    // match, so the test asserts the splice's contract without coupling to the renderer's exact column padding.
    assert.match(first, /# Header/, "the hand-written header must be preserved");
    assert.match(first, /Hand-written footer\./, "the hand-written footer must be preserved");
    assert.equal(first.includes("stale content to be replaced"), false, "the stale marked-region content must be replaced");
    assert.match(first, /\* \[Audio\]\(#audio\): Audio/, "the rendered category index must appear in the marked region");
    assert.match(first, /`Nvr\.Recording\.Retention=<value>`/, "the value option must render with the =<value> placeholder");

    // Re-running against the now-spliced doc must reproduce it byte-for-byte: the renderer is a pure projection of the unchanged catalog and the splice is
    // repeatable, so a second pass is a no-op. This is the property the plugin's build-docs script relies on to stay diff-free across rebuilds.
    await prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion });

    const second = await readFile(docPath, "utf8");

    assert.equal(second, first, "a second prepareDocs pass against unchanged input must leave the doc byte-identical");
  });

  test("throws naming the module when the catalog lacks featureOptionCategories", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The catalog exports featureOptions but not featureOptionCategories; the validation must reject it with a diagnostic that names the offending module and the
    // missing export, rather than letting a downstream undefined reach the renderer.
    const catalogModulePath = await writeCatalog({ body: "export const featureOptions = {};\n", root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /does not export a `featureOptionCategories` array/);
  });

  test("throws when featureOptionCategories is not an array", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The export exists but is the wrong shape (an object, not an array). Array.isArray is what decides, so a non-array value is rejected the same way an absent
    // one is - the renderer never sees a mis-typed categories list.
    const catalogModulePath = await writeCatalog({ body: "export const featureOptionCategories = {}; export const featureOptions = {};\n", root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /does not export a `featureOptionCategories` array/);
  });

  test("throws when featureOptions is absent or not a non-null object", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // featureOptionCategories is well-formed but featureOptions is null - the object guard must reject a null as firmly as a missing export, since `typeof null` is
    // "object" and a naive typeof check would let it through to fail obscurely downstream.
    const catalogModulePath = await writeCatalog({ body: "export const featureOptionCategories = []; export const featureOptions = null;\n", root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /does not export a `featureOptions` object/);
  });

  test("propagates the splice's throw when the doc lacks the marker pair", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The catalog is valid but the doc has no markers; prepareDocs lets the splice's own framed error propagate unchanged rather than swallowing or rewrapping it,
    // so the dispatch site can frame every failure uniformly.
    const catalogModulePath = await writeCatalog({ root: scratch.path });
    const docPath = await writeDoc({ markers: false, root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /begin marker not found/);
  });

  test("forwards both optional scope hooks so their contributions land in the rendered doc", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // A catalog that exports both scope hooks in addition to the required arrays. prepareDocs must read them off the same dynamic-imported namespace, validate them as
    // functions, and forward them to the renderer, which threads each into its output - the category hook as a device-scope line under the heading, the option hook as
    // a "<BR>"-prefixed suffix on the description cell. We assert against the exact strings the hooks emit (including the entry name they echo) so the test proves both
    // that the hooks were forwarded and that the renderer invoked them with the right catalog entry.
    const catalogModulePath = await writeCatalog({ body: VALID_CATALOG_BODY + DESCRIBE_CATEGORY_SCOPE_EXPORT + DESCRIBE_OPTION_SCOPE_EXPORT, root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion });

    const doc = await readFile(docPath, "utf8");

    assert.match(doc, /Scope: applies to every Audio device\./, "the category scope hook's device-scope line must appear under the Audio heading");
    assert.match(doc, /Scope: applies to every Nvr device\./, "the category scope hook must be invoked per category, echoing each category's name");
    assert.match(doc, /<BR>Annotated scope for Recording\.Retention\./, "the option scope hook's suffix must be appended to the option's description cell");
  });

  test("renders byte-identically to the no-hooks path when the catalog exports neither hook (the ratgdo path)", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The no-regression guarantee for the zero-hook plugin: a catalog exporting neither hook must produce exactly the document a hooks-unaware catalog always has. We
    // splice the same catalog into two separate docs - one through the plain no-hooks body, one through that same body re-read - and require byte equality, which asserts
    // that the new hook-pickup code adds nothing to the output when both hooks are absent. The hook-contribution strings from the present-hooks test must also be
    // wholly absent, since neither hook was exported.
    const catalogModulePath = await writeCatalog({ body: VALID_CATALOG_BODY, root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion });

    const noHooksDoc = await readFile(docPath, "utf8");

    // Independently render the same catalog directly through the renderer with NO hook arguments at all - the literal pre-change call shape - and splice it into a
    // fresh copy of the same doc. Byte equality between this and the prepareDocs output proves prepareDocs's forwarding of two `undefined` hooks is inert: passing the
    // absent hooks through is indistinguishable from never passing them, so the ratgdo output is unchanged.
    const reference = renderFeatureOptionsReference({

      categories: [ { description: "Audio", name: "Audio" }, { description: "Recording", name: "Nvr" } ],
      options: { Audio: [{ default: true, description: "Audio support.", name: "" }],
        Nvr: [{ default: true, defaultValue: 10, description: "Days of recordings to retain.", name: "Recording.Retention" }] }
    });
    const baselineSource = "# Header\n\nHand-written intro.\n\n" + FEATURE_OPTIONS_DOC_BEGIN + "\nstale content to be replaced\n" + FEATURE_OPTIONS_DOC_END +
      "\n\nHand-written footer.\n";
    const baselineDoc = spliceMarkedRegion(baselineSource, reference, { beginMarker: FEATURE_OPTIONS_DOC_BEGIN, endMarker: FEATURE_OPTIONS_DOC_END });

    assert.equal(noHooksDoc, baselineDoc, "a catalog exporting neither hook must render byte-identically to the no-hook-argument render path");
    assert.equal(noHooksDoc.includes("<BR>"), false, "no option scope suffix may appear when the catalog exports no describeOptionScope");
    assert.equal(noHooksDoc.includes("Scope: applies to"), false, "no category scope line may appear when the catalog exports no describeCategoryScope");
  });

  test("throws naming the module when describeOptionScope is present but not a function", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The catalog's required arrays are well-formed, but describeOptionScope is exported as a non-callable value. The independent per-hook guard must reject it with a
    // diagnostic that names the offending module and export, exactly as the required-export guards do, rather than letting a non-function reach the renderer's optional
    // call site (where `value?.(...)` would throw an opaque "is not a function" deep in the traversal).
    const catalogModulePath = await writeCatalog({ body: VALID_CATALOG_BODY + "export const describeOptionScope = 42;\n", root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /exports a non-function `describeOptionScope`/);
  });

  test("throws naming the module when describeCategoryScope is present but not a function", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The symmetric case for the category hook: a present-but-non-function describeCategoryScope is rejected by its own independent guard with a framed diagnostic, so
    // neither hook can slip a mis-typed value through to the renderer.
    const catalogModulePath = await writeCatalog({ body: VALID_CATALOG_BODY + "export const describeCategoryScope = \"not a function\";\n", root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await assert.rejects(prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion }),
      /exports a non-function `describeCategoryScope`/);
  });

  test("applies a single exported hook and omits the other cleanly", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The asymmetric case: a catalog that exports only describeOptionScope. The validated-independently contract means the present hook is forwarded and applied while
    // the absent one stays `undefined` and contributes nothing - no stray "undefined" literal, no empty line. We assert the option suffix appears AND that no category
    // scope line was emitted, proving the two hooks are wired through independently rather than all-or-nothing.
    const catalogModulePath = await writeCatalog({ body: VALID_CATALOG_BODY + DESCRIBE_OPTION_SCOPE_EXPORT, root: scratch.path });
    const docPath = await writeDoc({ root: scratch.path });

    await prepareDocs({ catalogModulePath, docPath, docs: FEATURE_OPTIONS_DOCS, splice: spliceMarkedRegion });

    const doc = await readFile(docPath, "utf8");

    assert.match(doc, /<BR>Annotated scope for Recording\.Retention\./, "the single exported option hook must be applied");
    assert.equal(doc.includes("Scope: applies to"), false, "the unexported category hook must be omitted cleanly, contributing no line");
  });
});

describe("prepareMqttDocs", () => {

  test("replaces both marked regions and leaves the prose before, between, and after untouched", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });

    await prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion });

    const doc = await readFile(docPath, "utf8");

    assert.ok(doc.startsWith("# MQTT\n\nHand-written intro.\n"), "the prose ahead of the first region survives");
    assert.ok(doc.includes("\nHand-written prose between the sections.\n"), "the prose between the two regions survives");
    assert.ok(doc.endsWith("\nHand-written footer.\n"), "the prose after the second region survives");
    assert.equal(doc.includes("stale published tables"), false, "the published region is regenerated");
    assert.equal(doc.includes("stale subscribed tables"), false, "the subscribed region is regenerated");
    assert.match(doc, /\| `lock`\s+\| `true` when locked/, "the published table carries the entry's own message text");
    assert.match(doc, /\| `lock\/set`\s+\| `true` to lock/, "the subscribed table carries the set child and its message text");
  });

  test("is repeatable, reproducing an already generated document byte for byte", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });

    await prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion });

    const once = await readFile(docPath, "utf8");

    await prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion });

    assert.equal(await readFile(docPath, "utf8"), once, "a second run over a generated document changes nothing");
  });

  test("throws naming the module when it exports no mqttTopics", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ body: "export const somethingElse = {};\n", root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });

    await assert.rejects(prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion }),
      /does not export an `mqttTopics` object/);
  });

  test("throws naming the module when mqttTopics is not an object", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ body: "export const mqttTopics = null;\n", root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });

    await assert.rejects(prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion }),
      /does not export an `mqttTopics` object/);
  });

  test("renders the device column for a catalog that attaches one under the symbol", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ body: MQTT_CATALOG_WITH_COLUMN_BODY, root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });

    await prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion });

    const doc = await readFile(docPath, "utf8");

    assert.match(doc, /\| Topic\s+\| Device Type\s+\| Message Published/, "the column's heading takes the second column");
    assert.match(doc, /\| `lock`\s+\| Hub\s+\| `true` when locked/, "the entry's device label fills its cell");
  });

  test("propagates the renderer's refusal and leaves the document byte-identical", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ body: MQTT_CATALOG_BAD_COLUMN_BODY, root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path });
    const before = await readFile(docPath, "utf8");

    await assert.rejects(prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion }),
      /renderMqttTopicsReference: the catalog's device column declares no heading text/);
    assert.equal(await readFile(docPath, "utf8"), before, "a refused render writes nothing");
  });

  test("propagates the splice's refusal for a missing subscribed pair, leaving the document byte-identical", async () => {

    // Both regions are spliced against the in-memory copy before anything is written, so a document that carries the published pair and not the subscribed one is
    // left exactly as it was rather than half generated.
    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const catalogModulePath = await writeMqttCatalog({ root: scratch.path });
    const docPath = await writeMqttDoc({ root: scratch.path, subscribed: false });
    const before = await readFile(docPath, "utf8");

    await assert.rejects(prepareMqttDocs({ catalogModulePath, docPath, docs: MQTT_TOPICS_DOCS, splice: spliceMarkedRegion }), /begin marker not found/);
    assert.equal(await readFile(docPath, "utf8"), before, "the published splice never reaches the file when the subscribed one fails");
    assert.ok(before.includes("stale published tables"), "and the stale published region is still exactly where it was");
  });
});

describe("runCli", () => {

  test("with no arguments writes the usage banner and exits 0", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: [], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 0);
    assert.equal(capture.chunks(), USAGE);
  });

  test("with an unknown command writes the usage banner and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: ["nonsense"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.equal(capture.chunks(), USAGE);
  });

  test("the README's usage block is the banner, verbatim", async () => {

    /* The README shows the banner as a fenced block, which is a hand copy of the constant this module exports. Holding that block to USAGE is what keeps the
     * documented command list from aging behind the bin's own: a verb added to the constant reddens this row until the README carries it too.
     */
    const readme = await readFile(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
    const lines = readme.split("\n");
    const opening = lines.indexOf("Usage: homebridge-plugin-utils <command> [options]");

    assert.ok(opening > 0, "the README must show the usage banner");
    assert.equal(lines[opening - 1], "```", "and the banner must open a fenced block");

    const closing = lines.indexOf("```", opening);

    assert.ok(closing > opening, "the fenced block must be closed");
    assert.equal(lines.slice(opening, closing).join("\n") + "\n", USAGE, "the README's usage block must be the banner, verbatim");
  });

  test("the banner and the README each say copy-webui places its copy in a content-hashed folder under homebridge-ui/public/lib", async () => {

    const readme = await readFile(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");
    const copyLine = (text: string): string | undefined => text.split("\n").find((line) => line.startsWith("  copy-webui "));
    const surfaces: readonly (readonly [ string, string ])[] = [ [ "banner", USAGE ], [ "README", readme ] ];

    for(const [ label, text ] of surfaces) {

      assert.ok(copyLine(text)?.endsWith("from dist/webui into a content-hashed folder under homebridge-ui/public/lib."), "the " + label + "'s copy-webui line");
    }
  });

  test("prepare-ui without a destination argument writes a misuse message and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: ["prepare-ui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /missing required destination argument/);
  });

  test("prepare-ui dispatches to the function and exits 0 on success", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    // The prepare-ui dispatch reaches HBPU's loader renderer and the splice primitive through computed dynamic imports of its built dist; supply them the same way the
    // prepare-docs dispatch tests supply their renderer. No index.html beside the destination means the stamp itself is a no-op, so this asserts the dispatch + mirror.
    await writeLoaderDist(sourceRoot);

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-ui", dest ], cwd: sourceRoot, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0);
    assert.equal(capture.chunks(), "", "successful dispatch must not write to stderr");

    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { subdir: string };

    assert.equal(await readFile(join(dest, manifest.subdir, "webUi.mjs"), "utf8"), "webUi.mjs");
  });

  test("prepare-ui resolves a relative destination against its working directory, the plugin root its stamp reads", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const pluginRoot = join(scratch.path, "plugin");
    const page = join(pluginRoot, "homebridge-ui", "public");

    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });
    await writeLoaderDist(sourceRoot);
    await mkdir(join(pluginRoot, "src", "webui"), { recursive: true });
    await mkdir(page, { recursive: true });
    await writeFile(join(page, "index.html"), "<!-- WEBUI LOADER CONFIG {\"entry\":\"./ui.mjs\"} -->\n" + webuiLoader.WEBUI_LOADER_BEGIN + "\n" +
      webuiLoader.WEBUI_LOADER_END + "\n");

    // The working directory is the plugin root, as a plugin's build script runs the verb, and the test process's own directory is elsewhere: a destination resolved
    // against the process would land outside the plugin, and a stamp reading another directory as the plugin root would miss the plugin's src/webui/.
    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-ui", "homebridge-ui/public/lib" ], cwd: pluginRoot, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0, capture.chunks());

    const manifest = JSON.parse(await readFile(join(page, "lib", "manifest.json"), "utf8")) as { subdir: string };

    assert.equal(await readFile(join(page, "lib", manifest.subdir, "webUi.mjs"), "utf8"), "webUi.mjs", "the mirror lands under the working directory");
    assert.match(await readFile(join(page, "index.html"), "utf8"), /fetch\("\.\/lib\/webui\.json"/, "the stamp read src/webui/ under the working directory");
  });

  test("prepare-ui surfaces the function's error message and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    // The loader dist is present so the dispatch's computed imports succeed and control reaches prepareUi, but the source has no dist/ui - prepareUi throws with the
    // corrective-action message, and the dispatcher should surface it on stderr rather than letting the rejection escape unhandled.
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "package.json"), JSON.stringify({ version: "2.0.0" }));
    await writeLoaderDist(sourceRoot);

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-ui", dest ], cwd: sourceRoot, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /HBPU has not been built/);
  });

  test("prepare-ui frames a not-built HBPU when the loader modules are absent from sourceRoot", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const dest = join(scratch.path, "dest");

    // The source has a dist/ui to mirror but no dist/webui-loader.js, so the dispatch's computed import of the loader renderer fails. The dispatcher must catch that and
    // frame it as the actionable "HBPU has not been built" condition rather than silently skipping a wanted stamp - the same hard-fail prepare-docs applies to its
    // absent renderer, and the reason a dist complete enough to mirror dist/ui yet missing the loader is treated as a build inconsistency.
    await mkdir(sourceRoot, { recursive: true });
    await setupSource({ files: ["webUi.mjs"], root: sourceRoot, version: "2.0.0" });

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-ui", dest ], cwd: sourceRoot, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /HBPU has not been built:.*webui-loader\.js/);
  });

  test("prepare-docs without a catalog-module argument writes a misuse message and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: ["prepare-docs"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /missing required catalog-module argument/);
  });

  test("prepare-docs frames a not-built HBPU when the renderer module is absent from sourceRoot", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The sourceRoot tmpdir has neither dist/featureOptions-docs.js nor dist/doc-markdown.js, so the dynamic imports fail. The dispatcher must catch that failure and
    // frame it as the actionable "HBPU has not been built" condition, distinct from a render/splice failure - and it must do so without ever reaching prepareDocs (a
    // catalog argument is supplied here precisely so the only thing that can fail is the module import). This exercises the not-built branch with no built dist.
    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-docs", "dist/options.js" ], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /HBPU has not been built:.*featureOptions-docs\.js.*doc-markdown\.js is missing/);
  });

  test("prepare-docs dispatches to prepareDocs, regenerates the doc, and exits 0 on success", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    // Build a synthetic HBPU sourceRoot whose dist/featureOptions-docs.js re-exports the REAL renderer and splice from this repo's source. This exercises the full
    // dispatch path - the renderer dynamic import, the prepareDocs call, and the success return - with a self-contained sourceRoot, so the test stays independent of
    // whether dist/ has been built. The re-export resolves the source by its absolute file URL, the same indirection the production dynamic import uses.
    const realDocsModule = fileURLToPath(new URL("../featureOptions-docs.ts", import.meta.url));
    const realMarkdownModule = fileURLToPath(new URL("../doc-markdown.ts", import.meta.url));

    await mkdir(join(sourceRoot, "dist"), { recursive: true });
    await writeFile(join(sourceRoot, "dist", "featureOptions-docs.js"), "export { FEATURE_OPTIONS_DOC_BEGIN, FEATURE_OPTIONS_DOC_END, " +
      "renderFeatureOptionsReference } from " + JSON.stringify(pathToFileURL(realDocsModule).href) + ";\n");
    await writeFile(join(sourceRoot, "dist", "doc-markdown.js"), "export { spliceMarkedRegion } from " +
      JSON.stringify(pathToFileURL(realMarkdownModule).href) + ";\n");

    // The plugin side: a compiled catalog module and a doc carrying the marker pair, both addressed by paths relative to the injected cwd to prove the dispatcher
    // resolves its arguments against cwd rather than the process working directory.
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeFile(join(cwd, "dist", "options.js"), VALID_CATALOG_BODY);
    await writeFile(join(cwd, "docs", "FeatureOptions.md"), "# Plugin\n\n" + FEATURE_OPTIONS_DOC_BEGIN + "\nstale\n" + FEATURE_OPTIONS_DOC_END + "\n");

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-docs", "dist/options.js" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0);
    assert.equal(capture.chunks(), "", "successful dispatch must not write to stderr");

    const doc = await readFile(join(cwd, "docs", "FeatureOptions.md"), "utf8");

    assert.equal(doc.includes("stale"), false, "the stale marked-region content must be replaced");
    assert.match(doc, /`Nvr\.Recording\.Retention=<value>`/, "the rendered reference must land in the default docs/FeatureOptions.md");
  });

  test("prepare-docs honors --doc to target a non-default reference path, and surfaces prepareDocs errors as exit 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");
    const realDocsModule = fileURLToPath(new URL("../featureOptions-docs.ts", import.meta.url));
    const realMarkdownModule = fileURLToPath(new URL("../doc-markdown.ts", import.meta.url));

    await mkdir(join(sourceRoot, "dist"), { recursive: true });
    await writeFile(join(sourceRoot, "dist", "featureOptions-docs.js"), "export { FEATURE_OPTIONS_DOC_BEGIN, FEATURE_OPTIONS_DOC_END, " +
      "renderFeatureOptionsReference } from " + JSON.stringify(pathToFileURL(realDocsModule).href) + ";\n");
    await writeFile(join(sourceRoot, "dist", "doc-markdown.js"), "export { spliceMarkedRegion } from " +
      JSON.stringify(pathToFileURL(realMarkdownModule).href) + ";\n");

    // The doc lives at a non-default path and is referenced through --doc; it deliberately lacks the marker pair so prepareDocs's splice throws. The dispatcher must
    // both honor the --doc override (resolving it against cwd) and surface the propagated splice error as a framed stderr line with exit 1 - covering the prepareDocs
    // failure branch that the renderer-missing test cannot reach.
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "reference"), { recursive: true });
    await writeFile(join(cwd, "dist", "options.js"), VALID_CATALOG_BODY);
    await writeFile(join(cwd, "reference", "Options.md"), "no markers in this file");

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-docs", "dist/options.js", "--doc", "reference/Options.md" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /homebridge-plugin-utils prepare-docs: /, "the prepareDocs failure must be framed under the subcommand prefix");
    assert.match(capture.chunks(), /begin marker not found/, "the propagated splice error must be surfaced verbatim");
  });

  test("prepare-mqtt without a catalog-module argument writes a misuse message and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: ["prepare-mqtt"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils prepare-mqtt: missing required catalog-module argument.\n");
  });

  test("prepare-mqtt against an unbuilt HBPU frames the failure naming both compiled files and exits 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // The sourceRoot tmpdir has neither dist/mqtt-topics-docs.js nor dist/doc-markdown.js, so the dynamic imports fail. A catalog argument is supplied precisely so
    // the only thing that can fail is the module import, which the dispatcher frames as the actionable not-built condition.
    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-mqtt", "dist/topics.js" ], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /HBPU has not been built:.*mqtt-topics-docs\.js.*doc-markdown\.js is missing/);
  });

  test("prepare-mqtt dispatches to prepareMqttDocs, regenerates the default document, and exits 0 on success", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    await writeMqttDist(sourceRoot);

    // The plugin side: a compiled catalog module and a document carrying both marker pairs, both addressed by paths relative to the injected cwd to prove the
    // dispatcher resolves its arguments against cwd rather than the process working directory.
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeMqttCatalog({ root: join(cwd, "dist") });
    await writeMqttDoc({ root: join(cwd, "docs") });

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-mqtt", "dist/topics.mjs" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0);
    assert.equal(capture.chunks(), "", "successful dispatch must not write to stderr");

    const doc = await readFile(join(cwd, "docs", "MQTT.md"), "utf8");

    assert.equal(doc.includes("stale published tables"), false, "the stale published region must be replaced");
    assert.equal(doc.includes("stale subscribed tables"), false, "the stale subscribed region must be replaced");
    assert.match(doc, /\| `lock\/get`\s+\| `true` requests a publish/, "the rendered tables must land in the default docs/MQTT.md");
  });

  test("prepare-mqtt honors --doc to target another path, and surfaces prepareMqttDocs errors as exit 1", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    await writeMqttDist(sourceRoot);
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "reference"), { recursive: true });
    await writeMqttCatalog({ root: join(cwd, "dist") });

    // The --doc target carries neither marker pair, so the first splice throws. The dispatcher has to honor the override (resolving it against cwd) and surface the
    // propagated error as a framed stderr line with exit 1.
    await writeFile(join(cwd, "reference", "Topics.md"), "no markers in this file");

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-mqtt", "dist/topics.mjs", "--doc", "reference/Topics.md" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /homebridge-plugin-utils prepare-mqtt: /, "the prepareMqttDocs failure must be framed under the subcommand prefix");
    assert.match(capture.chunks(), /begin marker not found/, "the propagated splice error must be surfaced verbatim");
  });

  test("prepare-mqtt renders the device column when the plugin's catalog attaches one", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    await writeMqttDist(sourceRoot);
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeMqttCatalog({ body: MQTT_CATALOG_WITH_COLUMN_BODY, root: join(cwd, "dist") });
    await writeMqttDoc({ root: join(cwd, "docs") });

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-mqtt", "dist/topics.mjs" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0);
    assert.match(await readFile(join(cwd, "docs", "MQTT.md"), "utf8"), /\| Topic\s+\| Device Type\s+\| Message Published/,
      "the column travels inside the catalog under its symbol and needs no second export");
  });
});

/**
 * Populate a tmpdir as a synthetic plugin root whose build has emitted the named files under `dist/webui`. Each file's content is its own relative path, the
 * convention {@link setupSource} follows, so a test detects a mis-copied file by reading it back.
 *
 * @param args
 * @param args.files - File paths relative to `dist/webui`.
 * @param args.root  - The tmpdir directory to populate as the plugin root.
 */
async function writeWebUiBuild({ files, root }: { files: readonly string[]; root: string }): Promise<void> {

  await Promise.all(files.map(async (path) => {

    const absolute = join(root, "dist", "webui", path);

    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, path);
  }));
}

/**
 * List every file under a directory by its POSIX path relative to that directory, sorted, so a row asserts the whole of what a run left there rather than only
 * the files it expects.
 *
 * @param root - The directory to list.
 *
 * @returns The relative paths, sorted.
 */
async function filesUnder(root: string): Promise<string[]> {

  const entries = await readdir(root, { recursive: true, withFileTypes: true });

  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/")).toSorted();
}

describe("runCli - copy-webui", () => {

  // The compiled-module manifest a run left under `lib/`, read the way the loader reads it.
  async function compiledManifest(lib: string): Promise<{ hash: string; subdir: string }> {

    return JSON.parse(await readFile(join(lib, "webui.json"), "utf8")) as { hash: string; subdir: string };
  }

  test("copies every compiled module under dist/webui into a folder named for their digest, path for path, beside a manifest naming it", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");

    await writeWebUiBuild({ files: [ "a.js", "a.js.map", "a.d.ts", "sub/b.js" ], root: scratch.path });

    const capture = captureStderr();
    const code = await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    // The folder sits beside lib/webui/, never inside it, and its name is the digest prepare-ui names its own folder by, taken over the modules alone: the
    // declarations and maps stay behind.
    const hash = expectedHash([ "a.js", "sub/b.js" ]);

    assert.equal(code, 0);
    assert.equal(capture.chunks(), "", "a successful copy must not write to stderr");
    assert.deepEqual(await filesUnder(lib), [ "webui-" + hash + "/a.js", "webui-" + hash + "/sub/b.js", "webui.json" ]);
    assert.equal(await readFile(join(lib, "webui-" + hash, "a.js"), "utf8"), "a.js");
    assert.equal(await readFile(join(lib, "webui-" + hash, "sub", "b.js"), "utf8"), "sub/b.js");
    assert.equal(await readFile(join(lib, "webui.json"), "utf8"), JSON.stringify({ hash, subdir: "webui-" + hash }, null, 2) + "\n",
      "the manifest names the folder, pretty-printed and ending in a newline as prepare-ui's does");
  });

  test("a re-run over unchanged modules writes the same folder in place and the same manifest", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");

    await writeWebUiBuild({ files: ["a.js"], root: scratch.path });
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);

    const manifest = await readFile(join(lib, "webui.json"), "utf8");
    const { subdir } = await compiledManifest(lib);

    // A file the copy never wrote, planted in the current folder: it survives the re-run only because the folder is written over rather than cleared first, which is
    // what keeps a page loading during the run from finding a module missing.
    await writeFile(join(lib, subdir, "planted.txt"), "planted");
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.equal(await readFile(join(lib, "webui.json"), "utf8"), manifest);
    assert.deepEqual(await filesUnder(lib), [ subdir + "/a.js", subdir + "/planted.txt", "webui.json" ]);
  });

  test("a re-run over a folder that already holds exactly its modules writes none of them, so each keeps its modification time", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");

    await writeWebUiBuild({ files: [ "a.js", "sub/b.js" ], root: scratch.path });
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);

    const manifest = await readFile(join(lib, "webui.json"), "utf8");
    const { subdir } = await compiledManifest(lib);
    const modules = [ join(lib, subdir, "a.js"), join(lib, subdir, "sub", "b.js") ];
    const dated = new Date("2020-01-01T00:00:00.000Z");

    // Each module is dated well before the re-run, so a write of any of them, even one putting back the same bytes, would move its modification time to the present.
    await Promise.all(modules.map(async (path) => utimes(path, dated, dated)));
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.deepEqual(await Promise.all(modules.map(async (path) => (await stat(path)).mtimeMs)), modules.map(() => dated.getTime()),
      "a module the folder already holds is never written again");
    assert.equal(await readFile(join(lib, "webui.json"), "utf8"), manifest, "the manifest still names the folder");
    assert.deepEqual(await filesUnder(lib), [ subdir + "/a.js", subdir + "/sub/b.js", "webui.json" ]);
  });

  test("a folder under the current name that holds less than its modules, as an interrupted run leaves it, is written whole", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");
    const subdir = "webui-" + expectedHash([ "a.js", "sub/b.js" ]);

    // A run cut short partway through writing: the folder named for the modules exists, one module holds only the start of its text and the other was never
    // written. The folder's own digest is not its name, so the run writes it rather than taking it as complete.
    await writeWebUiBuild({ files: [ "a.js", "sub/b.js" ], root: scratch.path });
    await mkdir(join(lib, subdir), { recursive: true });
    await writeFile(join(lib, subdir, "a.js"), "a");

    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.equal(await readFile(join(lib, subdir, "a.js"), "utf8"), "a.js", "the short module is written whole");
    assert.deepEqual(await filesUnder(lib), [ subdir + "/a.js", subdir + "/sub/b.js", "webui.json" ]);
  });

  test("writes the modules, then the manifest, then sweeps, so a failed manifest write leaves the previous manifest and its folder in place", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");

    await writeWebUiBuild({ files: ["a.js"], root: scratch.path });
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);

    const previous = await readFile(join(lib, "webui.json"), "utf8");
    const { subdir: previousSubdir } = await compiledManifest(lib);

    // A directory where the manifest's temp file goes makes the manifest write fail after the modules are written and before the sweep runs, so what the failed run
    // leaves shows the order: the new folder complete, the previous manifest still naming the previous folder, and that folder still there for a page loading it.
    await writeFile(join(scratch.path, "dist", "webui", "a.js"), "changed");
    await mkdir(join(lib, "webui.json.tmp"));
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 1);

    const written = (await readdir(lib)).filter((name) => /^webui-[0-9a-f]{16}$/.test(name) && (name !== previousSubdir));

    assert.equal(written.length, 1, "the changed module's folder is written before the manifest");
    assert.equal(await readFile(join(lib, written[0] ?? "", "a.js"), "utf8"), "changed", "and it holds the changed module");
    assert.equal(await readFile(join(lib, "webui.json"), "utf8"), previous, "the manifest still names the previous folder when its write fails");
    assert.equal(await readFile(join(lib, previousSubdir, "a.js"), "utf8"), "a.js", "the sweep runs only after the manifest names the new folder");

    // Once the manifest can be written, the next run completes: the manifest names the new folder and the previous one goes.
    await rm(join(lib, "webui.json.tmp"), { recursive: true });
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.equal((await compiledManifest(lib)).subdir, written[0]);
    assert.deepEqual(await filesUnder(lib), [ (written[0] ?? "") + "/a.js", "webui.json" ]);
  });

  test("copies each module without the source-map comment TypeScript ends it with, and leaves the same text anywhere else in a module as it is", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const build = join(scratch.path, "dist", "webui");
    const lib = join(scratch.path, "homebridge-ui", "public", "lib");
    const body = "export function a() {\n\n  return 1;\n}\n";

    // The first module ends as TypeScript leaves it, the comment alone on the final line with no newline after it. The second carries the same text mid-line, on a
    // line of its own with code after it, and inside a string on its final line, none of which is the comment the copy leaves out. The third ends in the comment
    // followed by a newline, which the copy leaves out with it.
    const quoted = "// TypeScript ends a module with //# sourceMappingURL= and the map's name.\n//# sourceMappingURL=b.js.map\n" +
      "export const comment = \"//# sourceMappingURL=b.js.map\";\n";

    await mkdir(build, { recursive: true });
    await writeFile(join(build, "a.js"), body + "//# sourceMappingURL=a.js.map");
    await writeFile(join(build, "b.js"), quoted);
    await writeFile(join(build, "c.js"), body + "//# sourceMappingURL=c.js.map\n");

    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);

    const { subdir } = await compiledManifest(lib);

    assert.equal(await readFile(join(lib, subdir, "a.js"), "utf8"), body, "the comment's line goes, and every byte before it stays, the newline above it included");
    assert.equal(await readFile(join(lib, subdir, "b.js"), "utf8"), quoted, "the same text anywhere but a final line of its own is the module's and copies unchanged");
    assert.equal(await readFile(join(lib, subdir, "c.js"), "utf8"), body, "a final comment goes with the newline after it, and every byte before it stays");

    // The digest is taken over the text the copy writes, so a module whose source-map comment alone changes lands in the same folder and the page's cache holds.
    await writeFile(join(build, "a.js"), body + "//# sourceMappingURL=renamed.js.map");
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.equal((await compiledManifest(lib)).subdir, subdir);
  });

  test("a module removed from dist/webui is gone from the page after the next run", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");
    const before = "webui-" + expectedHash([ "a.js", "sub/b.js" ]);
    const after = "webui-" + expectedHash(["a.js"]);

    await writeWebUiBuild({ files: [ "a.js", "sub/b.js" ], root: scratch.path });
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.deepEqual(await filesUnder(lib), [ before + "/a.js", before + "/sub/b.js", "webui.json" ]);

    // Losing a module changes the digest, so the next run writes a new folder without it, and the sweep removes the folder that held the stale copy.
    await rm(join(scratch.path, "dist", "webui", "sub", "b.js"));
    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.deepEqual(await filesUnder(lib), [ after + "/a.js", "webui.json" ]);
  });

  test("sweeps an earlier folder, a webui folder and a manifest temp from lib's top level, and leaves the rest of lib, the mirror's webui folder included", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");
    const manifest = JSON.stringify({ hash: "0123456789abcdef", subdir: "2.0.0-0123456789abcdef", version: "2.0.0" }, null, 2) + "\n";
    const subdir = "webui-" + expectedHash(["a.js"]);

    // The content-hashed folder and the manifest prepare-ui writes beside the copy's own folder, laid down as that verb leaves them, its mirror carrying a webui/
    // folder of its own one level down, and a plugin's own folder whose name opens the same way but carries no digest.
    await mkdir(join(lib, "2.0.0-0123456789abcdef", "webui"), { recursive: true });
    await writeFile(join(lib, "2.0.0-0123456789abcdef", "webUi.mjs"), "webUi.mjs");
    await writeFile(join(lib, "2.0.0-0123456789abcdef", "webui", "x.js"), "x.js");
    await writeFile(join(lib, "manifest.json"), manifest);
    await mkdir(join(lib, "webui-assets"), { recursive: true });
    await writeFile(join(lib, "webui-assets", "logo.svg"), "<svg/>");

    // What the run removes: an earlier run's folder and a folder at the mapped webui/ path itself, which the sweep owns, and a manifest temp an interrupted run left,
    // which the run's own manifest write takes over.
    await mkdir(join(lib, "webui-fedcba9876543210"), { recursive: true });
    await writeFile(join(lib, "webui-fedcba9876543210", "old.js"), "old.js");
    await mkdir(join(lib, "webui"), { recursive: true });
    await writeFile(join(lib, "webui", "old.js"), "old.js");
    await writeFile(join(lib, "webui.json.tmp"), "{");
    await writeWebUiBuild({ files: ["a.js"], root: scratch.path });

    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.deepEqual(await filesUnder(lib), [ "2.0.0-0123456789abcdef/webUi.mjs", "2.0.0-0123456789abcdef/webui/x.js", "manifest.json", subdir + "/a.js",
      "webui-assets/logo.svg", "webui.json" ].toSorted());
    assert.equal(await readFile(join(lib, "2.0.0-0123456789abcdef", "webui", "x.js"), "utf8"), "x.js");
    assert.equal(await readFile(join(lib, "manifest.json"), "utf8"), manifest);
  });

  test("leaves a folder whose name opens webui- with hex digits that are not the length of the digest the copy names a folder with", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");
    const subdir = "webui-" + expectedHash(["a.js"]);

    // A word spelled in hex, one digit short of a digest and one digit past it: none is a folder the copy writes, so each is the plugin's own.
    const kept = [ "webui-cafe", "webui-0123456789abcde", "webui-0123456789abcdef0" ];

    await Promise.all(kept.map(async (name) => {

      await mkdir(join(lib, name), { recursive: true });
      await writeFile(join(lib, name, "keep.js"), name);
    }));
    await writeWebUiBuild({ files: ["a.js"], root: scratch.path });

    assert.equal(await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: captureStderr().stderr }), 0);
    assert.deepEqual(await filesUnder(lib), [ ...kept.map((name) => name + "/keep.js"), subdir + "/a.js", "webui.json" ].toSorted());
  });

  test("before the build exits 1 naming the build as the step to run first, and leaves the page's copy as it was", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const lib = join(scratch.path, "homebridge-ui", "public", "lib");

    // A copy and a manifest an earlier run left on the page, which a run that cannot copy must neither replace nor sweep.
    await mkdir(join(lib, "webui-0123456789abcdef"), { recursive: true });
    await writeFile(join(lib, "webui-0123456789abcdef", "a.js"), "a.js");
    await writeFile(join(lib, "webui.json"), "{}");

    const capture = captureStderr();
    const code = await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils copy-webui: The plugin has not been built: " + join(scratch.path, "dist", "webui") +
      " is missing. Run the plugin's build first.\n");
    assert.deepEqual(await filesUnder(lib), [ "webui-0123456789abcdef/a.js", "webui.json" ]);
    assert.equal(await readFile(join(lib, "webui.json"), "utf8"), "{}");
  });

  test("a dist/webui that is not a directory exits 1 naming the path, and writes nothing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    await mkdir(join(scratch.path, "dist"), { recursive: true });
    await writeFile(join(scratch.path, "dist", "webui"), "not a directory");

    const capture = captureStderr();
    const code = await runCli({ argv: ["copy-webui"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils copy-webui: The plugin's compiled webUI path is not a directory: " + join(scratch.path, "dist", "webui") +
      ".\n");
    await assert.rejects(stat(join(scratch.path, "homebridge-ui")), { code: "ENOENT" }, "nothing is written for a copy that cannot follow");
  });
});

// A minimal but complete doc-chrome manifest covering both DocEntry kinds the stamper handles: a README-anchor entry, a doc entry that receives a masthead, and a doc
// entry (the changelog) that opts out of the masthead. Serialized to a `.mjs` module by writeManifest so the genuine dynamic-import load path is exercised. Tests
// spread over it to add a project source or drop a field.
const BASE_MANIFEST = {

  devBadges: [{ alt: "License", image: "https://img.test/license.svg", link: "https://plugin.test/license" }],
  masthead: {

    badges: [{ alt: "Downloads", image: "https://img.test/dl.svg", link: "https://plugin.test/npm" }],
    logo: { alt: "example-plugin", href: "https://github.com/acme/example-plugin", src: "https://raw.test/logo.svg" },
    tagline: "Support using Homebridge.",
    title: "Example Plugin"
  },
  nav: [{ entries: [

    { anchor: "installation", blurb: "installing this plugin.", kind: "readme-anchor", title: "Installation" },
    { blurb: "best practices.", file: "docs/BestPractices.md", kind: "doc", title: "Best Practices" },
    { blurb: "release history.", file: "docs/Changelog.md", kind: "doc", masthead: false, title: "Changelog" }
  ], title: "Getting Started" }],
  repo: { branch: "main", name: "example-plugin", owner: "acme" }
};

// The base manifest's navigation with the one entry the configuration-schema footer names flagged for it. Declared beside the manifest it varies so the rows that
// stamp a schema and the rows that check one read the same declaration rather than each spelling its own.
const SCHEMA_FLAGGED_NAV = [{ entries: [

  { anchor: "installation", blurb: "installing this plugin.", kind: "readme-anchor", title: "Installation" },
  { blurb: "best practices.", file: "docs/BestPractices.md", kind: "doc", schema: true, title: "Best Practices" },
  { blurb: "release history.", file: "docs/Changelog.md", kind: "doc", masthead: false, title: "Changelog" }
], title: "Getting Started" }];

// The sentence renderSchemaFooter produces for the manifest above, which is what a stamped schema's footer member has to read.
const SCHEMA_FOOTER = "See the [example-plugin developer page](https://github.com/acme/example-plugin) for detailed documentation, including [Best Practices]" +
  "(https://github.com/acme/example-plugin/blob/main/docs/BestPractices.md).";

// Wrap a stale placeholder in a begin/end marker pair - the shape each stampable region has before prepareChrome replaces its interior.
function markedRegion(begin: string, end: string): string {

  return begin + "\nstale region content\n" + end;
}

/**
 * Write a doc-chrome manifest into a scratch root as a `.mjs` module exporting `docChrome`, and return its absolute path. Serializing a plain object through JSON keeps
 * each test's manifest a readable data literal while still exercising the real extension-dispatched module load path.
 *
 * @param args
 * @param args.manifest - The manifest object to serialize.
 * @param args.root     - The scratch directory the manifest is written into.
 *
 * @returns The absolute path to the written manifest module.
 */
async function writeManifest({ manifest, root }: { manifest: unknown; root: string }): Promise<string> {

  const manifestPath = join(root, "docChrome.mjs");

  await writeFile(manifestPath, "export const docChrome = " + JSON.stringify(manifest) + ";\n");

  return manifestPath;
}

/**
 * Write a synthetic plugin documentation tree into a scratch root - a README with the masthead, documentation, and dashboard-badge regions; a content doc with the
 * masthead and footer regions; a changelog with only the footer region (it opts out of the masthead); a configuration schema seeded with an empty footer member; and,
 * unless suppressed, a webUI carrying the documentation and project regions. Every region is a marker pair around a stale placeholder, wrapped in hand-written prose so
 * each assertion can confirm the splice touches only its region.
 *
 * @param args
 * @param args.logo  - When `false`, the webUI's logo marker pair is omitted so the missing-pair failure can be exercised. Defaults to `true`.
 * @param args.root  - The scratch directory the tree is written into.
 * @param args.webui - When `false`, the webUI file is omitted so the webUI-absent skip can be exercised. Defaults to `true`.
 */
async function writePluginTree({ logo = true, root, webui = true }: { logo?: boolean; root: string; webui?: boolean }): Promise<void> {

  await writeFile(join(root, "README.md"), "# Top\n\n" + markedRegion(docChrome.MASTHEAD_BEGIN, docChrome.MASTHEAD_END) + "\n\nHand intro.\n\n## Documentation\n" +
    markedRegion(docChrome.DOCUMENTATION_BEGIN, docChrome.DOCUMENTATION_END) + "\n\n## Dashboard\n" + markedRegion(docChrome.DEV_BADGES_BEGIN, docChrome.DEV_BADGES_END) +
    "\n\nHand footer.\n");

  await mkdir(join(root, "docs"), { recursive: true });

  await writeFile(join(root, "docs", "BestPractices.md"), "# BP\n\n" + markedRegion(docChrome.MASTHEAD_BEGIN, docChrome.MASTHEAD_END) + "\n\nBody.\n\n" +
    markedRegion(docChrome.DOCUMENTATION_BEGIN, docChrome.DOCUMENTATION_END) + "\n");

  await writeFile(join(root, "docs", "Changelog.md"), "# Changelog\n\nBody.\n\n" + markedRegion(docChrome.DOCUMENTATION_BEGIN, docChrome.DOCUMENTATION_END) + "\n");

  /* The configuration schema, authored as the text a plugin owns rather than serialized from an object: the blank line inside `properties` and the member spacing are
   * exactly what a whole-document round trip would flatten, so an assertion can hold them to the byte. A property carries a nested member of the same name as the
   * footer, placed ahead of the real one, so a walk that took the first occurrence anywhere would stamp that one instead and say so.
   */
  const schema = [

    "{",
    "  \"pluginAlias\": \"Example\",",
    "  \"headerDisplay\": \"Example header.\",",
    "  \"schema\": {",
    "    \"type\": \"object\",",
    "    \"properties\": {",
    "",
    "      \"name\": {",
    "        \"footerDisplay\": \"a property of its own, nested where the top-level walk never looks\",",
    "        \"type\": \"string\"",
    "      }",
    "    }",
    "  },",
    "  \"footerDisplay\": \"\"",
    "}",
    ""
  ].join("\n");

  await writeFile(join(root, "config.schema.json"), schema);

  if(webui) {

    await mkdir(join(root, "homebridge-ui", "public"), { recursive: true });

    // The logo pair sits inside a hand-authored centering wrapper, the shape every consumer's page uses, so an assertion can tell the stamped region apart from the
    // markup around it.
    const logoRegion = logo ? ("<p class=\"text-center\">\n" + markedRegion(docChrome.LOGO_BEGIN, docChrome.LOGO_END) + "\n</p>\n") : "";

    await writeFile(join(root, "homebridge-ui", "public", "index.html"), "<html>\n" + logoRegion +
      markedRegion(docChrome.DOCUMENTATION_BEGIN, docChrome.DOCUMENTATION_END) + "\n" + markedRegion(docChrome.PROJECTS_BEGIN, docChrome.PROJECTS_END) + "\n</html>\n");
  }
}

describe("prepareChrome", () => {

  test("stamps every region across the README, docs, and webUI, leaving surrounding prose intact", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: [{ blurb: "garage support.", href: "https://github.com/acme/ratgdo", title: "ratgdo" }] };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.match(readme, /# Top/, "the hand-written header must be preserved");
    assert.match(readme, /Hand footer\./, "the hand-written footer must be preserved");
    assert.equal(readme.includes("stale region content"), false, "every README region's placeholder must be replaced");
    assert.match(readme, /# Example Plugin/, "the masthead title must be stamped");
    assert.match(readme, /\* \[Installation\]\(#installation\): installing this plugin\./, "the README nav must use an in-page anchor for the README-hosted entry");
    assert.match(readme, /\[!\[License\]/, "the dashboard badges must be stamped");

    const bestPractices = await readFile(join(scratch.path, "docs", "BestPractices.md"), "utf8");
    const footer = bestPractices.slice(bestPractices.indexOf(docChrome.DOCUMENTATION_BEGIN));

    assert.match(bestPractices, /# Example Plugin/, "the doc masthead must be stamped");
    assert.match(footer, /README\.md#installation/, "the doc footer must resolve the anchor entry to the absolute README URL");
    assert.equal(footer.includes("BestPractices.md"), false, "the doc footer must omit the current doc's own entry");

    const changelog = await readFile(join(scratch.path, "docs", "Changelog.md"), "utf8");

    assert.equal(changelog.includes("Example Plugin"), false, "the changelog opts out of the masthead");
    assert.match(changelog, /Best Practices/, "the changelog still receives the footer nav");

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");

    assert.match(html, /<h5>Getting Started<\/h5>/, "the webUI nav must be stamped as HTML");
    assert.match(html, /ratgdo: garage support\./, "the webUI project list must be stamped");
  });

  test("stamps the webUI logo between its own markers and leaves the page's wrapper markup alone", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = await writeManifest({ manifest: BASE_MANIFEST, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");
    const region = html.slice(html.indexOf(docChrome.LOGO_BEGIN) + docChrome.LOGO_BEGIN.length, html.indexOf(docChrome.LOGO_END));

    assert.equal(region, "\n<img class=\"chrome-logo\" src=\"https://raw.test/logo.svg\" alt=\"example-plugin\" />\n",
      "the region holds the manifest's artwork as the rendered image element and nothing else");
    assert.equal(html.includes("<p class=\"text-center\">\n" + docChrome.LOGO_BEGIN), true, "the hand-authored wrapper before the region survives the stamp");
    assert.equal(html.includes(docChrome.LOGO_END + "\n</p>"), true, "and so does the wrapper after it");
    const documentation = html.slice(html.indexOf(docChrome.DOCUMENTATION_BEGIN) + docChrome.DOCUMENTATION_BEGIN.length, html.indexOf(docChrome.DOCUMENTATION_END));

    assert.match(documentation, /<h5>Getting Started<\/h5>/, "the documentation index is stamped alongside it, as before");
    assert.equal(documentation.includes("stale region content"), false, "and its own placeholder is gone");
  });

  test("a webUI page without the logo markers fails naming the begin marker, writing nothing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = await writeManifest({ manifest: BASE_MANIFEST, root: scratch.path });

    await writePluginTree({ logo: false, root: scratch.path });

    const readmeBefore = await readFile(join(scratch.path, "README.md"), "utf8");

    // A page missing the logo pair fails exactly as a page missing the documentation pair does: the splice refuses in the in-memory pass, before any file is written.
    // That is the adoption contract - each consumer authors the pair around its existing image element once, and the run says so by name until it does.
    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion,
      spliceJson: spliceJsonStringValue }), (error: unknown) => {

      assert.equal(error instanceof Error, true);
      assert.equal((error as Error).message, "spliceMarkedRegion: begin marker not found in source: \"" + docChrome.LOGO_BEGIN + "\".");

      return true;
    });

    assert.equal(await readFile(join(scratch.path, "README.md"), "utf8"), readmeBefore, "no file may be written when the logo region fails to splice");
  });

  test("a doc entry opted out of both regions stays byte-untouched while remaining listed in every documentation index", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const entries = [

      { anchor: "installation", blurb: "installing this plugin.", kind: "readme-anchor", title: "Installation" },
      { blurb: "best practices.", file: "docs/BestPractices.md", kind: "doc", title: "Best Practices" },
      { blurb: "release history.", file: "docs/Changelog.md", footer: false, kind: "doc", masthead: false, title: "Changelog" }
    ];

    const manifest = { ...BASE_MANIFEST, nav: [{ entries, title: "Getting Started" }] };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    // A fully-opted-out file needs no marker pairs at all: replace the tree's changelog with pure prose so the assertion below proves the stamper never touches it.
    const pristine = "# Changelog\n\nHand-written history, no chrome.\n";

    await writeFile(join(scratch.path, "docs", "Changelog.md"), pristine);

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    assert.equal(await readFile(join(scratch.path, "docs", "Changelog.md"), "utf8"), pristine, "the fully-opted-out changelog must be byte-untouched");

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.match(readme, /\[Changelog\]/, "the README documentation index still lists the changelog");

    const bestPractices = await readFile(join(scratch.path, "docs", "BestPractices.md"), "utf8");
    const footer = bestPractices.slice(bestPractices.indexOf(docChrome.DOCUMENTATION_BEGIN));

    assert.match(footer, /\[Changelog\]/, "a sibling doc's footer still lists the changelog");
  });

  test("an entry pointing outside the repository is listed on every surface and stamped nowhere", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const entries = [

      { anchor: "installation", blurb: "installing this plugin.", kind: "readme-anchor", title: "Installation" },
      { blurb: "best practices.", file: "docs/BestPractices.md", kind: "doc", title: "Best Practices" },
      { blurb: "release history.", file: "docs/Changelog.md", kind: "doc", masthead: false, title: "Changelog" },
      { blurb: "the companion plugin's documentation.", kind: "external", title: "Companion Plugin", url: "https://github.com/acme/companion-plugin#readme" }
    ];

    const manifest = { ...BASE_MANIFEST, nav: [{ entries, title: "Getting Started" }] };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    /* An external entry names a destination in someone else's repository, so the stamper has no file of the plugin's own to write to. A walk that took it for a doc
     * would resolve its URL against the plugin root and then abort the entire run on the unreadable target, because the stamp is all-or-nothing - so a run that
     * completes is itself the proof that the walk passed over it.
     */
    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const externalLink = /\[Companion Plugin\]\(https:\/\/github\.com\/acme\/companion-plugin#readme\)/;
    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.match(readme, externalLink, "the README index lists the external entry at its own URL");

    const bestPractices = await readFile(join(scratch.path, "docs", "BestPractices.md"), "utf8");
    const footer = bestPractices.slice(bestPractices.indexOf(docChrome.DOCUMENTATION_BEGIN));

    assert.match(footer, externalLink, "a doc footer lists it at the same URL, an external destination having no per-surface form");

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");

    assert.match(html, /href="https:\/\/github\.com\/acme\/companion-plugin#readme"/, "the webUI index links it at the same URL");

    // The entry contributes list rows and nothing else: no path anywhere under the plugin root is derived from its URL.
    const tree = await readdir(scratch.path, { recursive: true });

    assert.equal(tree.some((entryPath) => entryPath.includes("companion-plugin")), false, "no target file is derived from an external entry's URL");
  });

  test("loads a manifest authored as static JSON, not just a module", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // Author the manifest as a .json file to exercise loadDocChromeManifest's JSON branch - the alternative to the .mjs module every other test uses - and confirm both
    // authoring formats converge on the same validated stamp.
    const manifestPath = join(scratch.path, "docChrome.json");

    await writeFile(manifestPath, JSON.stringify(BASE_MANIFEST));
    await writePluginTree({ root: scratch.path });

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.match(readme, /# Example Plugin/, "a JSON-authored manifest must stamp the masthead identically to a module-authored one");
  });

  test("is all-or-nothing across files: a target missing its markers aborts with zero writes", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = await writeManifest({ manifest: BASE_MANIFEST, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    // Break one doc: strip its markers so its splice throws during the in-memory validate-all pass, before any file is written.
    await writeFile(join(scratch.path, "docs", "BestPractices.md"), "# BP\n\nno markers here.\n");

    const readmeBefore = await readFile(join(scratch.path, "README.md"), "utf8");

    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue }), /begin marker not found/);

    assert.equal(await readFile(join(scratch.path, "README.md"), "utf8"), readmeBefore, "no file may be written when any region fails to splice");
  });

  test("resolves a remote project source through the injected fetch", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { url: "https://projects.test/list.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    let requested = "";
    const fetchImpl = (async (input: string): Promise<unknown> => {

      requested = input;

      return { ok: true, status: 200,
        text: async (): Promise<string> => JSON.stringify([{ blurb: "access support.", href: "https://github.com/acme/access", title: "unifi-access" }]) };
    }) as unknown as typeof fetch;

    await prepareChrome({ chrome: docChrome, fetchImpl, manifestPath, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    assert.equal(requested, "https://projects.test/list.json", "the manifest's project URL must be fetched");

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");

    assert.match(html, /unifi-access: access support\./, "the fetched project list must be stamped into the webUI");
  });

  test("fails with a framed error when the remote project fetch is not OK", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { url: "https://projects.test/missing.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const fetchImpl = (async (): Promise<unknown> => ({ ok: false, status: 404, text: async (): Promise<string> => "" })) as unknown as typeof fetch;

    await assert.rejects(prepareChrome({ chrome: docChrome, fetchImpl, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion,
      spliceJson: spliceJsonStringValue }), /HTTP 404/);
  });

  test("resolves a local-file project source relative to the plugin root", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { file: "projects.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const projects = [{ blurb: "streaming server.", href: "https://github.com/acme/prismcast", title: "prismcast" }];

    await writeFile(join(scratch.path, "projects.json"), JSON.stringify(projects));

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");

    assert.match(html, /prismcast: streaming server\./, "the local-file project list must be stamped into the webUI");
  });

  test("offline leaves a remote project source unfetched and the projects region as it is", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { url: "https://projects.test/list.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    // A fetch that throws the moment it is called, so reaching the network at all under an offline run is a failure this row reports rather than tolerates.
    const fetchImpl = (async (): Promise<unknown> => {

      throw new Error("The project list must not be fetched under an offline run.");
    }) as unknown as typeof fetch;

    const webuiPath = join(scratch.path, "homebridge-ui", "public", "index.html");

    await prepareChrome({ chrome: docChrome, fetchImpl, manifestPath, offline: true, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion,
      spliceJson: spliceJsonStringValue });

    const html = await readFile(webuiPath, "utf8");

    /* The projects region keeps the exact placeholder it was written with, while the documentation and logo regions in the same file are stamped: one placeholder
     * left in the whole document is what says the flag skipped a region rather than the file.
     */
    assert.ok(html.includes(docChrome.PROJECTS_BEGIN + "\nstale region content\n" + docChrome.PROJECTS_END),
      "the projects region must be left exactly as it was");
    assert.equal(html.split("stale region content").length - 1, 1, "every region other than the projects region must still be stamped");

    // With the projects region unplanned, a check of the tree the write just stamped has nothing to report: the skip is consistent across both modes.
    const changed = await prepareChrome({ chrome: docChrome, fetchImpl, manifestPath, mode: "check", offline: true, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    assert.deepEqual(changed, [], "an offline check of an offline-stamped tree must report nothing");
  });

  test("offline still resolves a local-file project source", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { file: "projects.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const projects = [{ blurb: "streaming server.", href: "https://github.com/acme/prismcast", title: "prismcast" }];

    await writeFile(join(scratch.path, "projects.json"), JSON.stringify(projects));

    await prepareChrome({ chrome: docChrome, manifestPath, offline: true, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const html = await readFile(join(scratch.path, "homebridge-ui", "public", "index.html"), "utf8");

    assert.match(html, /prismcast: streaming server\./, "a source that needs no network must render under the flag exactly as it does without it");
  });

  test("frames a manifest that is not valid JSON with a source-naming diagnostic", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = join(scratch.path, "docChrome.json");

    await writeFile(manifestPath, "{ not valid json");
    await writePluginTree({ root: scratch.path });

    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue }), /Doc-chrome manifest .* is not valid JSON/);
  });

  test("frames a local project list that is not valid JSON with a source-naming diagnostic", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, projects: { file: "projects.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });
    await writeFile(join(scratch.path, "projects.json"), "{ not valid json");

    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue }), /The project list at .* is not valid JSON/);
  });

  test("reports a malformed manifest or project list by where it failed and carries none of the file's text", async () => {

    /* V8 quotes the text around an unexpected token in its own message, so an error that repeated it would print whatever the file held. The manifest fails where V8
     * reports no position and the project list where it reports a line and column; each carries a recognizable value placed so the parser fails beside it.
     */
    const marker = "Zq9XvK7wPj3RmT5y";

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    await writePluginTree({ root: scratch.path });

    const jsonManifestPath = join(scratch.path, "docChrome.json");
    const listManifestPath = await writeManifest({ manifest: { ...BASE_MANIFEST, projects: { file: "projects.json" } }, root: scratch.path });

    await writeFile(jsonManifestPath, "{\"masthead\": " + marker + "}");
    await writeFile(join(scratch.path, "projects.json"), "[\n  { \"name\": \"" + marker + "\" }\n  { \"name\": \"Other\" }\n]\n");

    const cases: readonly (readonly [ string, string, string ])[] = [

      [ "a JSON manifest", jsonManifestPath, "Doc-chrome manifest " + jsonManifestPath + " is not valid JSON." ],
      [ "a local project list", listManifestPath, "The project list at " + join(scratch.path, "projects.json") + " is not valid JSON at line 3, column 3." ]
    ];

    for(const [ label, manifestPath, message ] of cases) {

      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion,
        spliceJson: spliceJsonStringValue }), (error: Error) => {

        assert.equal(error.message, message, label + " is named by its source and position");

        // Checking short runs of the value rather than the whole of it rules out any excerpt, however little the message quoted.
        for(let start = 0; start <= (marker.length - 3); start++) {

          assert.ok(!error.message.includes(marker.slice(start, start + 3)), label + " must carry no part of the file's text");
        }

        return true;
      });
    }
  });

  test("skips the webUI when no index.html is present, still stamping the README and docs", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = await writeManifest({ manifest: BASE_MANIFEST, root: scratch.path });

    await writePluginTree({ root: scratch.path, webui: false });

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.equal(readme.includes("stale region content"), false, "the README regions must be stamped even when no webUI is present");
  });

  test("stamps the declared schema's footer member and leaves every other byte of that file as it was", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, nav: SCHEMA_FLAGGED_NAV, surfaces: { schema: "config.schema.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const schemaPath = join(scratch.path, "config.schema.json");
    const before = await readFile(schemaPath, "utf8");

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    const after = await readFile(schemaPath, "utf8");

    assert.equal((JSON.parse(after) as { footerDisplay: string }).footerDisplay, SCHEMA_FOOTER, "the footer member reads the rendered sentence");

    // The whole-file comparison against the input with exactly that one literal swapped is what proves a JSON document survives the stamp the way a markdown one
    // does: no reformatting, no re-ordered members, and the blank line and nested member below still where their author put them.
    assert.equal(after, before.replace("\"footerDisplay\": \"\"", "\"footerDisplay\": " + JSON.stringify(SCHEMA_FOOTER)), "and nothing else in the file moved");
    assert.ok(after.includes("    \"properties\": {\n\n      \"name\""), "the hand-authored blank line survives");
    assert.ok(after.includes("\"footerDisplay\": \"a property of its own, nested where the top-level walk never looks\""), "and so does the nested member");

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.match(readme, /# Example Plugin/, "the marked regions stamp alongside it, as before");
    assert.equal(readme.includes("stale region content"), false);
  });

  test("leaves the schema untouched when the manifest declares no schema surface", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifestPath = await writeManifest({ manifest: BASE_MANIFEST, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const schemaPath = join(scratch.path, "config.schema.json");
    const before = await readFile(schemaPath, "utf8");
    const mtime = (await stat(schemaPath, { bigint: true })).mtimeNs;

    await prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue });

    // An undeclared surface is no target at all, which is what lets a plugin whose footer says something else of its own adopt every other region today and this one
    // never.
    assert.equal(await readFile(schemaPath, "utf8"), before, "an undeclared schema is not planned");
    assert.equal((await stat(schemaPath, { bigint: true })).mtimeNs, mtime, "so it is not even opened for writing");

    const readme = await readFile(join(scratch.path, "README.md"), "utf8");

    assert.equal(readme.includes("stale region content"), false, "while every declared surface stamps as it always did");
  });

  test("a declared schema with no footer member fails the run naming the member, writing nothing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const manifest = { ...BASE_MANIFEST, nav: SCHEMA_FLAGGED_NAV, surfaces: { schema: "config.schema.json" } };
    const manifestPath = await writeManifest({ manifest, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    // A schema that never seeded the member is the JSON counterpart of a document missing its begin marker, and it fails the same way: during the in-memory pass,
    // before a single target is written, with a diagnostic that says what to author.
    const schemaPath = join(scratch.path, "config.schema.json");
    const unseeded = "{\n  \"pluginAlias\": \"Example\"\n}\n";

    await writeFile(schemaPath, unseeded);

    const readmeBefore = await readFile(join(scratch.path, "README.md"), "utf8");

    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path, splice: spliceMarkedRegion,
      spliceJson: spliceJsonStringValue }), /member "footerDisplay" not found at the top level of source; seed it with an empty string value/);

    assert.equal(await readFile(join(scratch.path, "README.md"), "utf8"), readmeBefore, "no file may be written when the schema's member is absent");
    assert.equal(await readFile(schemaPath, "utf8"), unseeded, "least of all the schema itself");
  });

  test("rejects a mis-shaped manifest with a field-naming diagnostic and writes nothing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { masthead: _masthead, ...withoutMasthead } = BASE_MANIFEST;
    const manifestPath = await writeManifest({ manifest: withoutMasthead, root: scratch.path });

    await writePluginTree({ root: scratch.path });

    const readmeBefore = await readFile(join(scratch.path, "README.md"), "utf8");

    await assert.rejects(prepareChrome({ chrome: docChrome, manifestPath, parseJson, pluginRoot: scratch.path,
      splice: spliceMarkedRegion, spliceJson: spliceJsonStringValue }), /`masthead` must be an object/);

    assert.equal(await readFile(join(scratch.path, "README.md"), "utf8"), readmeBefore, "a manifest rejected before planning must write nothing");
  });
});

/**
 * Write the compiled dist modules the `prepare-chrome` dispatch reaches through computed dynamic imports: `dist/docChrome.js`, `dist/doc-json.js`,
 * `dist/doc-markdown.js`, and `dist/util.js`, each a thin re-export of the real source through a `file:` URL. This runs the dispatch path - every dynamic import,
 * the prepareChrome call, and the return - against a self-contained root, independent of whether dist/ has been built. The dispatch imports each of them
 * unconditionally, so a root missing any one reports itself as not built.
 *
 * @param sourceRoot - The synthetic HBPU source root whose `dist/` receives the re-export modules.
 */
async function writeChromeDist(sourceRoot: string): Promise<void> {

  const realChrome = fileURLToPath(new URL("../docChrome.ts", import.meta.url));
  const realJson = fileURLToPath(new URL("../doc-json.ts", import.meta.url));
  const realMarkdown = fileURLToPath(new URL("../doc-markdown.ts", import.meta.url));
  const realUtil = fileURLToPath(new URL("../util.ts", import.meta.url));

  await mkdir(join(sourceRoot, "dist"), { recursive: true });
  await writeFile(join(sourceRoot, "dist", "docChrome.js"), "export * from " + JSON.stringify(pathToFileURL(realChrome).href) + ";\n");
  await writeFile(join(sourceRoot, "dist", "doc-json.js"), "export { spliceJsonStringValue } from " + JSON.stringify(pathToFileURL(realJson).href) + ";\n");
  await writeFile(join(sourceRoot, "dist", "doc-markdown.js"), "export { spliceMarkedRegion } from " + JSON.stringify(pathToFileURL(realMarkdown).href) + ";\n");
  await writeFile(join(sourceRoot, "dist", "util.js"), "export { parseJson } from " + JSON.stringify(pathToFileURL(realUtil).href) + ";\n");
}

describe("runCli - prepare-chrome dispatch", () => {

  test("dispatches to prepareChrome, stamps the tree, and exits 0 on success", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    await writeChromeDist(sourceRoot);
    await mkdir(cwd, { recursive: true });

    const manifest = { ...BASE_MANIFEST, projects: [{ blurb: "garage support.", href: "https://github.com/acme/ratgdo", title: "ratgdo" }] };

    await writeManifest({ manifest, root: cwd });
    await writePluginTree({ root: cwd });

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-chrome", "docChrome.mjs" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0, "successful dispatch must exit 0; stderr: " + capture.chunks());
    assert.equal(capture.chunks(), "", "successful dispatch must not write to stderr");

    const readme = await readFile(join(cwd, "README.md"), "utf8");

    assert.match(readme, /# Example Plugin/, "the masthead must be stamped through the dispatch path");
    assert.equal(readme.includes("stale region content"), false, "the README regions must be replaced");
  });

  test("--offline reaches prepareChrome, so neither mode touches the network", async (t) => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const sourceRoot = join(scratch.path, "source");
    const cwd = join(scratch.path, "plugin");

    await writeChromeDist(sourceRoot);
    await mkdir(cwd, { recursive: true });

    const manifest = { ...BASE_MANIFEST, projects: { url: "https://projects.test/list.json" } };

    await writeManifest({ manifest, root: cwd });
    await writePluginTree({ root: cwd });

    /* The dispatch passes no `fetchImpl`, so `prepareChrome` falls back to the module default - the global `fetch` - which makes mocking the global the only way to
     * hold the dispatch to the flag. The mock throws on call, so a wrong branch surfaces as a framed failure and a non-zero exit, and its call count is read
     * directly besides. The context restores the global when the row ends.
     */
    const fetched = t.mock.method(globalThis, "fetch", () => {

      throw new Error("The project list must not be fetched under --offline.");
    });

    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs", "--offline" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "an offline write must stamp the tree without the network; stderr: " + seed.chunks());

    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-chrome", "docChrome.mjs", "--check", "--offline" ], cwd, sourceRoot, stderr: capture.stderr });

    assert.equal(code, 0, "an offline check of the tree the offline write stamped is not drift; stderr: " + capture.chunks());
    assert.equal(capture.chunks(), "", "a check that finds nothing says nothing");
    assert.equal(fetched.mock.callCount(), 0, "no run under --offline may reach the network");
  });

  test("with no manifest argument exits 1 with a framed usage error", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();
    const code = await runCli({ argv: ["prepare-chrome"], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /missing required manifest argument/);
  });

  test("reports HBPU not built and exits 1 when the compiled renderer is missing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const cwd = join(scratch.path, "plugin");

    await mkdir(cwd, { recursive: true });
    await writeManifest({ manifest: BASE_MANIFEST, root: cwd });

    // The sourceRoot has no dist/docChrome.js, so the renderer's dynamic import fails and the dispatcher must frame it as the actionable not-built condition.
    const capture = captureStderr();
    const code = await runCli({ argv: [ "prepare-chrome", "docChrome.mjs" ], cwd, sourceRoot: join(scratch.path, "empty"), stderr: capture.stderr });

    assert.equal(code, 1);
    assert.match(capture.chunks(), /HBPU has not been built/);
  });
});

describe("runCli - the check mode", () => {

  /**
   * Write a plugin tree every docs verb has a target in, beside a synthetic HBPU source root carrying every docs verb's compiled dependencies. The dist writers each
   * emit `dist/doc-markdown.js` with identical content, so composing them is safe. Real files in a scratch tmpdir throughout - the check reads and compares
   * bytes on disk, so there is nothing here a double could stand in for.
   *
   * @param scratchPath - The scratch directory the source root and the plugin tree are written into.
   *
   * @returns The plugin working directory and the synthetic HBPU source root, the paths every row below drives `runCli` with.
   */
  async function writeCheckTree(scratchPath: string): Promise<{ cwd: string; sourceRoot: string }> {

    const cwd = join(scratchPath, "plugin");
    const sourceRoot = join(scratchPath, "source");

    await writeLoaderDist(sourceRoot);
    await writeMqttDist(sourceRoot);
    await writeChromeDist(sourceRoot);
    await mkdir(join(cwd, "dist"), { recursive: true });
    await mkdir(join(cwd, "docs"), { recursive: true });
    await writeFile(join(cwd, "dist", "options.js"), VALID_CATALOG_BODY);
    await writeMqttCatalog({ root: join(cwd, "dist") });
    await writeMqttDoc({ root: join(cwd, "docs") });
    await writeFile(join(cwd, "docs", "FeatureOptions.md"), "# Plugin\n\n" + FEATURE_OPTIONS_DOC_BEGIN + "\nstale\n" + FEATURE_OPTIONS_DOC_END + "\n");
    await writeManifest({ manifest: BASE_MANIFEST, root: cwd });
    await writePluginTree({ root: cwd });

    return { cwd, sourceRoot };
  }

  test("after a real prepare-docs run, a check of the same doc reports nothing and exits 0", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-docs", "dist/options.js" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "the seeding run must succeed; stderr: " + seed.chunks());

    const capture = captureStderr();

    // The comparison is the SPLICED document against the file, not the rendered fragment on its own: the splice frames the fragment with newlines and leaves the
    // hand-written prose around it, so a fragment-level comparison would report this up-to-date doc as drifted.
    assert.equal(await runCli({ argv: [ "prepare-docs", "dist/options.js", "--check" ], cwd, sourceRoot, stderr: capture.stderr }), 0,
      "a doc that already holds what the verb would write is not drift; stderr: " + capture.chunks());
    assert.equal(capture.chunks(), "", "a check that finds nothing says nothing");
  });

  test("a hand-edited region makes the check exit 1 naming the doc, and the check writes nothing", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const docPath = join(cwd, "docs", "FeatureOptions.md");
    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-docs", "dist/options.js" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "the seeding run must succeed; stderr: " + seed.chunks());

    // Edit inside the marked region, which is exactly the drift a committed-documentation gate exists to catch.
    const drifted = (await readFile(docPath, "utf8")).replace("Audio support.", "Hand-edited prose.");

    await writeFile(docPath, drifted);

    const before = (await stat(docPath, { bigint: true })).mtimeNs;
    const capture = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-docs", "dist/options.js", "--check" ], cwd, sourceRoot, stderr: capture.stderr }), 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils prepare-docs: " + docPath + " is out of date.\n", "one full sentence naming the absolute path");
    assert.equal(await readFile(docPath, "utf8"), drifted, "a check leaves the target's bytes exactly as it found them");
    assert.equal((await stat(docPath, { bigint: true })).mtimeNs, before, "and never touches its modification time");
  });

  test("a check over prepare-chrome's multi-file plan names every drifted target, one line each", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "the seeding run must succeed; stderr: " + seed.chunks());

    // Some of the planned targets drift and the rest stay current, so the answer has to name the drifted ones and not the whole plan.
    const readmePath = join(cwd, "README.md");
    const docPath = join(cwd, "docs", "BestPractices.md");

    await writeFile(readmePath, (await readFile(readmePath, "utf8")).replace("# Example Plugin", "# Hand-edited Plugin"));
    await writeFile(docPath, (await readFile(docPath, "utf8")).replace("# Example Plugin", "# Hand-edited Plugin"));

    const capture = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs", "--check" ], cwd, sourceRoot, stderr: capture.stderr }), 1);

    // The plan is a Map built README-first and then in manifest-nav order, and the differencing pass preserves that order, so the reported order is deterministic.
    assert.equal(capture.chunks(), "homebridge-plugin-utils prepare-chrome: " + readmePath + " is out of date.\n" +
      "homebridge-plugin-utils prepare-chrome: " + docPath + " is out of date.\n");
  });

  test("a write-mode run over an already-current tree rewrites no target", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const readmePath = join(cwd, "README.md");
    const targets = [ readmePath, join(cwd, "docs", "BestPractices.md"), join(cwd, "docs", "Changelog.md"), join(cwd, "docs", "FeatureOptions.md"),
      join(cwd, "docs", "MQTT.md"), join(cwd, "homebridge-ui", "public", "index.html") ];

    // Drive one verb in write mode and require it to succeed, folding any stderr into the failure message so a broken fixture reads as itself rather than as drift.
    const run = async (argv: readonly string[]): Promise<void> => {

      const capture = captureStderr();

      assert.equal(await runCli({ argv, cwd, sourceRoot, stderr: capture.stderr }), 0, argv.join(" ") + " must succeed; stderr: " + capture.chunks());
    };

    // Nanosecond modification times for every target the docs verbs between them plan, read in one pass so a before and an after reading compare directly.
    const mtimes = async (): Promise<readonly bigint[]> => Promise.all(targets.map(async (target) => (await stat(target, { bigint: true })).mtimeNs));

    await run([ "prepare-docs", "dist/options.js" ]);
    await run([ "prepare-mqtt", "dist/topics.mjs" ]);
    await run([ "prepare-chrome", "docChrome.mjs" ]);

    const before = await mtimes();

    await run([ "prepare-docs", "dist/options.js" ]);
    await run([ "prepare-mqtt", "dist/topics.mjs" ]);
    await run([ "prepare-chrome", "docChrome.mjs" ]);

    assert.deepEqual(await mtimes(), before, "a target already carrying what the verb would write keeps its modification time");

    /* The control that keeps the assertion above from passing on timestamp resolution alone: drift one target, run its verb once more, and require that this target
     * DID move. A regression that wrote every planned target unconditionally would otherwise read as green whenever successive writes landed in the same tick.
     */
    await writeFile(readmePath, (await readFile(readmePath, "utf8")).replace("# Example Plugin", "# Hand-edited Plugin"));

    const drifted = (await stat(readmePath, { bigint: true })).mtimeNs;

    await run([ "prepare-chrome", "docChrome.mjs" ]);

    assert.notEqual((await stat(readmePath, { bigint: true })).mtimeNs, drifted, "the probe does see a write when one actually happens");
  });

  test("a hand-edited MQTT document makes its check exit 1 naming the document", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const docPath = join(cwd, "docs", "MQTT.md");
    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-mqtt", "dist/topics.mjs" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "the seeding run must succeed; stderr: " + seed.chunks());

    // The edit lands in the subscribed region, which this verb splices after the published one, so the answer also proves both splices feed the one comparison.
    await writeFile(docPath, (await readFile(docPath, "utf8")).replace("`true` to lock, `false` to unlock.", "Hand-edited prose."));

    const capture = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-mqtt", "dist/topics.mjs", "--check" ], cwd, sourceRoot, stderr: capture.stderr }), 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils prepare-mqtt: " + docPath + " is out of date.\n");
  });

  test("an unrecognized option rejects out of runCli rather than reaching a subcommand", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const capture = captureStderr();

    // parseArgs runs in strict mode and its throw is deliberately left uncaught, so a typo'd flag surfaces as a rejected promise at the entry point rather than as
    // the default case's usage banner. Recorded here because the distinction is the designed behavior, not an accident of where the call sits.
    await assert.rejects(runCli({ argv: [ "prepare-docs", "dist/options.js", "--nope" ], cwd: scratch.path, sourceRoot: scratch.path, stderr: capture.stderr }),
      { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });

    assert.equal(capture.chunks(), "", "nothing is written: the throw happens before any case runs");
  });

  test("a hand-edited schema footer makes the check exit 1 naming the schema, and a write run settles it", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);

    // The tree's manifest declares no schema surface, so this row authors one over it before any run reads it: the dispatch loads a manifest module by URL, and a URL
    // is read once per process.
    const manifest = { ...BASE_MANIFEST, nav: SCHEMA_FLAGGED_NAV, surfaces: { schema: "config.schema.json" } };

    await writeManifest({ manifest, root: cwd });

    const schemaPath = join(cwd, "config.schema.json");
    const seed = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs" ], cwd, sourceRoot, stderr: seed.stderr }), 0,
      "the seeding run must succeed; stderr: " + seed.chunks());

    // Edit inside the footer member, which is the JSON counterpart of the hand edit inside a marked region the rows above drift a document with.
    await writeFile(schemaPath, (await readFile(schemaPath, "utf8")).replace("See the [", "Hand-edited. See the ["));

    const capture = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs", "--check" ], cwd, sourceRoot, stderr: capture.stderr }), 1);
    assert.equal(capture.chunks(), "homebridge-plugin-utils prepare-chrome: " + schemaPath + " is out of date.\n", "one full sentence naming the schema alone");
    assert.match(await readFile(schemaPath, "utf8"), /Hand-edited\./, "a check leaves the drifted bytes as it found them");

    const written = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs" ], cwd, sourceRoot, stderr: written.stderr }), 0,
      "the write run must succeed; stderr: " + written.chunks());

    const settled = captureStderr();

    assert.equal(await runCli({ argv: [ "prepare-chrome", "docChrome.mjs", "--check" ], cwd, sourceRoot, stderr: settled.stderr }), 0,
      "a schema already carrying the rendered footer is not drift");
    assert.equal(settled.chunks(), "", "a check that finds nothing says nothing");
    assert.equal((JSON.parse(await readFile(schemaPath, "utf8")) as { footerDisplay: string }).footerDisplay, SCHEMA_FOOTER);
  });

  test("a target whose begin marker was removed fails a check exactly as it fails a write", async () => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    const { cwd, sourceRoot } = await writeCheckTree(scratch.path);
    const docPath = join(cwd, "docs", "FeatureOptions.md");

    // Strip the begin marker. The splice refuses upstream of the comparison, so the check inherits the write path's failure rather than reporting a broken document
    // as one that is merely out of date - which is what a differencing pass wrapped in a catch-all would do.
    await writeFile(docPath, (await readFile(docPath, "utf8")).replace(FEATURE_OPTIONS_DOC_BEGIN, ""));

    const checked = captureStderr();
    const checkCode = await runCli({ argv: [ "prepare-docs", "dist/options.js", "--check" ], cwd, sourceRoot, stderr: checked.stderr });
    const written = captureStderr();
    const writeCode = await runCli({ argv: [ "prepare-docs", "dist/options.js" ], cwd, sourceRoot, stderr: written.stderr });

    assert.equal(checkCode, 1);
    assert.equal(checkCode, writeCode, "both modes fail the same way");
    assert.equal(checked.chunks(), written.chunks(), "and say the same thing");
    assert.equal(checked.chunks(), "homebridge-plugin-utils prepare-docs: spliceMarkedRegion: begin marker not found in source: \"" +
      FEATURE_OPTIONS_DOC_BEGIN + "\".\n");
    assert.equal(checked.chunks().includes("is out of date"), false, "a broken document is never reported as drift");
  });
});

describe("CLI entry point (invoked through a symlink)", () => {

  test("runs and writes the manifest when reached through a symlink, not just by direct path", async (t) => {

    await using scratch = await makeScratchRoot(SCRATCH_PREFIX);

    // Build a self-contained synthetic HBPU package root: a package.json with a version, a dist/ui tree to mirror (including a nested directory to prove recursive
    // copy), and a copy of THIS CLI module at dist/cli/index.ts. Copying the real source rather than symlinking to it keeps the CLI's sourceRoot resolution
    // (dirname(realpath(self))/../..) anchored inside the synthetic root, so the spawned process mirrors the synthetic dist/ui rather than HBPU's real one.
    const pkgRoot = join(scratch.path, "pkg");
    const dest = join(scratch.path, "dest");

    await mkdir(join(pkgRoot, "dist", "cli"), { recursive: true });
    await mkdir(join(pkgRoot, "dist", "ui", "views"), { recursive: true });
    await writeFile(join(pkgRoot, "package.json"), JSON.stringify({ name: "homebridge-plugin-utils", version: "9.9.9" }));
    await writeFile(join(pkgRoot, "dist", "ui", "webUi.mjs"), "webUi");
    await writeFile(join(pkgRoot, "dist", "ui", "views", "options.mjs"), "options");

    // The dispatch dynamically imports the loader renderer and the splice primitive from the package's own dist, so the synthetic package must carry them; without an
    // index.html beside the destination the stamp is a no-op, so this keeps the entry-point test focused on the symlink resolution while satisfying the dispatch.
    await writeLoaderDist(pkgRoot);

    const cliSource = fileURLToPath(new URL("./index.ts", import.meta.url));

    await cp(cliSource, join(pkgRoot, "dist", "cli", "index.ts"));

    // The symlink stands in for npm's node_modules/.bin entry: it points at the real CLI file but lives elsewhere, so the launch path (argv[1]) is the symlink
    // while the module's resolved URL is the target. That divergence is exactly what a naive path comparison fails on, and what the realpath-normalized entry check
    // handles. A direct-path invocation would never exercise it, so the symlink is required to cover the entry-point divergence.
    const binLink = join(scratch.path, "bin-link");

    await symlink(join(pkgRoot, "dist", "cli", "index.ts"), binLink);

    // Propagate only the type-stripping flag (when the test runner uses one) so the child can execute the .ts entry; never the --test / --import / coverage flags,
    // which would derail the child into a second test run. On Node versions that strip types by default the flag is absent and the child runs flagless.
    const stripFlag = process.execArgv.find((arg) => (arg === "--strip-types") || (arg === "--experimental-strip-types"));
    const childArgs = stripFlag ? [ stripFlag, binLink, "prepare-ui", dest ] : [ binLink, "prepare-ui", dest ];

    const result = await new Promise<{ code: number | null; stderr: string }>((resolveResult) => {

      const stderrChunks: Buffer[] = [];
      const child = spawn(process.execPath, childArgs, { signal: t.signal, stdio: [ "ignore", "ignore", "pipe" ] });

      child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      child.on("error", (error: Error) => resolveResult({ code: null, stderr: error.message }));
      child.on("close", (code) => resolveResult({ code, stderr: Buffer.concat(stderrChunks).toString("utf8") }));
    });

    assert.equal(result.code, 0, "the CLI invoked through a symlink must exit 0; stderr: " + result.stderr);

    // The manifest exists only if isEntryPoint's realpath check identifies this invocation as the program entry AND prepareUi resolved sourceRoot to the
    // synthetic pkgRoot. Asserting the version came from the synthetic package.json confirms both: the CLI ran, and it read the right package root.
    const manifest = JSON.parse(await readFile(join(dest, "manifest.json"), "utf8")) as { subdir: string; version: string };

    assert.equal(manifest.version, "9.9.9", "manifest version must come from the synthetic package.json");
    assert.equal(await readFile(join(dest, manifest.subdir, "webUi.mjs"), "utf8"), "webUi", "mirrored top-level file must be present under the versioned subdir");
    assert.equal(await readFile(join(dest, manifest.subdir, "views", "options.mjs"), "utf8"), "options", "nested file must be mirrored recursively");
  });
});
