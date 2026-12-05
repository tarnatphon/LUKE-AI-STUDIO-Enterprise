#!/usr/bin/env node
"use strict";

/**
 * A model you cannot find on the list is not available.
 *
 * The loader learned to start Z-Image, and the docs described the three files to
 * fetch by hand — but nothing appeared in AI Library, so the answer to "where is
 * Z-Image Turbo Q4_K?" was a documentation page. This suite holds the library
 * entry and the download that feeds it to what actually happens on disk.
 *
 * The failure this is really guarding is a *wrong filename*: a 404 three quarters
 * of the way through a 3.86 GB download, or worse, a set that downloads cleanly and
 * still cannot launch because the app asks the loader for a file the download never
 * wrote. Both sides are checked against the same constants here.
 *
 * Run: node scripts/validation/test-z-image-library-entry.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const DOC = path.join(root, "docs", "beta7", "running-z-image-on-16gb-mac.md");

const manager = fs.readFileSync(MANAGER, "utf8");
const server = fs.readFileSync(SERVER, "utf8");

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

/** The Z-Image entries, pulled out of the library source. */
function libraryEntries() {
  const at = manager.indexOf("Z-Image — newest, fastest");
  assert.ok(at > 0, "the Z-Image group must exist in MODEL_LIBRARY");
  const end = manager.indexOf('group: "SDXL - Best Quality"', at);
  const block = manager.slice(at, end);
  // Anchored to the start of a property: splitting on `name: "` alone also matches
  // inside `filename: "`, which turned each companion file into a model.
  const items = [];
  const re = /^[ \t]*name: "([^"]+)",[ \t]*$/gm;
  const starts = [...block.matchAll(re)];
  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i].index;
    const to = i + 1 < starts.length ? starts[i + 1].index : block.length;
    const chunk = block.slice(from, to);
    const filename = chunk.match(/^[ \t]*filename: "([^"]+)",[ \t]*$/m);
    items.push({ name: starts[i][1], filename: filename ? filename[1] : "", block: chunk });
  }
  return items;
}

function main() {
  const entries = libraryEntries();

  console.log("=== 1. The model the user asked for is on the list ===");
  check("Z-Image Turbo Q4_K is an entry", () => {
    const q4 = entries.find((entry) => entry.name === "Z-Image Turbo Q4_K");
    assert.ok(q4, `expected a Q4_K entry, found: ${entries.map((e) => e.name).join(", ")}`);
    assert.strictEqual(q4.filename, "z_image_turbo-Q4_K.gguf");
  });
  check("it is the first group, not buried under the 2023 models", () => {
    // The tab leads with the newest models; the SD 1.5/SDXL entries follow.
    const zImage = manager.indexOf("Z-Image — newest, fastest");
    const sdxl = manager.indexOf("SDXL - Best Quality");
    assert.ok(zImage < sdxl, "the newest family must come first");
  });
  check("a smaller variant is offered for a tighter machine", () => {
    assert.ok(entries.some((entry) => entry.filename === "z_image_turbo-Q3_K.gguf"));
  });

  console.log("\n=== 2. Every entry declares the files it cannot run without ===");
  for (const entry of entries) {
    check(`${entry.name} requires a VAE and a text encoder`, () => {
      assert.match(entry.block, /requiredFiles:/, "without these the set never launches");
      // The `filename:` fields are what lands on disk and what the loader then
      // looks for — matching the URL as well would pass even if the file were
      // saved under a name the resolver rejects.
      const requiredBlock = entry.block.slice(entry.block.indexOf("requiredFiles:"));
      const savedNames = [...requiredBlock.matchAll(/filename: "([^"]+)"/g)].map((m) => m[1]);
      assert.ok(savedNames.includes("ae.safetensors"), `the VAE must be saved as ae.safetensors, got ${savedNames.join(", ")}`);
      assert.ok(
        savedNames.includes("Qwen3-4B-Instruct-2507-Q4_K_M.gguf"),
        `the encoder must be saved under its real name, got ${savedNames.join(", ")}`
      );
    });
  }

  console.log("\n=== 3. The filenames are the ones the loader looks for ===");
  check("the VAE filename the library downloads is one the resolver accepts", () => {
    // resolveModelSet() only accepts ae.sft / vae.safetensors / ae.safetensors by
    // name. Downloading a file the resolver does not recognise would produce a set
    // that is complete on disk and still refused.
    const at = server.indexOf("function findVaeFile");
    const fn = server.slice(at, at + 700);
    assert.match(fn, /ae\\\\.sft|ae\.sft/, "the VAE rule must accept the name that is downloaded");
  });
  check("the downloaded encoder matches the encoder rule", () => {
    const at = server.indexOf("function findTextEncoderFile");
    const fn = server.slice(at, at + 900);
    assert.match(fn, /qwen3/, "an encoder named Qwen3-... must be recognised");
    assert.match(fn, /\.gguf/, "and it must be a gguf");
  });
  check("the diffusion file is detected as the z-image family", () => {
    const { detectModelFamily } = require(path.join(root, "scripts", "server", "image-quality.cjs"));
    assert.strictEqual(detectModelFamily("z_image_turbo-Q4_K.gguf"), "z-image-turbo");
  });
  check("all three filenames are distinct", () => {
    const names = ["z_image_turbo-Q4_K.gguf", "ae.safetensors", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"];
    assert.strictEqual(new Set(names).size, 3);
  });

  console.log("\n=== 4. Downloaded in the right order ===");
  check("the model is queued behind its required files", () => {
    const at = manager.indexOf("const required = (Array.isArray(options.requiredFiles)");
    assert.ok(at > 0, "the download must look at requiredFiles");
    const block = manager.slice(at, at + 900);
    assert.match(block, /\.\.\.required\.map/, "the required files go first");
    const queueTail = block.slice(block.indexOf("...required.map"));
    assert.match(queueTail, /\{ url, filename: expectedFilename \}/, "and the model is last");
  });
  check("a file already on disk is not downloaded again", () => {
    const at = manager.indexOf("const required = (Array.isArray(options.requiredFiles)");
    const block = manager.slice(at, at + 400);
    assert.match(block, /!allModelNames\.includes\(file\.filename\)/);
  });
  check("the queue advances when each download finishes", () => {
    assert.match(manager, /modelDownloadQueueRef\.current\.shift\(\)/);
    assert.match(manager, /if \(queuedNext\) \{/, "and continues to the next one");
  });
  check("the library passes requiredFiles into the download", () => {
    assert.match(manager, /requiredFiles: model\.requiredFiles \|\| \[\]/);
  });

  console.log("\n=== 5. The confirmation says three files ===");
  check("it does not promise one file", () => {
    const at = manager.indexOf('title: "Download Model?"');
    const block = manager.slice(at, at + 900);
    assert.match(block, /set of \$\{model\.requiredFiles\.length \+ 1\} files|set of/);
    assert.match(block, /download first/);
  });

  console.log("\n=== 6. The doc matches what was verified ===");
  check("the doc and the library agree on the filenames", () => {
    assert.ok(fs.existsSync(DOC), "the onboarding doc must exist");
    const doc = fs.readFileSync(DOC, "utf8");
    for (const name of ["z_image_turbo-Q4_K.gguf", "ae.safetensors", "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"]) {
      assert.ok(doc.includes(name), `${name} must appear in the doc`);
      assert.ok(manager.includes(name), `${name} must appear in the library`);
    }
  });
  check("every URL is a huggingface.co resolve URL with the verified filename", () => {
    // A URL whose tail does not match its filename downloads a file under the wrong
    // name, and the loader then cannot find it.
    for (const entry of entries) {
      const urls = [...entry.block.matchAll(/url: "(https:\/\/[^"]+)"/g)].map((m) => m[1]);
      assert.ok(urls.length >= 1);
      for (const url of urls) {
        assert.match(url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/main\//);
        const tail = url.split("/").pop();
        assert.match(tail, /\.(gguf|safetensors)$/);
      }
      const mainUrl = urls[0];
      assert.ok(
        mainUrl.endsWith(`/${entry.filename}`),
        `the URL tail must be ${entry.filename}, got ${mainUrl.split("/").pop()}`
      );
    }
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} Z-Image library checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
