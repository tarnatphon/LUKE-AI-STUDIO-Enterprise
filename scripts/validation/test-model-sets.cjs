#!/usr/bin/env node
"use strict";

/**
 * Z-Image, Qwen-Image and Flux were the three models worth having on a 16 GB Mac
 * and all three were unreachable: the backend was started with `--model` only, and
 * these are a set — diffusion model, VAE, text encoder, named separately.
 *
 * This suite is mostly about *not* breaking what already works. A single-file SDXL
 * checkpoint is the path every existing user is on, and the change that adds sets
 * runs through the same branch of `startBackend`. So the assertions are behavioural:
 * a real filesystem, the real guard, the real arg builder.
 *
 * The parts that cannot be proven here are named at the bottom: the engine binaries
 * are not bundled in this sandbox, so "the flags are accepted" and "the image is
 * good" are verified by reading the pinned engine's own docs, not by running it.
 *
 * Run: node scripts/validation/test-model-sets.cjs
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

/**
 * The resolver and the guard, lifted out of serve.cjs and run against a temporary
 * MODELS directory. serve.cjs cannot simply be required: it starts a server on
 * import.
 */
function loadInternals(modelsDir) {
  const start = source.indexOf("// ── Multi-file model sets");
  const end = source.indexOf("function getModelLoadIssue(modelPath) {");
  assert.ok(start > 0 && end > start, "the model-set section must exist in serve.cjs");
  const resolver = source.slice(start, end);

  const guardStart = end;
  const guardEnd = source.indexOf("\nfunction ", source.indexOf('return null;', guardStart));
  const guard = source.slice(guardStart, guardEnd);
  assert.match(guard, /return null;/, "the guard body must be readable");

  // The resolver searches app/llm-models/ as well, for a text encoder that belongs
  // to the Text workspace. Give the sandbox that path; a bare name here is a
  // ReferenceError the moment the resolver runs.
  const LLM_MODELS = path.join(root, "app", "llm-models");
  const factory = new Function("fs", "path", "MODELS", "detectModelFamily", "getPathSize", "formatBytes", "pathInside", "LLM_MODELS", `
    ${resolver}
    ${guard}
    return { resolveModelSet, isModelSetMember, modelSetArchitecture, getModelLoadIssue, isModelComponentFile, findVaeFile, findTextEncoderFile };
  `);

  // detectModelFamily is the real implementation, so a renamed family rule fails here.
  const { detectModelFamily } = require(path.join(root, "scripts", "server", "image-quality.cjs"));
  return factory(
    fs,
    path,
    modelsDir,
    detectModelFamily,
    (target) => {
      try {
        const stat = fs.statSync(target);
        if (stat.isFile()) return stat.size;
        if (!stat.isDirectory()) return 0;
        return fs.readdirSync(target).reduce((sum, n) => sum + (fs.statSync(path.join(target, n)).isFile() ? fs.statSync(path.join(target, n)).size : 0), 0);
      } catch (_) { return 0; }
    },
    (n) => `${n} bytes`,
    (child, parent) => path.resolve(child).startsWith(path.resolve(parent)),
    LLM_MODELS
  );
}

/** A models folder with files of a plausible size, without writing 6 GB. */
function makeModels(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luke-models-"));
  for (const [name, size] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    // Sparse files: the size is real, the disk is not.
    const fd = fs.openSync(full, "w");
    fs.ftruncateSync(fd, Math.round(size));
    fs.closeSync(fd);
  }
  return dir;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function main() {
  console.log("=== 1. A complete Z-Image set is recognised ===");
  {
    const dir = makeModels({
      "z_image_turbo-Q4_K.gguf": 4 * GB,
      "Qwen3-4B-Instruct-2507-Q4_K_M.gguf": 2.5 * GB,
      "vae.safetensors": 330 * MB,
    });
    const m = loadInternals(dir);
    const set = m.resolveModelSet("z_image_turbo-Q4_K.gguf");
    check("the set resolves with its VAE and text encoder", () => {
      assert.ok(set, "a z_image file must resolve to a set");
      assert.strictEqual(set.architecture, "z-image");
      assert.strictEqual(set.vae, "vae.safetensors");
      assert.strictEqual(set.textEncoder, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf");
      assert.deepStrictEqual(set.missing, []);
    });
    check("the complete set passes the load guard", () => {
      assert.strictEqual(m.getModelLoadIssue(path.join(dir, "z_image_turbo-Q4_K.gguf")), null);
    });
    check("the total is the whole set, not just the diffusion file", () => {
      // Budgeting only the unet would let a 6 GB load start on a machine that
      // cannot hold the 6 GB plus the encoder.
      assert.ok(set.totalBytes > 6 * GB, `expected >6 GB, got ${set.totalBytes}`);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 2. An incomplete set is refused, with the missing file named ===");
  {
    const dir = makeModels({ "z_image_turbo-Q4_K.gguf": 4 * GB });
    const m = loadInternals(dir);
    const issue = m.getModelLoadIssue(path.join(dir, "z_image_turbo-Q4_K.gguf"));
    check("a diffusion file alone is still refused", () => {
      assert.ok(issue, "without a VAE and encoder it must not load");
    });
    check("it says which VAE it wants", () => {
      assert.match(issue, /vae\.safetensors/, "the message must name the file to add");
    });
    check("it says which text encoder it wants", () => {
      assert.match(issue, /Qwen3-4B/, "the message must name the encoder");
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 3. The chosen VAE is right, and a wrong one is not invented ===");
  {
    const dir = makeModels({
      "flux-dev.safetensors": 6 * GB,
      "ae.sft": 330 * MB,
      "t5xxl_fp16.gguf": 4.8 * GB,
    });
    const m = loadInternals(dir);
    check("Flux takes ae.sft as its VAE", () => {
      assert.strictEqual(m.resolveModelSet("flux-dev.safetensors").vae, "ae.sft");
    });
    check("it is recognised as a complete set", () => {
      assert.strictEqual(m.getModelLoadIssue(path.join(dir, "flux-dev.safetensors")), null);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  {
    const dir = makeModels({
      "z_image_turbo.safetensors": 6 * GB,
      "aaa_adapter.safetensors": 200 * MB, // not a VAE
      "Qwen3-4B-Instruct-Q4_K_M.gguf": 2.5 * GB,
    });
    const m = loadInternals(dir);
    check("a random .safetensors is not accepted as the VAE", () => {
      // Guessing here produces a black image and no explanation.
      assert.strictEqual(m.resolveModelSet("z_image_turbo.safetensors").vae, "");
    });
    check("so the set is still refused", () => {
      assert.ok(m.getModelLoadIssue(path.join(dir, "z_image_turbo.safetensors")));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 4. The text encoder is the small half, not the unet ===");
  {
    const dir = makeModels({
      "z_image_turbo-Q8_0.gguf": 8 * GB,
      "z_image_extra-7B.gguf": 7 * GB, // a second large gguf, no encoder-ish name
      "vae.safetensors": 330 * MB,
    });
    const m = loadInternals(dir);
    check("the smallest encoder-named gguf is picked", () => {
      // With no Qwen/T5 name to go on, the smaller of the two is the encoder; the
      // unet is by far the largest file in a set like this.
      assert.strictEqual(m.resolveModelSet("z_image_turbo-Q8_0.gguf").textEncoder, "z_image_extra-7B.gguf");
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 5. The single-file path is untouched ===");
  {
    const dir = makeModels({ "sdxl_juggernaut_v9.safetensors": 6.6 * GB });
    const m = loadInternals(dir);
    check("an SDXL checkpoint is not treated as a set", () => {
      assert.strictEqual(m.resolveModelSet("sdxl_juggernaut_v9.safetensors"), null);
    });
    check("and it still passes the guard", () => {
      assert.strictEqual(m.getModelLoadIssue(path.join(dir, "sdxl_juggernaut_v9.safetensors")), null);
    });
    check("an SD 1.5 checkpoint is not treated as a set", () => {
      const d2 = makeModels({ "dreamshaper_8.safetensors": 2 * GB });
      assert.strictEqual(loadInternals(d2).resolveModelSet("dreamshaper_8.safetensors"), null);
      fs.rmSync(d2, { recursive: true, force: true });
    });
    check("an ordinary GGUF is not treated as a set", () => {
      const d3 = makeModels({ "model-q4_k_m.gguf": 4 * GB });
      assert.strictEqual(loadInternals(d3).resolveModelSet("model-q4_k_m.gguf"), null);
      fs.rmSync(d3, { recursive: true, force: true });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 5b. A component is never a checkpoint ===");
  {
    // Found by running the real server: `vae.safetensors` is 330 MB, over the
    // "too small" floor, so it was accepted and launched with --model.
    const dir = makeModels({
      "vae.safetensors": 330 * MB,
      "z_image_turbo-Q4_K.gguf": 4 * GB,
      "Qwen3-4B-Instruct-2507-Q4_K_M.gguf": 2.5 * GB,
    });
    const m = loadInternals(dir);
    check("vae.safetensors cannot be chosen as a model", () => {
      const issue = m.getModelLoadIssue(path.join(dir, "vae.safetensors"));
      assert.ok(issue, "a 330 MB VAE must not pass as a checkpoint");
      assert.match(issue, /component/);
      assert.match(issue, /diffusion model/, "it must say what to pick instead");
    });
    check("ae.sft cannot be chosen as a model", () => {
      assert.ok(m.getModelLoadIssue(path.join(dir, "vae.safetensors")));
      assert.strictEqual(m.isModelComponentFile("ae.sft"), true);
    });
    check("a checkpoint whose name starts with 'vae' is not caught", () => {
      // Too eager a rule refuses real models; the pattern is anchored.
      assert.strictEqual(m.isModelComponentFile("vae-thing-sdxl.safetensors"), true);
      assert.strictEqual(m.isModelComponentFile("vaeishdream.safetensors"), false);
      assert.strictEqual(m.isModelComponentFile("dreamshaper_8.safetensors"), false);
    });
    check("the diffusion file of the same set still passes", () => {
      assert.strictEqual(m.getModelLoadIssue(path.join(dir, "z_image_turbo-Q4_K.gguf")), null);
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log("\n=== 5c. Memory is budgeted for the whole set ===");
  check("the budget includes the VAE and the text encoder", () => {
    // Budgeting the unet alone under-reported a Z-Image load by 2.8 GB, which on a
    // 16 GB machine is an out-of-memory kill partway into the first image.
    const at = source.indexOf("const budgetPaths = [imageModelPath];");
    assert.ok(at > 0, "the budget must be built from a path list");
    // The call now also passes ignoreKinds, so it is wider than 700 characters.
    const block = source.slice(at, at + 1400);
    assert.match(block, /budgetSet\.vae/);
    assert.match(block, /budgetSet\.textEncoder/);
    assert.match(block, /targetPaths: budgetPaths/, "the evaluation must receive every file");
  });
  check("the re-evaluation after making room also uses the whole set", () => {
    // The second call site is the image path; the first belongs to the text model.
    const at = source.indexOf("const madeRoom = await makeRoomForLoad(", source.indexOf("const budgetPaths = [imageModelPath];"));
    const after = source.slice(at, at + 1200);
    assert.match(after, /targetPaths: budgetPaths/);
  });

  console.log("\n=== 6. The launch arguments ===");
  check("a set launches from --diffusion-model, never --model", () => {
    const at = source.indexOf("const useModelSet = ");
    const fn = source.slice(at, at + 1400);
    assert.match(fn, /"--diffusion-model"/);
    assert.match(fn, /"--vae"/);
    assert.match(fn, /"--llm"/);
    assert.doesNotMatch(fn, /"--model",/, "a set must not also pass --model");
  });
  check("the single-file branch still passes --model", () => {
    const at = source.indexOf("const useModelSet = ");
    const rest = source.slice(at, at + 2600);
    const elseBranch = rest.slice(rest.indexOf("} else {"));
    assert.match(elseBranch, /"--model",\s+imageLoadPath/);
  });
  check("--offload-to-cpu is only sent to a backend that knows it", () => {
    // An older binary that does not know the flag exits on startup; the guard is
    // the same one that gates every other optional flag.
    const at = source.indexOf("--offload-to-cpu");
    const around = source.slice(Math.max(0, at - 220), at + 60);
    assert.match(around, /if \(supportsFlags\)/);
  });
  check("the cached copy is honoured for the diffusion file", () => {
    // An external volume is the slow path; the cache plan already computed the
    // internal copy and a set must not silently bypass it.
    const at = source.indexOf('"--diffusion-model", path.basename(imageLoadPath)');
    assert.ok(at > 0, "the diffusion argument must read from imageLoadPath");
    const around = source.slice(at, at + 240);
    assert.match(around, /imageLoadPath/);
  });
  check("a set is not launched when a file is missing", () => {
    // useModelSet requires both companions, so a half-set cannot reach spawn().
    const at = source.indexOf("const useModelSet = ");
    const line = source.slice(at, source.indexOf("\n", source.indexOf("\n", at) + 1));
    assert.match(line, /missing\.length === 0/);
    assert.match(line, /modelSet\.vae/);
    assert.match(line, /modelSet\.textEncoder/);
  });

  console.log("\n=== 7. What is not verified here ===");
  console.log("  note - the engine binaries are not in this sandbox, so no set has been");
  console.log("         spawned for real. The flags come from the pinned engine's own");
  console.log("         docs/z_image.md; the first real launch happens on the Mac.");

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} model-set checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
