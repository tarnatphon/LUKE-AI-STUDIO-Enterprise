#!/usr/bin/env node
"use strict";

/**
 * A progress bar must show progress, and a clock.
 *
 * The owner sent a screenshot of Z-Image Turbo stuck at "Downloading / Preparing"
 * over an empty bar, captioned "Following redirect", with no percentage and no
 * time. Three faults in one card:
 *
 *   1. progress 0 rendered as the word "Preparing" — including during a redirect,
 *      which is a real step that can take seconds and is not "nothing yet";
 *   2. the only detail line was `speed`, so "Following redirect" was all that
 *      showed and the elapsed time — the thing that distinguishes slow from stuck,
 *      and what was actually asked for — did not appear anywhere;
 *   3. a three-file set restarts the bar three times, and the card only looked for
 *      the job named after the diffusion model, so it showed nothing at all while
 *      the 2.5 GB text encoder downloaded.
 *
 * Run: node scripts/validation/test-download-progress-label.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const MODULE = path.join(root, "app", "frontend", "src", "lib", "download-progress-label.mjs");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");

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

const MB = 1024 * 1024;
const job = (over = {}) => ({
  id: "image:z_image_turbo-Q4_K.gguf",
  active: true,
  filename: "z_image_turbo-Q4_K.gguf",
  progress: 42,
  speed: "12.4 MB/s",
  eta: 40,
  totalBytes: 4000 * MB,
  downloadedBytes: 1700 * MB,
  error: null,
  startedAt: 1_000_000,
  ...over,
});

async function main() {
  const { describeDownload, formatElapsed } = await import(pathToFileURL(MODULE).href);

  console.log("=== 1. The screenshot's exact state is no longer silent ===");
  {
    // What was on screen: "Downloading ... Preparing / Following redirect".
    const live = describeDownload(job({ progress: 0, speed: "Following redirect", downloadedBytes: 0, totalBytes: 0 }), 1_000_000 + 12_000);
    check("a redirect says it is connecting, not Preparing", () => {
      // Asserted exactly: "Starting…" would also be better than "Preparing", but
      // connecting to a host is what a redirect is doing, and the two states are
      // worth telling apart — one is our own setup, the other is a remote hop.
      assert.doesNotMatch(live.label, /Preparing/);
      assert.strictEqual(live.label, "Connecting…");
    });
    check("it shows that time is passing", () => {
      assert.match(live.detail, /12s elapsed/);
    });
    check("and it does not print a fake 0.0 MB/s", () => {
      assert.doesNotMatch(live.detail, /0\.0 MB\/s/);
    });
  }

  console.log("=== 2. A real transfer shows percent, size, elapsed and remaining ===");
  {
    const live = describeDownload(job(), 1_000_000 + 65_000);
    check("the percentage is the label", () => {
      assert.strictEqual(live.label, "42%");
    });
    check("bytes are shown against the total", () => {
      assert.match(live.detail, /1\.7 GB of 3\.9 GB/);
    });
    check("elapsed time is shown", () => {
      assert.match(live.detail, /1m 5s elapsed/);
    });
    check("remaining time is shown", () => {
      assert.match(live.detail, /40s left/);
    });
    check("speed is kept", () => {
      assert.match(live.detail, /12\.4 MB\/s/);
    });
  }

  console.log("\n=== 3. Unknown size is not 0% ===");
  {
    const unknown = describeDownload(job({ progress: -1, totalBytes: 0 }), 1_000_000 + 5000);
    check("progress -1 reads as Downloading, not 0%", () => {
      assert.strictEqual(unknown.label, "Downloading");
      assert.doesNotMatch(unknown.label, /%/);
    });
    check("the bar stays at 0 rather than jumping", () => {
      assert.strictEqual(unknown.percent, 0);
    });
    check("bytes received are still reported", () => {
      assert.match(unknown.detail, /1\.7 GB received/);
    });
  }

  console.log("\n=== 4. The clock ===");
  check("seconds, minutes and hours read correctly", () => {
    assert.strictEqual(formatElapsed(0), "0s");
    assert.strictEqual(formatElapsed(9), "9s");
    assert.strictEqual(formatElapsed(59), "59s");
    assert.strictEqual(formatElapsed(60), "1m");
    assert.strictEqual(formatElapsed(95), "1m 35s");
    assert.strictEqual(formatElapsed(3600), "1h");
    assert.strictEqual(formatElapsed(3900), "1h 5m");
  });
  check("no clock before a second has passed", () => {
    // "0s elapsed" flashing immediately is noise.
    const early = describeDownload(job({ progress: 1 }), 1_000_000 + 400);
    assert.doesNotMatch(early.detail, /elapsed/);
  });
  check("a job with no start time does not print nonsense", () => {
    const old = describeDownload(job({ startedAt: null }), 1_000_000);
    assert.doesNotMatch(old.detail, /NaN|elapsed/);
  });
  check("a negative clock is clamped", () => {
    const skewed = describeDownload(job(), 999_000);
    assert.doesNotMatch(skewed.detail, /-/);
  });

  console.log("\n=== 5. Missing or odd input ===");
  check("no job reads as Preparing, the one legitimate use", () => {
    assert.strictEqual(describeDownload(null).label, "Preparing");
    assert.strictEqual(describeDownload(undefined).label, "Preparing");
  });
  check("a 100% job says 100%, not Done", () => {
    assert.strictEqual(describeDownload(job({ progress: 100 })).label, "100%");
  });
  check("over 100 is clamped", () => {
    assert.strictEqual(describeDownload(job({ progress: 140 })).label, "100%");
  });
  check("a string progress is coerced, not concatenated", () => {
    assert.strictEqual(describeDownload(job({ progress: "55" })).label, "55%");
  });

  console.log("\n=== 6. Wired into every card, including the set's other files ===");
  const manager = fs.readFileSync(MANAGER, "utf8");
  check("the component uses the shared helper, not its own copy", () => {
    assert.match(manager, /describeDownload as describeDownloadJob/);
    assert.doesNotMatch(manager, /"Preparing"\}\)/);
  });
  check("every progress card is updated", () => {
    const uses = (manager.match(/describeDownloadJob\(/g) || []).length;
    assert.ok(uses >= 6, `expected the helper in all three cards, found ${uses} uses`);
  });
  check("the library card looks for the set's companion files too", () => {
    // The 2.5 GB encoder is most of the wait; the card showed nothing during it.
    const at = manager.indexOf("const downloadJob = getDownloadJob(");
    assert.ok(at > 0);
    const block = manager.slice(at, at + 400);
    assert.match(block, /model\.requiredFiles/, "the companion downloads must count as this model");
    assert.match(block, /\.map\(\(file\) => file\.filename\)/);
  });
  check("the server reports when each job started", () => {
    const server = fs.readFileSync(path.join(root, "scripts", "server", "serve.cjs"), "utf8");
    assert.match(server, /startedAt: Date\.now\(\)/, "a job must record its start");
    assert.match(server, /startedAt: job\.startedAt \|\| null/, "and pass it through the summary");
  });
  check("a redirect keeps the original start time", () => {
    const server = fs.readFileSync(path.join(root, "scripts", "server", "serve.cjs"), "utf8");
    const at = server.indexOf("startedAt: redirectCount > 0");
    assert.ok(at > 0, "a redirect is the same transfer, not a new one");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} download-label checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
