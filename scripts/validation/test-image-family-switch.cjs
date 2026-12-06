#!/usr/bin/env node
"use strict";

/**
 * A model switch must plan for the model being switched *to*.
 *
 * App.jsx does this in one handler:
 *
 *     const next = applyQualityPreset({ ...prev, hardwareTier }, preset, activeModel, tier);
 *     return { ...next, modelFamily: detectModelFamily(activeModel) };
 *
 * `applyQualityPreset` read `constraints.modelFamily` — which still described the
 * model that was loaded a moment ago — and `planImageQuality` lets an explicit
 * family hint override the filename. So a switch from SDXL to Z-Image Turbo
 * planned 28 steps at CFG 5, and Z-Image is distilled: at CFG 5 the guidance pass
 * doubles the work and produces the burnt, over-saturated picture people blame on
 * the model. The correct recipe is 8 steps at CFG 1.
 *
 * Measured before the fix:
 *   detected family for the file : z-image-turbo
 *   family used for the plan     : sdxl
 *   => steps 28 cfg 5 sampler dpm++2m
 *
 * Run: node scripts/validation/test-image-family-switch.cjs
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const API = path.join(root, "app", "frontend", "src", "services", "api.js");
const QUALITY = path.join(root, "scripts", "server", "image-quality.cjs");

const iq = require(QUALITY);
const api = fs.readFileSync(API, "utf8");
const source = (start, length) => api.slice(api.indexOf(start), api.indexOf(start) + length);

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
 * The rule the fix installs, re-stated here so the behaviour can be measured
 * without a browser bundle. api.js is CommonJS-in-an-ESM-file, so importing it
 * would drag in Tauri; the assertions below also check that api.js uses it.
 */
function familyFor(activeModelName, storedFamily) {
  const detected = iq.detectModelFamily(activeModelName);
  if (detected && detected !== "unknown") return detected;
  const stored = String(storedFamily || "").trim().toLowerCase();
  return stored || detected;
}

function plan(model, storedFamily, tier = "high", preset = "auto") {
  return iq.planImageQuality({ model, family: familyFor(model, storedFamily), tier, preset });
}

console.log("=== 1. Switching from SDXL to Z-Image plans Z-Image's recipe ===");
{
  const p = plan("z_image_turbo-Q4_K.gguf", "sdxl");
  check("the family is the new model", () => {
    assert.strictEqual(p.family, "z-image-turbo");
  });
  check("8 steps, not SDXL's 28", () => {
    assert.strictEqual(p.steps, 8);
  });
  check("CFG 1, not 5 — the number that burns a distilled model", () => {
    assert.strictEqual(p.cfgScale, 1);
  });
  check("euler, not dpm++2m", () => {
    assert.strictEqual(p.sampler, "euler");
  });
  check("no negative prompt, which does nothing at CFG 1", () => {
    // planImageQuality does not return negativeStyle; what it does is return no
    // default negative prompt for a family whose guidance is off.
    assert.strictEqual(p.negativePrompt, "");
  });
  check("no clip skip", () => {
    assert.ok(Number(p.clipSkip) <= 0, `clipSkip ${p.clipSkip}`);
  });
}

console.log("\n=== 2. The reverse direction too ===");
{
  // Stale family in the other direction is just as wrong: SDXL read as a
  // distilled Z-Image would get 8 steps at CFG 1 and come out flat.
  const p = plan("DreamShaperXL_Lightning.safetensors", "z-image-turbo");
  check("a distilled SD XL build is recognised as distilled", () => {
    assert.strictEqual(p.family, "sdxl-lightning");
  });
  check("and keeps a low CFG", () => {
    assert.ok(p.cfgScale <= 2.5, `cfg ${p.cfgScale}`);
  });
  check("at 4–8 steps, not Z-Image's 8-by-luck or SDXL's 28", () => {
    assert.ok(p.steps >= 4 && p.steps <= 8, `steps ${p.steps}`);
  });
}

console.log("\n=== 3. An unrecognised name still honours the stored family ===");
{
  // The fallback matters: a filename that says nothing must not silently become
  // the SD 1.5 profile when the user has told us what it is.
  const p = plan("my_model_v2_final.safetensors", "sdxl");
  check("an unknown filename defers to the stored family", () => {
    assert.strictEqual(p.family, "sdxl");
  });
  check("and an unknown name with no stored family still plans something sane", () => {
    const bare = plan("mystery.safetensors", "");
    assert.strictEqual(bare.family, "unknown");
    assert.ok(bare.steps > 0 && Number.isFinite(bare.cfgScale));
  });
}

console.log("\n=== 4. api.js uses the rule in both planners ===");
{
  const calls = (api.match(/family: familyFor\(/g) || []).length;
  check("every planner consults it, including the custom-badge comparison", () => {
    assert.strictEqual(calls, 3, `expected all three planners to consult it, found ${calls}`);
  });
  check("no planner still passes the raw stored family", () => {
    assert.ok(
      !/family:\s*constraints\?\.modelFamily/.test(api),
      "a planner still trusts the previous model's family"
    );
  });
  check("the helper prefers a detected name over a stored one", () => {
    assert.match(source("function familyFor(", 700), /detected && detected !== "unknown"\) return detected/);
  });
  check("it still falls back to the stored family", () => {
    assert.match(source("function familyFor(", 700), /return stored \|\| detected/);
  });
}

console.log("\n=== 5. The clamp still protects a small machine ===");
{
  // The fix must not remove the safety the tier clamp provides: a 4 GB card
  // asked for 1024² is an out-of-memory error, not a slow image.
  const small = plan("z_image_turbo-Q4_K.gguf", "sdxl", "low");
  check("a low-tier machine gets 512, not Z-Image's native 1024", () => {
    assert.strictEqual(small.width, 512);
    assert.strictEqual(small.height, 512);
  });
  check("but the sampling recipe is still the family's", () => {
    assert.strictEqual(small.steps, 8);
    assert.strictEqual(small.cfgScale, 1);
  });
  check("a high-tier machine gets the native 1024", () => {
    const big = plan("z_image_turbo-Q4_K.gguf", "sdxl", "high");
    assert.strictEqual(big.width, 1024);
  });
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} family-switch checks${failed ? `, ${failed} failed` : ""}`);
if (failed > 0) process.exit(1);
