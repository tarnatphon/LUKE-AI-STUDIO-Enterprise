#!/usr/bin/env node
"use strict";

/**
 * "Is it downloading?" must have one unambiguous answer.
 *
 * The question kept being answered by reading a folder and guessing. A `.part` file
 * proves bytes are moving, but its absence means three different things — finished,
 * never started, or died and cleaned up — and only the server can say which.
 * `scripts/tools/model-status.mjs` asks it and prints a sentence.
 *
 * The wording is the feature. "Nothing is downloading" and "nothing was ever
 * downloaded" must not read the same, or the tool repeats the ambiguity it exists
 * to remove. So every state below is asserted on its words, not just on its exit
 * code: a tool that prints nothing useful is worse than the `ls` it replaced.
 *
 * Run: node scripts/validation/test-model-status-tool.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const TOOL = path.join(root, "scripts", "tools", "model-status.mjs");

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL - ${name}`);
    console.log(`      ${err.message}`);
  }
}

/** Live downloads, as /api/download-progress and /api/models return them. */
const job = (over = {}) => ({
  id: "image:z_image_turbo-Q4_K.gguf",
  active: true,
  filename: "z_image_turbo-Q4_K.gguf",
  progress: 42,
  speed: "12.4 MB/s",
  eta: 40,
  totalBytes: 4_144_643_440,
  downloadedBytes: 1_740_000_000,
  error: null,
  kind: "image",
  ...over,
});

const installed = (over = {}) => ({
  filename: "z_image_turbo-Q4_K.gguf",
  sizeBytes: 7_180_270_960,
  size: "6.7 GB",
  setFileCount: 3,
  modelSet: {
    architecture: "z-image",
    vae: "ae.safetensors",
    textEncoder: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    complete: true,
    missing: [],
    totalBytes: 7_180_270_960,
  },
  ...over,
});

async function main() {
  assert.ok(fs.existsSync(TOOL), "the status tool must exist");
  const tool = await import(pathToFileURL(TOOL).href);
  const describe = (progress, models) => tool.describeStatus(progress, models, { folders: [] });

  console.log("=== 1. A running download says so, with numbers ===");
  {
    const text = describe({ active: true, downloads: [job()] }, { models: [] });
    check("it starts with DOWNLOADING", () => {
      assert.match(text, /^DOWNLOADING/);
    });
    check("it names the file", () => {
      assert.match(text, /z_image_turbo-Q4_K\.gguf/);
    });
    check("it gives a percentage and a speed", () => {
      assert.match(text, /42%/);
      assert.match(text, /12\.4 MB\/s/);
    });
    check("it shows bytes received against the total", () => {
      assert.match(text, /of 3\.9 GB/);
      assert.match(text, /1\.6 GB received/);
    });
    check("an unknown size is not printed as 0%", () => {
      // Hugging Face does not always send Content-Length; claiming "0% of 0 MB" is
      // the kind of number that makes people think it is stuck.
      const unknown = describe({ active: true, downloads: [job({ totalBytes: 0, progress: -1 })] }, { models: [] });
      assert.match(unknown, /size not known yet/);
      assert.doesNotMatch(unknown, /of 0 MB/);
    });
  }

  console.log("\n=== 2. A stopped download is not mistaken for an idle app ===");
  {
    const text = describe({
      active: false,
      downloads: [job({ active: false, progress: 0, speed: "Failed", error: "Download cancelled by user" })],
      partials: [{ filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", bytes: 1_431_000_000 }],
    }, { models: [] });
    check("it says STOPPED, not IDLE", () => {
      assert.match(text, /^STOPPED/);
      assert.doesNotMatch(text, /^IDLE/);
    });
    check("it reports how much is already on disk", () => {
      assert.match(text, /1\.3 GB already on disk/);
    });
    check("it explains that a .part is not a model yet", () => {
      assert.match(text, /only as a \.part file/);
    });
    check("it says what to do next", () => {
      assert.match(text, /Start that download again/);
    });
  }

  console.log("\n=== 3. A failure keeps the reason ===");
  {
    const text = describe({
      active: false,
      downloads: [job({ active: false, error: "HTTP 404: Model file not found.", speed: "Failed" })],
      partials: [],
    }, { models: [] });
    check("it says FAILED and quotes the server", () => {
      assert.match(text, /^FAILED/);
      assert.match(text, /HTTP 404: Model file not found/);
    });
  }

  console.log("\n=== 4. Genuinely idle is stated plainly and separately ===");
  {
    const text = describe({ active: false, downloads: [], partials: [] }, { models: [] });
    check("it says IDLE", () => {
      assert.match(text, /^IDLE/);
    });
    check("it says no half-finished file was left", () => {
      assert.match(text, /no half-finished file/i);
    });
    check("and that no models exist at all", () => {
      assert.match(text, /No models installed\./);
    });
  }

  console.log("\n=== 5. What is installed, and whether it can actually run ===");
  {
    const complete = describe({ downloads: [], partials: [] }, { models: [installed()] });
    check("a complete set says how many files it is", () => {
      assert.match(complete, /z_image_turbo-Q4_K\.gguf — 6\.7 GB — complete set of 3 files/);
    });
    const incomplete = describe({ downloads: [], partials: [] }, {
      models: [installed({
        size: "3.9 GB",
        sizeBytes: 4_144_643_440,
        setFileCount: 0,
        modelSet: { architecture: "z-image", vae: "ae.safetensors", textEncoder: "", complete: false, missing: ["a Qwen3-4B text encoder .gguf"], totalBytes: 4_495_916_400 },
      })],
    });
    check("an incomplete set names the missing file", () => {
      assert.match(incomplete, /INCOMPLETE/);
      assert.match(incomplete, /a Qwen3-4B text encoder \.gguf/);
    });
    check("an ordinary checkpoint is not called a set", () => {
      const plain = describe({ downloads: [], partials: [] }, {
        models: [{ filename: "dreamshaper_8.safetensors", sizeBytes: 2_147_483_648, size: "2.0 GB", modelSet: null }],
      });
      assert.match(plain, /single file/);
      assert.doesNotMatch(plain, /INCOMPLETE/);
    });
  }

  console.log("\n=== 6. It never invents a state ===");
  check("a malformed answer does not throw", () => {
    assert.doesNotThrow(() => describe(null, null));
    assert.doesNotThrow(() => describe({ downloads: "no" }, { models: 5 }));
  });
  check("an empty payload reads as idle, not as a crash", () => {
    assert.match(describe({}, {}), /IDLE/);
  });
  check("the tool is read-only", () => {
    // A status command that starts or cancels something would be a trap.
    const source = fs.readFileSync(TOOL, "utf8");
    assert.doesNotMatch(source, /method:\s*"POST"/);
    assert.doesNotMatch(source, /download-model/);
    assert.doesNotMatch(source, /cancel-download/);
    assert.doesNotMatch(source, /rmSync|unlink/);
  });
  check("it answers a question without needing the frontend", () => {
    assert.match(fs.readFileSync(TOOL, "utf8"), /\/api\/download-progress/);
  });

  console.log("\n=== 7. A server older than the checkout is not trusted ===");
  {
    // This is the real report from the owner's machine. After `git pull` under a
    // running app the process still answers from the code it booted with, and it
    // listed a complete Z-Image set as three unrelated single-file rows.
    const stale = tool.describeStaleness({
      process: { commit: "9c43936aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      source: { commit: "ba200043c327d3c380a711c1e562b99dd68e3fa3" },
      restartRequired: true,
    });
    check("it says the server is older than the code", () => {
      assert.ok(stale.length >= 2, `expected a warning, got ${JSON.stringify(stale)}`);
      assert.match(stale[0], /STALE SERVER/);
      assert.match(stale[0], /9c43936/);
      assert.match(stale[0], /ba20004/);
    });
    check("it says the list below is not the folder", () => {
      assert.match(stale.join("\n"), /older build's answer, not what the folder holds/);
    });
    check("it tells them to restart, in the command they already use", () => {
      assert.match(stale.join("\n"), /mac\.sh/);
    });
    check("a matched server says nothing at all", () => {
      assert.deepStrictEqual(tool.describeStaleness({
        process: { commit: "ba200043c3" },
        source: { commit: "ba200043c3" },
        restartRequired: false,
      }), []);
    });
    check("an unreachable health endpoint is not a failure", () => {
      assert.deepStrictEqual(tool.describeStaleness(null), []);
      assert.deepStrictEqual(tool.describeStaleness({}), []);
    });
    check("restartRequired alone is enough to warn", () => {
      // The two commits can agree (same checkout, edited files) while the process
      // still predates them; the flag is the server's own verdict, so believe it.
      const only = tool.describeStaleness({ restartRequired: true });
      assert.match(only[0], /STALE SERVER/);
    });
    check("the warning is printed before the lines it is about", () => {
      const source = fs.readFileSync(TOOL, "utf8");
      const warn = source.indexOf("describeStaleness(await ask");
      const report = source.indexOf("console.log(describeStatus(progress, models))");
      assert.ok(warn > 0 && report > 0 && warn < report, "a warning after the list reads as if the list is fine");
    });
    check("health is asked, so the tool can tell", () => {
      assert.match(fs.readFileSync(TOOL, "utf8"), /\/api\/health/);
    });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} model-status checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
