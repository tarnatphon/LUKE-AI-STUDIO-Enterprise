#!/usr/bin/env node
"use strict";

/**
 * A set of files is one row in AI Library, and its size is the whole set.
 *
 * After downloading Z-Image the image tab listed three rows —
 * `z_image_turbo-Q4_K.gguf`, `ae.safetensors` and the Qwen encoder — because
 * /api/models lists files. Two of those three cannot be loaded, so two of the three
 * rows existed to fail. The loader learned to refuse a component in the previous
 * change; it did not stop the picker offering one.
 *
 * The size matters for the same reason. A set is 6.7 GB in memory while the
 * diffusion file alone is 3.9 GB, and a row that understates a load by a third is
 * what makes "it should fit" turn into a failed load on a 16 GB machine.
 *
 * Run: node scripts/validation/test-model-set-listing.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const API = path.join(root, "app", "frontend", "src", "services", "api.js");
const MANAGER = path.join(root, "app", "frontend", "src", "components", "ModelManager.jsx");

const source = fs.readFileSync(SERVER, "utf8");
const api = fs.readFileSync(API, "utf8");
const manager = fs.readFileSync(MANAGER, "utf8");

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

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function makeModels(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-set-"));
  for (const [name, size] of Object.entries(files)) {
    const fd = fs.openSync(path.join(dir, name), "w");
    fs.ftruncateSync(fd, Math.round(size));
    fs.closeSync(fd);
  }
  return dir;
}

/** The resolver, run for real against a temporary folder. */
function loadInternals(modelsDir) {
  const start = source.indexOf("// ── Multi-file model sets");
  const end = source.indexOf("function getModelLoadIssue(modelPath) {");
  const resolver = source.slice(start, end);
  const { detectModelFamily } = require(path.join(root, "scripts", "server", "image-quality.cjs"));
  const factory = new Function(
    "fs", "path", "MODELS", "detectModelFamily", "getPathSize", "formatBytes", "pathInside", "LLM_MODELS",
    `${resolver}
     return { resolveModelSet, isModelPart, isModelComponentFile, findTextEncoderFile };`
  );
  // The resolver also searches app/llm-models/ for a text encoder, so the
  // harness must give it that path rather than leave the name undefined.
  const LLM_MODELS = path.join(root, "app", "llm-models");
  return factory(
    fs, path, modelsDir, detectModelFamily,
    (target) => {
      try {
        const stat = fs.statSync(target);
        return stat.isFile() ? stat.size : 0;
      } catch (_) { return 0; }
    },
    (n) => `${n}`, (a, b) => true, LLM_MODELS
  );
}

const COMPLETE = {
  "z_image_turbo-Q4_K.gguf": 3.86 * GB,
  "ae.safetensors": 335 * MB,
  "Qwen3-4B-Instruct-2507-Q4_K_M.gguf": 2.5 * GB,
};

function main() {
  console.log("=== 1. The parts of a set are not models ===");
  {
    const dir = makeModels(COMPLETE);
    const m = loadInternals(dir);
    check("the VAE is a part, not a model", () => {
      assert.strictEqual(m.isModelPart("ae.safetensors"), true);
    });
    check("the text encoder is a part, not a model", () => {
      assert.strictEqual(m.isModelPart("Qwen3-4B-Instruct-2507-Q4_K_M.gguf"), true);
    });
    check("the diffusion model is the model", () => {
      assert.strictEqual(m.isModelPart("z_image_turbo-Q4_K.gguf"), false);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 2. An ordinary model is still an ordinary model ===");
  {
    // The rule that folds parts away must not fold away anything real. A folder
    // with only checkpoint-style weights is the path every existing user is on.
    const dir = makeModels({
      "sdxl_juggernaut_v9.safetensors": 6.6 * GB,
      "dreamshaper_8.safetensors": 2 * GB,
    });
    const m = loadInternals(dir);
    check("an SDXL checkpoint is not a part", () => {
      assert.strictEqual(m.isModelPart("sdxl_juggernaut_v9.safetensors"), false);
    });
    check("an SD 1.5 checkpoint is not a part", () => {
      assert.strictEqual(m.isModelPart("dreamshaper_8.safetensors"), false);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    // A GGUF text model in a folder with no diffusion model beside it must stay
    // listed: it is a chat model, not an encoder for a set that is not there.
    const dir = makeModels({ "qwen2.5-coder-7b-instruct-q4_k_m.gguf": 4.7 * GB });
    const m = loadInternals(dir);
    check("a lone gguf stays a model", () => {
      assert.strictEqual(m.isModelPart("qwen2.5-coder-7b-instruct-q4_k_m.gguf"), false);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 3. The set reports what it is and what it needs ===");
  {
    const dir = makeModels(COMPLETE);
    const m = loadInternals(dir);
    check("a complete set says so", () => {
      const set = m.resolveModelSet("z_image_turbo-Q4_K.gguf");
      assert.strictEqual(set.complete, true);
      assert.deepStrictEqual(set.missing, []);
    });
    check("its total is the whole set, not the diffusion file", () => {
      const set = m.resolveModelSet("z_image_turbo-Q4_K.gguf");
      assert.ok(set.totalBytes > 6.5 * GB, `expected ~6.7 GB, got ${(set.totalBytes / GB).toFixed(2)} GB`);
    });
    check("`complete` is a real field, not something callers compute", () => {
      // A caller reading a property the resolver never sets gets `undefined`, which
      // is silently false — that is how the set row lost its size once already.
      const at = source.indexOf("function resolveModelSet");
      const block = source.slice(at, at + 2600);
      assert.match(block, /complete: missing\.length === 0/);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = makeModels({ "z_image_turbo-Q4_K.gguf": 3.86 * GB, "ae.safetensors": 335 * MB });
    const m = loadInternals(dir);
    check("a half-downloaded set names the file it needs", () => {
      const set = m.resolveModelSet("z_image_turbo-Q4_K.gguf");
      assert.strictEqual(set.complete, false);
      assert.match(set.missing.join(" "), /Qwen3-4B/);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 4. The listing endpoint folds and sizes ===");
  check("it folds the parts before building rows", () => {
    const at = source.indexOf('req.url === "/api/models"');
    const block = source.slice(at, at + 2600);
    assert.match(block, /isModelPart/, "parts must be identified");
    assert.match(block, /filter\(\(filename\) => !setParts\.has\(filename\)\)/, "and removed from the list");
  });
  check("the diffusion model of a set is kept", () => {
    // Asserted on behaviour, not on the mechanism: a source-text regex passed even
    // when the guard inside isModelPart was disabled. The row existing is the
    // thing that matters — it is the only loadable file in the folder.
    const dir = makeModels(COMPLETE);
    const m = loadInternals(dir);
    assert.strictEqual(m.isModelPart("z_image_turbo-Q4_K.gguf"), false, "the set's own row must not be folded away");
    assert.strictEqual(m.isModelPart("ae.safetensors"), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  check("the row carries the set's total size", () => {
    const at = source.indexOf("info.modelSet = {");
    const block = source.slice(at, at + 1200);
    assert.match(block, /info\.sizeBytes = set\.totalBytes/);
    assert.match(block, /info\.size = formatBytes\(set\.totalBytes\)/);
  });
  check("an incomplete set keeps its own size, not a total it does not have", () => {
    const at = source.indexOf("info.sizeBytes = set.totalBytes");
    const block = source.slice(Math.max(0, at - 600), at);
    assert.match(block, /if \(set\.complete\) \{/, "the size override is conditional");
  });
  check("a model that is not a set cannot break the listing", () => {
    // The folder of every existing user is mostly non-sets; reading .complete off
    // null threw and the catch turned it into an empty list.
    const at = source.indexOf("info.modelSet");
    const block = source.slice(Math.max(0, at - 400), at + 300);
    assert.match(block, /if \(set\) \{|if \(set &&/, "the null case must be guarded");
  });

  console.log("\n=== 5. The UI can say it ===");
  check("modelSet survives normalizeModel", () => {
    assert.match(api, /modelSet: model\?\.modelSet/);
    assert.match(api, /setFileCount: Number\(model\?\.setFileCount\)/);
  });
  check("the row shows how many files it is", () => {
    assert.match(manager, /model\.setFileCount\} files/);
  });
  check("the row shows what is missing", () => {
    assert.match(manager, /needs \$\{model\.modelSet\.missing\.length\} more file/);
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} model-set listing checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
