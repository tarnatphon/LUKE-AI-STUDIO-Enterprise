#!/usr/bin/env node
"use strict";

/**
 * "How come the file size 6.7 GB is different to downloads size?"
 *
 * The owner's screenshot showed, on one card:
 *
 *   File size: approx. 6.7 GB total
 *   Downloading                                    87%
 *   14.3 MB/s • 284.1 MB of 319.8 MB • 52s elapsed • 3s left
 *
 * Both numbers were right. The bar tracked the *current file* — the 335 MB VAE —
 * while the card above it described the set of three files. Worse, the bar
 * restarted from 0% for each file, so what looked like "0 to 100%" was three
 * separate runs in sequence, and the 6.7 GB the card promised was never the
 * denominator of anything.
 *
 * These checks exist because the mismatch is not cosmetic: it is the difference
 * between "the app is stuck" and "you are 4% into 6.7 GB".
 *
 * Run: node scripts/validation/test-download-set-progress.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..", "..");
const MODULE = path.join(root, "app", "frontend", "src", "lib", "download-set-progress.mjs");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");

// Binary, as the server prints sizes.
const GB = 1024 ** 3;
const MB = 1024 ** 2;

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

/** The Z-Image Q4_K set exactly as ModelManager declares it. */
const FILES = [
  { filename: "ae.safetensors", label: "the VAE (ae.safetensors)", expectedBytes: 335_299_812 },
  { filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", label: "the Qwen3-4B text encoder", expectedBytes: 2.47 * GB },
  { filename: "z_image_turbo-Q4_K.gguf", label: "Z-Image Turbo Q4_K", expectedBytes: 3.86 * GB },
];

const T0 = 1_700_000_000_000;

function vaeJob(over = {}) {
  return {
    id: "image:ae.safetensors",
    filename: "ae.safetensors",
    active: true,
    progress: 87,
    speed: "14.3 MB/s",
    totalBytes: 319.8 * MB,
    downloadedBytes: 284.1 * MB,
    startedAt: T0,
    ...over,
  };
}

async function main() {
  const { describeSetDownload, formatSize, formatDuration, pickSetOwner } = await import(pathToFileURL(MODULE).href);

  console.log("=== 1. The screenshot's numbers now agree ===");
  {
    const result = describeSetDownload({ files: FILES, jobs: [vaeJob()], done: [], now: T0 + 52_000 });
    check("the denominator is the set, not the file", () => {
      assert.match(result.detail, /of 6\.6 GB/);
    });
    check("the numerator is bytes done across the set", () => {
      // 284.1 MB of the VAE, and nothing else started.
      assert.match(result.detail, /284\.1 MB of 6\.6 GB/);
    });
    check("the percentage is the set's, and is small", () => {
      // The card used to say 87% when 4% of the download had happened.
      assert.ok(result.percent < 6, `expected ~4%, got ${result.percent}`);
      assert.strictEqual(result.label, `${Math.round(result.percent)}%`);
    });
    check("it shows the total the headline promises", () => {
      assert.strictEqual(formatSize(result.totalExpected), "6.6 GB");
    });
    check("elapsed time covers the whole set", () => {
      assert.match(result.detail, /52s elapsed/);
    });
    check("the ETA covers the whole set, not the last file", () => {
      // 14.3 MB/s over the remaining ~6.4 GB is minutes, not the 3s the file ETA said.
      assert.ok(result.eta > 300, `expected minutes, got ${result.eta}s`);
      assert.match(result.detail, /\d+m \d+s left/);
    });
  }

  console.log("\n=== 2. Which file is moving is named, not guessed ===");
  {
    const result = describeSetDownload({ files: FILES, jobs: [vaeJob()], done: [], now: T0 + 52_000 });
    check("the stage names the file in the card's own words", () => {
      assert.match(result.stage, /the VAE \(ae\.safetensors\)/);
    });
    check("and says which of how many", () => {
      assert.strictEqual(result.step, 1);
      assert.strictEqual(result.steps, 3);
    });
  }

  console.log("\n=== 3. The bar moves through the set without restarting ===");
  {
    // VAE finished, encoder just started. The bar must not fall back to ~0%.
    // TWO jobs this time: the VAE finished, the encoder is running. (An earlier
    // version of this check passed only the encoder, so the VAE looked untouched
    // and the stage read "next: the VAE" — the test was wrong, not the module.)
    const afterVae = describeSetDownload({
      files: FILES,
      jobs: [
        vaeJob({ active: false, progress: 100, downloadedBytes: 319.8 * MB }),
        {
          id: "image:Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
          filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
          active: true,
          progress: 4,
          speed: "20.0 MB/s",
          totalBytes: 2.47 * GB,
          downloadedBytes: 100 * MB,
          startedAt: T0 + 52_000,
        },
      ],
      done: [],
      now: T0 + 57_000,
    });
    check("the finished VAE stays counted", () => {
      assert.ok(afterVae.percent > 4, `expected more than the VAE alone, got ${afterVae.percent}`);
    });
    check("progress is the sum of both files", () => {
      // Real bytes, not the round numbers in the prose: 319.8 MB of VAE done plus
      // 100 MB of encoder, over the 6.6 GB the card promises.
      const done = 335_299_812 + 100 * MB;
      const total = 335_299_812 + 2.47 * GB + 3.86 * GB;
      const expected = (done / total) * 100;
      assert.ok(Math.abs(afterVae.percent - expected) < 0.2, `${afterVae.percent} vs ${expected}`);
    });
    check("the stage moves to the encoder", () => {
      assert.match(afterVae.stage, /Qwen3-4B text encoder/);
      assert.strictEqual(afterVae.step, 2);
    });
  }
  {
    // Everything done: the bar must reach 100% of the set and stop.
    const all = describeSetDownload({ files: FILES, jobs: [], done: FILES.map((f) => f.filename), now: T0 });
    check("a complete set reads 100%", () => {
      assert.strictEqual(all.label, "100%");
      assert.strictEqual(Math.round(all.percent), 100);
    });
    check("and shows no time left", () => {
      assert.doesNotMatch(all.detail, /left/);
    });
  }

  console.log("\n=== 4. Sizes are the card's units ===");
  {
    check("sizes match the server's own formatBytes", () => {
      // Binary, like every other size this app prints. Decimal GB here made the
      // set total 6.2 GB while the card headlined 6.7 — the original complaint.
      assert.strictEqual(formatSize(335_299_812), "319.8 MB");
      assert.strictEqual(formatSize(319.8 * MB), "319.8 MB");
      assert.strictEqual(formatSize(3.86 * GB), "3.9 GB");
      assert.strictEqual(formatSize(0), "0 MB");
    });
    check("durations read naturally", () => {
      assert.strictEqual(formatDuration(52), "52s");
      assert.strictEqual(formatDuration(447), "7m 27s");
      assert.strictEqual(formatDuration(3600), "1h 0m");
    });
  }

  console.log("\n=== 5. Nothing is invented ===");
  {
    check("no files means no aggregate", () => {
      assert.strictEqual(describeSetDownload({ files: [], jobs: [vaeJob()] }), null);
      assert.strictEqual(describeSetDownload({}), null);
    });
    check("a set nobody has touched is left to the ordinary card", () => {
      assert.strictEqual(describeSetDownload({ files: FILES, jobs: [], done: [] }), null);
    });
    check("an unknown file size refuses to total", () => {
      const partial = describeSetDownload({
        files: [{ filename: "a.gguf", expectedBytes: 0 }, { filename: "b.gguf", expectedBytes: 1e9 }],
        jobs: [{ filename: "b.gguf", active: true, totalBytes: 1e9, downloadedBytes: 1e8 }],
      });
      assert.strictEqual(partial, null, "a guessed denominator is the bug, not the fix");
    });
    check("a speed that is not a number does not produce a fake ETA", () => {
      const result = describeSetDownload({
        files: FILES,
        jobs: [vaeJob({ speed: "Following redirect" })],
        done: [],
        now: T0 + 10_000,
      });
      assert.strictEqual(result.eta, 0);
      assert.doesNotMatch(result.detail, /left/);
      assert.doesNotMatch(result.detail, /redirect/i);
    });
    check("phase 1 (starting) does not read as 0%", () => {
      const result = describeSetDownload({
        files: FILES,
        jobs: [vaeJob({ progress: 0, downloadedBytes: 0, speed: "Following redirect" })],
        done: [],
        now: T0,
      });
      assert.strictEqual(result.label, "Starting…");
    });
  }

  console.log("\n=== 6. The card totals the same three files it downloads ===");
  const manager = fs.readFileSync(MANAGER, "utf8");
  {
    check("the card uses the set aggregate", () => {
      assert.match(manager, /describeSetDownload\(/);
      assert.match(manager, /setProgress \? setProgress\.percent/);
    });
    check("every companion of both quants carries a byte size", () => {
      // Two quants x (VAE + encoder). A missing one makes the aggregate refuse to
      // total, and the bar silently falls back to single-file progress.
      const sizes = manager.match(/expectedBytes: (?:[\d_]+|2\.47 \* 1024 \*\* 3)/g) || [];
      assert.strictEqual(sizes.length, 4, `both quants need both sizes, found ${sizes.length}`);
      assert.match(manager, /expectedBytes: 335_299_812/);
    });
    check("the diffusion file has its own size for the total", () => {
      assert.strictEqual((manager.match(/modelBytes: /g) || []).length, 2);
      assert.match(manager, /modelBytes: 3\.86 \* 1024 \*\* 3/);
    });
    check("the headline equals the sum of its three pieces", () => {
      // 3.86 + 319.8 MB + 2.47 bits, in binary GB, must print as the headline.
      const total = 3.86 * 1024 ** 3 + 335_299_812 + 2.47 * 1024 ** 3;
      assert.strictEqual(formatSize(total), "6.6 GB");
      assert.match(manager, /approxSize: "6\.6 GB total"/, "the headline must not be a fourth, rounded-up number");
    });
    check("the stage line is rendered", () => {
      assert.match(manager, /setProgress\.stage/);
    });
    check("the step counter is rendered", () => {
      assert.match(manager, /setProgress\.step\}\/\$\{setProgress\.steps/);
    });
  }

  console.log("\n=== 7. Two quants sharing one VAE do not both claim the download ===");
  {
    // "why q4 -q3 download at the same time I click on q4 not both" — clicking one
    // made both cards show "Downloading", because the shared VAE matched both.
    const MODELS = [
      { filename: "z_image_turbo-Q4_K.gguf", requiredFiles: [{ filename: "ae.safetensors" }, { filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf" }] },
      { filename: "z_image_turbo-Q3_K.gguf", requiredFiles: [{ filename: "ae.safetensors" }, { filename: "Qwen3-4B-Instruct-2507-Q4_K_M.gguf" }] },
    ];
    const vaeJob = [{ filename: "ae.safetensors", active: true }];

    check("only one card owns a shared companion download", () => {
      assert.strictEqual(pickSetOwner(MODELS, vaeJob), "z_image_turbo-Q4_K.gguf");
    });
    check("clicking Q4 gives the download to Q4", () => {
      assert.strictEqual(pickSetOwner(MODELS, vaeJob, "z_image_turbo-Q4_K.gguf"), "z_image_turbo-Q4_K.gguf");
    });
    check("clicking Q3 gives it to Q3, not to whichever is first", () => {
      assert.strictEqual(pickSetOwner(MODELS, vaeJob, "z_image_turbo-Q3_K.gguf"), "z_image_turbo-Q3_K.gguf");
    });
    check("the model's own file outranks a shared companion", () => {
      // Q3's own gguf is moving, so Q3 owns it even though the VAE also matches Q4.
      const jobs = [...vaeJob, { filename: "z_image_turbo-Q3_K.gguf", active: true }];
      assert.strictEqual(pickSetOwner(MODELS, jobs), "z_image_turbo-Q3_K.gguf");
    });
    check("nothing downloading means no owner", () => {
      assert.strictEqual(pickSetOwner(MODELS, []), null);
      assert.strictEqual(pickSetOwner(MODELS, [{ filename: "other.gguf", active: false }]), null);
    });
    check("a model with no companions still owns its own download", () => {
      const plain = [{ filename: "DreamShaperXL.safetensors" }];
      assert.strictEqual(pickSetOwner(plain, [{ filename: "DreamShaperXL.safetensors", active: true }]), "DreamShaperXL.safetensors");
    });
    check("an ownership list that does not contain the target is not obeyed blindly", () => {
      // After a tab switch the clicked model may not be on screen; fall back to the
      // shared rule rather than naming a card that is not rendered.
      assert.strictEqual(pickSetOwner(MODELS, vaeJob, "something-not-listed.gguf"), "z_image_turbo-Q4_K.gguf");
    });
    check("the card checks ownership before claiming", () => {
      const source = fs.readFileSync(MANAGER, "utf8");
      assert.match(source, /const owned = !downloadOwner \|\| downloadOwner === model\.filename/);
      assert.match(source, /const downloading = Boolean\(downloadJob\?\.active\) && owned/);
    });
  }

  console.log("\n=== 8. A dropped connection says what happened ===");
  {
    const server = fs.readFileSync(path.join(root, "scripts", "server", "serve.cjs"), "utf8");
    check("it names the file that was interrupted", () => {
      assert.match(server, /connection dropped while downloading \$\{filename\}/);
    });
    check("it includes how far it got", () => {
      assert.match(server, /formatBytes\(downloadedBytes\)/);
    });
    check("it no longer tells them the file is corrupt", () => {
      // "Delete and retry the model download" was wrong: the partial is gone on
      // failure and preserved on purpose, so there is nothing to delete.
      assert.doesNotMatch(server, /Download interrupted before \$\{filename\} finished/);
    });
    check("it offers the retry that actually works", () => {
      assert.match(server, /click Download again and it carries on/);
    });
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} set-progress checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
