#!/usr/bin/env node
"use strict";

/**
 * How much memory a loaded image model is *actually* using.
 *
 * The pre-flight budget learned to count a set's three files. The accounting that
 * runs *after* a load did not: it measured the diffusion model and nothing else, so
 * Z-Image reported 3.86 GB in use while 6.69 GB was resident.
 *
 * That number is not a label. `makeRoomForLoad` reads it to decide whether a chat
 * model can be loaded alongside the image model, and the Library card shows it as
 * the answer to "what is using my memory". Understating it by a third means the app
 * says there is room when there is not, and the consequence arrives as an
 * out-of-memory kill partway through a generation rather than as a refusal.
 *
 * Run: node scripts/validation/test-model-set-resident-memory.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const SERVER = path.join(root, "scripts", "server", "serve.cjs");
const source = fs.readFileSync(SERVER, "utf8");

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-mem-"));
  for (const [name, size] of Object.entries(files)) {
    const fd = fs.openSync(path.join(dir, name), "w");
    fs.ftruncateSync(fd, Math.round(size));
    fs.closeSync(fd);
  }
  return dir;
}

/** One function's source, from its `function` keyword to its closing brace. */
function sliceFunction(text, start) {
  const open = text.indexOf("{", start);
  assert.ok(open > start, "the function must have a body");
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces while reading a function");
}

/** The resolver plus the two estimators, run against a real folder. */
function loadInternals(modelsDir) {
  const start = source.indexOf("// ── Multi-file model sets");
  const end = source.indexOf("function getModelLoadIssue(modelPath) {");
  // estimateImageModelBytes lives with the other memory helpers, not in the set
  // section — read it from its own source so a change there is picked up.
  const helperAt = source.indexOf("function estimateImageModelBytes");
  assert.ok(helperAt > 0, "estimateImageModelBytes must exist");
  // Extracted by brace matching, not by hunting for a line inside the body: the
  // first version searched for `return Math.max`, so removing that line (exactly
  // the regression this suite is for) made the slice run to the end of the file
  // and the test crashed instead of failing.
  const helper = sliceFunction(source, helperAt);

  const { detectModelFamily } = require(path.join(root, "scripts", "server", "image-quality.cjs"));
  const factory = new Function(
    "fs", "path", "MODELS", "detectModelFamily", "getPathSize", "formatBytes", "pathInside", "LLM_MODELS",
    `${source.slice(start, end)}
     // A set's total equals the sum of its parts, so measuring "normally" would
     // return the same bytes and make the assertion meaningless. Measuring one
     // named file is what the old accounting effectively did.
     function estimateModelBytes(p) {
       const base = path.basename(String(p || ""));
       return getPathSize(path.join(MODELS, base));
     }
     ${helper}
     return { resolveModelSet, estimateModelBytes, estimateImageModelBytes };`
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

function main() {
  console.log("=== 1. A set is measured as the whole set ===");
  {
    const dir = makeModels({
      "z_image_turbo-Q4_K.gguf": 3.86 * GB,
      "ae.safetensors": 335 * MB,
      "Qwen3-4B-Instruct-2507-Q4_K_M.gguf": 2.5 * GB,
    });
    const m = loadInternals(dir);
    const full = path.join(dir, "z_image_turbo-Q4_K.gguf");
    check("the diffusion file alone is 3.86 GB", () => {
      const own = m.estimateModelBytes(full);
      assert.ok(Math.abs(own / GB - 3.86) < 0.05, `got ${(own / GB).toFixed(2)} GB`);
    });
    check("the resident figure is the whole set, not one file", () => {
      const bytes = m.estimateImageModelBytes(full);
      assert.ok(bytes > 6.5 * GB, `expected ~6.7 GB, got ${(bytes / GB).toFixed(2)} GB`);
    });
    check("it does not go the other way and overshoot", () => {
      // A set is three files, not three files plus the same file again.
      const bytes = m.estimateImageModelBytes(full);
      const set = m.resolveModelSet("z_image_turbo-Q4_K.gguf");
      assert.strictEqual(bytes, set.totalBytes);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 2. A single checkpoint is measured exactly as before ===");
  {
    const dir = makeModels({ "sdxl_juggernaut_v9.safetensors": 6.6 * GB });
    const m = loadInternals(dir);
    check("its own size is its size", () => {
      const file = path.join(dir, "sdxl_juggernaut_v9.safetensors");
      assert.strictEqual(m.estimateImageModelBytes(file), m.estimateModelBytes(file));
    });
    check("no set, no inflation", () => {
      assert.strictEqual(m.resolveModelSet("sdxl_juggernaut_v9.safetensors"), null);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 3. An incomplete set is measured as what is on disk ===");
  {
    // Downloading the encoder last is the normal case. While it is missing the
    // machine genuinely holds less, and claiming the full total would refuse loads
    // that would have worked.
    const dir = makeModels({ "z_image_turbo-Q4_K.gguf": 3.86 * GB, "ae.safetensors": 335 * MB });
    const m = loadInternals(dir);
    check("it reports the file that is there", () => {
      const file = path.join(dir, "z_image_turbo-Q4_K.gguf");
      const bytes = m.estimateImageModelBytes(file);
      assert.ok(Math.abs(bytes / GB - 3.86) < 0.05, `got ${(bytes / GB).toFixed(2)} GB`);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 4. Every place that records image memory uses it ===");
  check("the loading mark does", () => {
    assert.match(source, /imageModelLoadingBytes = estimateImageModelBytes\(imageLoadPath\)/);
  });
  check("the ready mark does", () => {
    const at = source.indexOf("imageModelResidentBytes = estimateImageModelBytes(");
    assert.ok(at > 0, "becoming ready must record the whole set");
  });
  check("the load-complete log line does", () => {
    const at = source.indexOf('"model files processing completed"');
    const block = source.slice(at, at + 500);
    assert.match(block, /estimateImageModelBytes/);
  });
  check("no site still measures the diffusion file alone", () => {
    // The regression this suite exists for: three of four sites were converted and
    // the fourth quietly reported a third less.
    const suspects = source.match(/imageModel(?:Loading|Resident)Bytes = estimateModelBytes\(/g) || [];
    assert.deepStrictEqual(suspects, [], `these still under-report: ${suspects.join(", ")}`);
  });

  console.log("\n=== 5. The number the user reads ===");
  check("the Library card's breakdown uses the corrected figure", () => {
    // residentModelBreakdown feeds 'what is using my memory'.
    const at = source.indexOf("const imageBytes = Number(imageModelResidentBytes)");
    assert.ok(at > 0);
  });
  check("make-room reads the same figure", () => {
    // The decision to release the image model for a text load is made on it.
    const at = source.indexOf("sizeGb: bytesToGib(Number(imageModelResidentBytes) || 0)");
    assert.ok(at > 0, "the release candidate must advertise the real size");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} resident-memory checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
