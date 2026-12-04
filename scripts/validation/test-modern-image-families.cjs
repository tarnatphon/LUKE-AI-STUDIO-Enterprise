#!/usr/bin/env node
"use strict";

/**
 * Modern image architectures: known by the loader, or refused honestly.
 *
 * The Generator's results were weak because the only models the app can run are
 * SD 1.5 and SDXL-Lightning — both years old. The pinned backend is not the
 * limitation: it already carries `src/model/diffusion/z_image.hpp` and documents
 * Z-Image in `docs/z_image.md`. The limitation is in this app, in two places, and
 * this suite pins both.
 *
 * 1. **Settings.** `detectModelFamily` matched `/(lightning|turbo)/` before
 *    anything architecture-specific, so `z_image_turbo-Q3_K.gguf` was read as an
 *    SDXL Lightning build and given 6 steps at CFG 2. The undistilled
 *    `z_image_bf16.safetensors` matched nothing and fell through to the SD 1.5
 *    profile: 25 steps at CFG 6.5, the worst thing to do to a CFG-distilled model.
 *    A CFG-distilled model also ignores negative prompts, so sending it the SD 1.5
 *    negative list was noise, not steering.
 *
 * 2. **Loading.** `getModelLoadIssue` refused multi-file diffusion GGUF files but
 *    only checked `.gguf` — so the tempting case, Z-Image `.safetensors` (the
 *    format this app advertises), passed the check and failed deep inside the
 *    engine instead. The app starts the backend with `--model` alone; these
 *    architectures need `--diffusion-model` plus a separate VAE and text encoder,
 *    which is not implemented.
 *
 * Run: node scripts/validation/test-modern-image-families.cjs
 */

const assert = require("node:assert");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const iq = require(path.join(root, "scripts", "server", "image-quality.cjs"));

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

function settingsFor(name) {
  const family = iq.detectModelFamily(name);
  const defaults = iq.FAMILY_DEFAULTS[family];
  return { family, defaults };
}

function main() {
  console.log("=== 1. Z-Image is recognised, and not as an SDXL Lightning build ===");
  check("z_image_turbo is its own family", () => {
    assert.strictEqual(iq.detectModelFamily("z_image_turbo-Q3_K.gguf"), "z-image-turbo");
  });
  check("the same file as .safetensors is too", () => {
    assert.strictEqual(iq.detectModelFamily("Z-Image-Turbo.safetensors"), "z-image-turbo");
  });
  check("spacing and case do not change it", () => {
    for (const name of ["Z-Image Turbo.safetensors", "z.image.turbo.safetensors", "ZIMAGE_TURBO.gguf"]) {
      assert.strictEqual(iq.detectModelFamily(name), "z-image-turbo", `failed for ${name}`);
    }
  });
  check("the undistilled base is recognised, not left as unknown", () => {
    // `unknown` falls back to the SD 1.5 profile: 25 steps at CFG 6.5.
    const { family } = settingsFor("z_image_bf16.safetensors");
    assert.strictEqual(family, "z-image");
    assert.notStrictEqual(family, "unknown");
  });

  console.log("\n=== 2. Z-Image Turbo gets the settings its authors publish ===");
  check("8 steps, CFG 1.0 — the distillation recipe", () => {
    const { defaults } = settingsFor("z_image_turbo-Q3_K.gguf");
    assert.strictEqual(defaults.steps, 8);
    assert.strictEqual(defaults.cfgScale, 1);
  });
  check("euler / simple, as the official workflow ships", () => {
    const { defaults } = settingsFor("z_image_turbo-Q3_K.gguf");
    assert.strictEqual(defaults.sampler, "euler");
    assert.strictEqual(defaults.scheduler, "simple");
  });
  check("it is marked distilled", () => {
    assert.strictEqual(settingsFor("z_image_turbo-Q3_K.gguf").defaults.distilled, true);
  });
  check("no negative prompt is sent to it", () => {
    // At CFG 1.0 the unconditional pass is skipped entirely, so a negative prompt
    // cannot influence the image. Sending one was noise pretending to be steering.
    assert.strictEqual(iq.defaultNegativePrompt("z-image-turbo"), "");
  });
  check("the base model is not treated as distilled", () => {
    const { defaults } = settingsFor("z_image_bf16.safetensors");
    assert.ok(defaults.steps >= 25, `expected a full step count, got ${defaults.steps}`);
    assert.ok(defaults.cfgScale >= 4, `expected real guidance, got ${defaults.cfgScale}`);
    assert.notStrictEqual(defaults.distilled, true);
  });
  check("a full plan comes out at 8 steps / CFG 1 on this class of machine", () => {
    const plan = iq.planImageQuality({
      family: "z-image-turbo", tier: "high", preset: "balanced", aspect: "square",
      prompt: "a harbour at dawn, cranes and container ships in mist",
    });
    assert.strictEqual(plan.steps, 8);
    assert.strictEqual(plan.cfgScale, 1);
    assert.strictEqual(plan.negativePrompt, "");
    assert.strictEqual(plan.width, 1024);
  });

  console.log("\n=== 3. Qwen-Image is recognised ===");
  check("qwen-image is its own family", () => {
    assert.strictEqual(iq.detectModelFamily("qwen-image-2.1.safetensors"), "qwen-image");
  });
  check("with real guidance, because it is not distilled", () => {
    const { defaults } = settingsFor("qwen-image-2.1.safetensors");
    assert.ok(defaults.cfgScale > 1.5, `expected a guidance pass, got CFG ${defaults.cfgScale}`);
    assert.ok(defaults.steps >= 20);
  });

  console.log("\n=== 4. The models the app already ships are untouched ===");
  check("Juggernaut Lightning is still sdxl-lightning at 6 steps", () => {
    const { family, defaults } = settingsFor("Juggernaut_RunDiffusionPhoto2_Lightning_4Steps.safetensors");
    assert.strictEqual(family, "sdxl-lightning");
    assert.strictEqual(defaults.steps, 6);
  });
  check("DreamShaper XL Lightning is unchanged", () => {
    assert.strictEqual(iq.detectModelFamily("DreamShaperXL_Lightning.safetensors"), "sdxl-lightning");
  });
  check("SD 1.5 checkpoints are unchanged", () => {
    const { family, defaults } = settingsFor("CyberRealistic_V8_FP16.safetensors");
    assert.strictEqual(family, "sd15");
    assert.strictEqual(defaults.steps, 25);
  });
  check("plain SDXL is unchanged", () => {
    assert.strictEqual(iq.detectModelFamily("juggernautXL_v9.safetensors"), "sdxl");
  });
  check("FLUX still runs at CFG 1 with no negatives", () => {
    assert.strictEqual(iq.detectModelFamily("flux1-dev-Q8_0.gguf"), "flux");
    assert.strictEqual(iq.defaultNegativePrompt("flux"), "");
  });

  console.log("\n=== 5. The loader refuses a model it cannot start, in any format ===");
  // The guard lived inside `if (ext === ".gguf")`, which is exactly the hole a
  // Z-Image .safetensors — the format the app advertises — would fall through.
  const fs = require("node:fs");
  const server = fs.readFileSync(path.join(root, "scripts", "server", "serve.cjs"), "utf8");
  check("the multi-file check is not limited to .gguf", () => {
    const at = server.indexOf("function getModelLoadIssue");
    assert.ok(at > 0, "getModelLoadIssue must exist");
    const fn = server.slice(at, at + 4200);
    assert.match(fn, /isDiffusionOnlyArchitecture/, "the architecture test must be named and reused");
    assert.match(fn, /if \(ext === "\.gguf" \|\| isDiffusionOnlyArchitecture\)/);
  });
  check("the architectures that need --diffusion-model are named", () => {
    const at = server.indexOf("function getModelLoadIssue");
    const fn = server.slice(at, at + 4200);
    for (const keyword of ["z_image", "qwen", "flux", "hidream", "hunyuan", "wan"]) {
      assert.ok(fn.includes(keyword), `${keyword} must be recognised as multi-file`);
    }
  });
  check("the refusal says what is wrong and what to do about it", () => {
    const at = server.indexOf("function getModelLoadIssue");
    const fn = server.slice(at, at + 4600);
    const message = fn.slice(fn.indexOf("diffusion half"));
    assert.match(message, /--diffusion-model/, "it must name the flag the engine needs");
    // It used to end at "use SDXL or SD 1.5 instead". Now a set that is complete
    // loads, and one that is not says which companion file to add, so the message
    // has to name the missing piece rather than the fallback.
    assert.match(message, /companion|Put a VAE|missing/i, "and say what is missing");
  });
  check("a multi-file set launches from --diffusion-model", () => {
    // The opposite of what this asserted in the previous change: the loader had no
    // set support, so the honest thing was to prove it never claimed any. It has
    // set support now, and the single-file path must still be the default.
    const at = server.indexOf("let args = [];");
    const launch = server.slice(at, at + 3200);
    assert.match(launch, /"--model",\s+imageLoadPath/, "a single checkpoint still uses --model");
    assert.match(launch, /"--diffusion-model"/, "a complete set uses --diffusion-model");
    assert.match(launch, /"--vae"/, "and names its VAE");
    assert.match(launch, /"--llm"/, "and names its text encoder");
  });

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} modern image family checks${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exit(1);
}

main();
